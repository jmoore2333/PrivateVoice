"""Model-registry scenarios run in a child interpreter with the real huggingface_hub.

Each ``scenario_*`` function prints one JSON object on its last stdout line.
test_model_registry.py runs them via helpers.run_python and checks the result.
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import sys
import tempfile
from pathlib import Path

REPO = "FakeOrg/fake-tts"
REVISION = "1" * 40
OTHER_REVISION = "2" * 40

_CONFIG = {
    "model_type": "qwen3_tts",
    "talker_config": {
        "model_type": "qwen3_tts_talker",
        "code_predictor_config": {"model_type": "qwen3_tts_talker_code_predictor", "_name_or_path": ""},
    },
}


def fake_files() -> dict[str, bytes]:
    weights = bytes(range(256)) * 4096  # 1 MiB, so a throttled download is observable
    return {
        "config.json": json.dumps(_CONFIG).encode(),
        "model.safetensors": weights,
        "speech_tokenizer/config.json": json.dumps({"model_type": "qwen3_tts_tokenizer_12hz"}).encode(),
    }


def fake_spec(files: dict[str, bytes] | None = None, *, repo_id: str = REPO,
              revision: str = REVISION, cache_aliases: tuple[str, ...] = ()):
    from tts_server.model_registry import ConfigRule, ModelSpec, PinnedFile

    files = files if files is not None else fake_files()
    return ModelSpec(
        key="fake",
        label="Fake TTS",
        repo_id=repo_id,
        revision=revision,
        files=tuple(
            PinnedFile(path, len(content), hashlib.sha256(content).hexdigest())
            for path, content in sorted(files.items())
        ),
        cache_aliases=cache_aliases,
        config_rules={
            "config.json": ConfigRule(
                top_level=frozenset({"qwen3_tts"}),
                nested=frozenset({"qwen3_tts_talker", "qwen3_tts_talker_code_predictor"}),
            ),
            "speech_tokenizer/config.json": ConfigRule(top_level=frozenset({"qwen3_tts_tokenizer_12hz"})),
        },
    )


class NetworkAudit:
    """Records every outgoing socket connection made by this process."""

    def __init__(self):
        self.connects: list[str] = []
        self.lookups: list[str] = []
        sys.addaudithook(self._hook)

    def _hook(self, event, args):
        if event == "socket.connect":
            self.connects.append(repr(args[1]))
        elif event == "socket.getaddrinfo":
            self.lookups.append(repr(args[0]))

    def mark(self) -> tuple[int, int]:
        return len(self.connects), len(self.lookups)


def _setup_env(endpoint: str) -> Path:
    home = Path(tempfile.mkdtemp(prefix="pv-hf-"))
    os.environ["HF_HOME"] = str(home)
    os.environ["HF_HUB_CACHE"] = str(home / "hub")
    os.environ["HF_ENDPOINT"] = endpoint
    os.environ["NO_PROXY"] = "127.0.0.1,localhost"
    os.environ["no_proxy"] = "127.0.0.1,localhost"
    return home


def _emit(payload: dict) -> None:
    print(json.dumps(payload))


def _snapshot_dir(home: Path, repo_id: str = REPO, revision: str = REVISION) -> Path:
    return home / "hub" / ("models--" + repo_id.replace("/", "--")) / "snapshots" / revision


def _error(fn):
    try:
        fn()
    except Exception as exc:  # noqa: BLE001 - reported to the parent test
        return {"type": type(exc).__name__, "classes": [k.__name__ for k in type(exc).__mro__], "message": str(exc)}
    return None


def scenario_download_then_cached() -> None:
    from tests.fake_hub import FakeHub

    files = fake_files()
    hub = FakeHub({REPO: {REVISION: files, OTHER_REVISION: files}}, chunk_delay=0.01).start()
    home = _setup_env(hub.url)
    audit = NetworkAudit()

    from tts_server import model_registry as registry

    registry.PROGRESS_POLL_INTERVAL = 0.02
    spec = fake_spec(files)
    progress: list[tuple[int, int]] = []
    started: list[bool] = []
    path = registry.resolve_model(spec, on_progress=lambda d, t: progress.append((d, t)),
                                  on_download_start=lambda: started.append(True))
    first_paths = hub.request_paths()
    marker = json.loads((path / registry.INTEGRITY_MARKER).read_text())

    before = audit.mark()
    calls_before = len(hub.requests)
    second = registry.resolve_model(spec, on_progress=lambda d, t: progress.append((d, t)),
                                    on_download_start=lambda: started.append(True))
    after = audit.mark()
    hub.stop()
    _emit({
        "path_ok": str(path) == str(_snapshot_dir(home)),
        "same_path": str(second) == str(path),
        "files_present": sorted(str(p.relative_to(path)) for p in path.rglob("*") if p.is_file()),
        "first_paths": first_paths,
        "download_started_calls": len(started),
        "progress_first": progress[0] if progress else None,
        "progress_last": progress[-1] if progress else None,
        "progress_intermediate": any(0 < d < t for d, t in progress),
        "total": spec.total_bytes,
        "marker_keys": sorted(marker),
        "second_requests": len(hub.requests) - calls_before,
        "second_connects": after[0] - before[0],
        "second_lookups": after[1] - before[1],
    })


def scenario_offline_missing() -> None:
    home = _setup_env("http://127.0.0.1:9")
    from tts_server import model_registry as registry

    spec = fake_spec()
    error = _error(lambda: registry.resolve_model(spec))
    _emit({"error": error, "cache_entries": sorted(p.name for p in (home / "hub").glob("*")) if (home / "hub").exists() else []})


def _populate_with_hub(files: dict[str, bytes], repo_id: str = REPO) -> tuple[Path, Path]:
    """Download ``files`` through a temporary fake hub, then stop it."""
    from tests.fake_hub import FakeHub

    hub = FakeHub({repo_id: {REVISION: files}}).start()
    home = _setup_env(hub.url)
    from tts_server import model_registry as registry

    path = registry.resolve_model(fake_spec(files, repo_id=repo_id))
    hub.stop()
    return home, path


def scenario_partial_snapshot_offline() -> None:
    files = fake_files()
    home, path = _populate_with_hub(files)
    (path / "model.safetensors").unlink()  # an interrupted download
    os.environ["HF_ENDPOINT"] = "http://127.0.0.1:9"
    from tts_server import model_registry as registry

    found = registry.find_local_snapshot(fake_spec(files))
    error = _error(lambda: registry.resolve_model(fake_spec(files)))
    _emit({"found": None if found is None else str(found), "error": error})


def scenario_tampered_offline() -> None:
    files = fake_files()
    home, path = _populate_with_hub(files)  # the hub is stopped again: offline from here on
    from tts_server import model_registry as registry

    target = (path / "config.json").resolve()  # the blob behind the snapshot symlink
    tampered = dict(_CONFIG, trust_remote_code=True)
    target.write_text(json.dumps(tampered))
    error = _error(lambda: registry.resolve_model(fake_spec(files)))
    _emit({"error": error, "config_still_tampered": "trust_remote_code" in target.read_text()})


def scenario_tampered_repaired_online() -> None:
    from tests.fake_hub import FakeHub

    files = fake_files()
    hub = FakeHub({REPO: {REVISION: files}}, chunk_delay=0.01).start()
    _setup_env(hub.url)
    from tts_server import model_registry as registry
    from tts_server.download_tracker import get_download_tracker

    registry.PROGRESS_POLL_INTERVAL = 0.02
    spec = fake_spec(files)
    path = registry.resolve_model(spec)
    blob = (path / "model.safetensors").resolve()
    data = bytearray(blob.read_bytes())
    data[100] ^= 0xFF  # same size, different content
    blob.write_bytes(bytes(data))
    # A second, small corrupt file: it finishes first, so progress has a
    # visible step between 0 and the repair total.
    side = (path / "speech_tokenizer/config.json").resolve()
    side.write_bytes(side.read_bytes().replace(b"12hz", b"12HZ"))
    calls_before = len(hub.requests)

    # Wired up the way transcription.py / translation.py use the tracker.
    tracker = get_download_tracker()
    tracker.reset()
    progress: list[tuple[int, int]] = []
    statuses: list[str] = []
    started: list[bool] = []

    def on_progress(done: int, total: int) -> None:
        tracker.set_bytes(done, total)
        progress.append((done, total))
        statuses.append(tracker.get_progress().status)

    def on_start() -> None:
        started.append(True)
        tracker.start_session(file_name=spec.label, total_bytes=spec.total_bytes)

    path = registry.resolve_model(spec, on_progress=on_progress, on_download_start=on_start)
    if tracker.is_downloading():
        tracker.complete_download()
    repaired = hashlib.sha256((path / "model.safetensors").read_bytes()).hexdigest()
    paths = hub.request_paths()[calls_before:]
    hub.stop()
    _emit({
        "repaired": repaired == hashlib.sha256(files["model.safetensors"]).hexdigest(),
        "refetched": paths,
        "download_started_calls": len(started),
        "progress_first": progress[0] if progress else None,
        "progress_last": progress[-1] if progress else None,
        "progress_intermediate": any(0 < d < t for d, t in progress),
        "statuses": sorted(set(statuses)),
        "tracker_bytes": tracker.get_progress().bytes_downloaded,
        "tracker_final": tracker.get_progress().status,
        "repair_total": len(files["model.safetensors"]) + len(files["speech_tokenizer/config.json"]),
    })


def scenario_alias_and_pinned_revision() -> None:
    """A cache keyed on an old repo name, plus refs/main pointing elsewhere."""
    files = fake_files()
    old_repo = "OldOrg/fake-tts"
    home, alias_path = _populate_with_hub(files, repo_id=old_repo)
    repo_dir = home / "hub" / ("models--" + old_repo.replace("/", "--"))
    (repo_dir / "refs").mkdir(exist_ok=True)
    (repo_dir / "refs" / "main").write_text(OTHER_REVISION)

    os.environ["HF_ENDPOINT"] = "http://127.0.0.1:9"
    audit = NetworkAudit()
    from tts_server import model_registry as registry

    spec = fake_spec(files, repo_id=REPO, cache_aliases=(old_repo,))
    before = audit.mark()
    path = registry.resolve_model(spec)
    after = audit.mark()
    _emit({
        "path_is_alias": str(path) == str(alias_path),
        "revision": path.name,
        "connects": after[0] - before[0],
        "lookups": after[1] - before[1],
    })


def scenario_online_requests_only_pinned_files() -> None:
    from tests.fake_hub import FakeHub

    files = fake_files()
    extra = dict(files)
    extra["pytorch_model.bin"] = b"pickle that must never be fetched"
    extra["README.md"] = b"readme"
    hub = FakeHub({REPO: {REVISION: extra}}).start()
    home = _setup_env(hub.url)
    from tts_server import model_registry as registry

    path = registry.resolve_model(fake_spec(files))
    paths = hub.request_paths()
    hub.stop()
    _emit({
        "paths": paths,
        "present": sorted(str(p.relative_to(path)) for p in path.rglob("*") if p.is_file()),
    })


def scenario_real_cache_offline() -> None:
    """Resolve every pinned model present in a real cache with the network blocked."""
    os.environ["HF_ENDPOINT"] = "http://127.0.0.1:9"
    audit = NetworkAudit()
    from tts_server import model_registry as registry

    results = {}
    for spec in registry.all_specs():
        if registry.find_local_snapshot(spec) is None:
            results[spec.key] = "not cached"
            continue
        before = audit.mark()
        try:
            path = registry.resolve_model(spec)
            outcome = f"ok:{path.parent.parent.name}"
        except Exception as exc:  # noqa: BLE001
            outcome = f"{type(exc).__name__}: {exc}"
        after = audit.mark()
        results[spec.key] = {"outcome": outcome, "connects": after[0] - before[0], "lookups": after[1] - before[1]}
    _emit(results)


if __name__ == "__main__":  # pragma: no cover - manual use
    globals()[sys.argv[1]]()
