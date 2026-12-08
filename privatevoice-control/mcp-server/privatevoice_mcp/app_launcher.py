"""Process management for launching and shutting down the PrivateVoice Tauri app."""

from __future__ import annotations

import asyncio
import os
import signal
import subprocess
import time

import httpx

from .app_bundle import BUNDLE_ID, validate_app_bundle

# The bundle's main executable. `pgrep -x` matches the whole process name, so
# this never matches an editor, a shell, `pnpm tauri dev` or this MCP server
# merely because "PrivateVoice" appears somewhere on their command line.
EXECUTABLE_NAME = "privatevoice"
BUNDLE_EXECUTABLE_SUFFIX = ".app/Contents/MacOS/" + EXECUTABLE_NAME

TOKEN_HINT = (
    "The backend is running but rejected the API token. Set PRIVATEVOICE_API_TOKEN "
    "to the sidecar's TTS_ACCESS_TOKEN, or start the sidecar yourself with "
    "TTS_SERVER_DEV=true and no token. See privatevoice-control/README.md."
)


def _truthy(value: str | None) -> bool:
    return (value or "").strip().lower() in {"1", "true", "yes", "on"}


def find_app_pids() -> list[int]:
    """PIDs of running PrivateVoice.app processes, matched exactly.

    Uses `pgrep -x privatevoice` (exact process name), drops this process and
    its parent, and keeps only processes whose executable lives inside a
    `.app/Contents/MacOS/` bundle directory.
    """
    try:
        result = subprocess.run(
            ["pgrep", "-x", EXECUTABLE_NAME],
            capture_output=True,
            text=True,
            timeout=5,
        )
    except (OSError, subprocess.SubprocessError):
        return []

    excluded = {os.getpid(), os.getppid()}
    pids: list[int] = []
    for token in result.stdout.split():
        if not token.isdigit():
            continue
        pid = int(token)
        if pid in excluded:
            continue
        if _executable_path(pid).endswith(BUNDLE_EXECUTABLE_SUFFIX):
            pids.append(pid)
    return pids


def _executable_path(pid: int) -> str:
    try:
        result = subprocess.run(
            ["ps", "-o", "comm=", "-p", str(pid)],
            capture_output=True,
            text=True,
            timeout=5,
        )
    except (OSError, subprocess.SubprocessError):
        return ""
    return result.stdout.strip()


class AppLauncher:
    """Manages the PrivateVoice app process lifecycle."""

    def __init__(
        self,
        app_path: str,
        api_base: str,
        api_token: str | None = None,
        allow_force_kill: bool | None = None,
    ) -> None:
        self.app_path = app_path
        self.api_base = api_base
        self._headers = {"X-API-Key": api_token} if api_token else {}
        if allow_force_kill is None:
            allow_force_kill = _truthy(os.environ.get("PRIVATEVOICE_MCP_ALLOW_FORCE_KILL"))
        self.allow_force_kill = allow_force_kill

    def _client(self, timeout: float) -> httpx.AsyncClient:
        return httpx.AsyncClient(
            base_url=self.api_base, timeout=timeout, headers=self._headers
        )

    async def launch_and_wait(self, timeout_seconds: int = 120) -> dict:
        """Launch PrivateVoice and wait for the backend to become ready.

        Only the application configured through PRIVATEVOICE_APP_PATH can be
        launched, and only if it is a genuine PrivateVoice bundle.
        """
        start_time = time.monotonic()

        # Already running? (also catches a hand-started sidecar)
        probe = await self._probe_backend()
        if probe == "ok":
            return {
                "status": "already_running",
                "elapsed_seconds": round(time.monotonic() - start_time, 1),
                "message": "PrivateVoice backend is already responding.",
            }
        if probe == "unauthorized":
            return {"error": TOKEN_HINT}

        app_path, problem = validate_app_bundle(self.app_path)
        if app_path is None:
            return {
                "error": problem,
                "hint": "Set PRIVATEVOICE_APP_PATH to the PrivateVoice.app bundle.",
            }

        # Launch the app
        try:
            proc = subprocess.Popen(
                ["open", "-a", app_path],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            proc.wait(timeout=10)
        except Exception as exc:
            return {"error": f"Failed to launch app: {exc}"}

        # Poll until backend is ready
        last_phase = "unknown"
        last_message = ""
        poll_interval = 2.0

        while (time.monotonic() - start_time) < timeout_seconds:
            await asyncio.sleep(poll_interval)

            try:
                async with self._client(5.0) as c:
                    health = await c.get("/health")
                    if health.status_code == 401:
                        return {"error": TOKEN_HINT}
                    if health.status_code != 200:
                        continue

                    status = await c.get("/startup-status")
                    data = status.json()
                    last_phase = data.get("phase", "unknown")
                    last_message = data.get("message", "")

                    if last_phase == "ready":
                        return {
                            "status": "ready",
                            "elapsed_seconds": round(time.monotonic() - start_time, 1),
                            "phase": last_phase,
                            "message": last_message,
                        }

                    if last_phase == "error":
                        return {
                            "error": f"Startup failed: {last_message}",
                            "phase": last_phase,
                        }

            except (httpx.ConnectError, httpx.TimeoutException):
                continue

        return {
            "error": f"Timeout after {timeout_seconds}s waiting for backend.",
            "last_phase": last_phase,
            "last_message": last_message,
            "elapsed_seconds": round(time.monotonic() - start_time, 1),
        }

    async def shutdown(self, tts_client, force: bool = False) -> dict:
        """Quit the app (or stop a hand-started backend); optionally force-kill."""
        start_time = time.monotonic()

        if force and not self.allow_force_kill:
            return {
                "error": "Force kill is disabled. Set PRIVATEVOICE_MCP_ALLOW_FORCE_KILL=1 "
                "in the MCP server's environment to allow it.",
            }

        if find_app_pids():
            # Ask the app itself to quit; its exit handler stops the sidecar.
            await self._quit_app()
        else:
            # No app bundle running: this is a backend someone started by hand.
            await tts_client.shutdown_backend()

        if await self._wait_until_gone(10.0):
            return {
                "status": "shutdown_complete",
                "method": "graceful",
                "elapsed_seconds": round(time.monotonic() - start_time, 1),
            }

        # Still up: ask the backend directly, then give it a little longer.
        await tts_client.shutdown_backend()
        if await self._wait_until_gone(5.0):
            return {
                "status": "shutdown_complete",
                "method": "graceful",
                "elapsed_seconds": round(time.monotonic() - start_time, 1),
            }

        if force:
            killed = await self._force_kill()
            return {
                "status": "shutdown_complete" if killed else "shutdown_failed",
                "method": "force_kill",
                "elapsed_seconds": round(time.monotonic() - start_time, 1),
            }

        return {
            "error": "Graceful shutdown timed out after 15s. Use force=True to force kill "
            "(requires PRIVATEVOICE_MCP_ALLOW_FORCE_KILL=1).",
            "elapsed_seconds": round(time.monotonic() - start_time, 1),
        }

    # ------------------------------------------------------------------
    # Helpers
    # ------------------------------------------------------------------

    async def _probe_backend(self) -> str:
        """'ok' (healthy), 'unauthorized' (answers but rejects our token) or 'down'."""
        try:
            async with self._client(3.0) as c:
                r = await c.get("/health")
        except Exception:
            return "down"
        if r.status_code == 401:
            return "unauthorized"
        if r.status_code != 200:
            return "down"
        try:
            return "ok" if r.json().get("status") == "ok" else "down"
        except ValueError:
            return "down"

    async def _check_backend_alive(self) -> bool:
        """True while a backend still answers (including one that rejects our token)."""
        return await self._probe_backend() != "down"

    async def _wait_until_gone(self, seconds: float) -> bool:
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            await asyncio.sleep(0.5)
            if not find_app_pids() and not await self._check_backend_alive():
                return True
        return False

    @staticmethod
    async def _quit_app() -> None:
        """Ask PrivateVoice to quit, addressed by bundle identifier."""
        script = f'tell application id "{BUNDLE_ID}" to quit'
        try:
            proc = await asyncio.create_subprocess_exec(
                "osascript",
                "-e",
                script,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.DEVNULL,
            )
            await asyncio.wait_for(proc.wait(), timeout=10)
        except Exception:
            pass

    @staticmethod
    async def _force_kill() -> bool:
        """SIGTERM, then SIGKILL, the PrivateVoice.app processes (exact match only).

        Returns True only when no such process is left afterwards.
        """
        pids = find_app_pids()
        if not pids:
            return True

        for sig, wait in ((signal.SIGTERM, 3.0), (signal.SIGKILL, 2.0)):
            for pid in pids:
                try:
                    os.kill(pid, sig)
                except ProcessLookupError:
                    pass
                except OSError:
                    return False
            deadline = time.monotonic() + wait
            while time.monotonic() < deadline:
                await asyncio.sleep(0.25)
                pids = find_app_pids()
                if not pids:
                    return True
        return not find_app_pids()
