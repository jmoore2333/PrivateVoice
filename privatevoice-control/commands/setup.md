---
description: Set up the PrivateVoice MCP server environment — install Python dependencies, verify system requirements, and configure Claude Desktop.
argument-hint: "[--check-only]"
allowed-tools: ["Read", "Bash(python3 --version)", "Bash(uv --version)", "Bash(uv sync)", "Bash(uv sync *)", "Bash(which ffmpeg)", "Bash(which audiotee)", "Bash(ls /Applications/PrivateVoice.app)"]
---

# PrivateVoice MCP Setup

Set up the PrivateVoice Control MCP server for round-trip testing.

## Steps

1. **Check Python version** — The server needs Python 3.11+, which uv installs on demand, so this is informational. Run `python3 --version`.

2. **Check uv is installed** — Run `uv --version`. If not installed, tell the user to install with `curl -LsSf https://astral.sh/uv/install.sh | sh`.

3. **Install MCP server dependencies** — Run `uv sync --directory <plugin-path>/mcp-server`. This installs mlx-whisper and its dependencies (several GB).

4. **Verify mlx-whisper** — Run `uv run --directory <plugin-path>/mcp-server python -c "import mlx_whisper; print('mlx-whisper OK')"`. This command is not pre-approved, so expect a permission prompt. If it fails, note that mlx-whisper requires Apple Silicon.

5. **Check ffmpeg** — Run `which ffmpeg`. If missing, tell the user: `brew install ffmpeg`.

6. **Check audiotee** (optional) — Run `which audiotee`. If missing, suggest: `cargo install audiotee` for best audio capture support.

7. **Verify PrivateVoice app** — Run `ls /Applications/PrivateVoice.app`. If it does not exist, ask the user for the correct path and tell them to export it as `PRIVATEVOICE_APP_PATH`. Only a genuine PrivateVoice bundle is accepted.

8. **Check Tauri MCP bridge build** — Read `src-tauri/Cargo.toml` in the PrivateVoice repo and confirm the `mcp-bridge` feature exists. Remind the user that native screenshots need a development build made with `cargo tauri build --features mcp-bridge`, and that such a build must never be distributed.

   **Backend access** — Explain that the backend rejects requests without its access token. The tool works against a sidecar the user starts by hand (`TTS_ACCESS_TOKEN=<token> python -m tts_server.main` plus `PRIVATEVOICE_API_TOKEN=<token>` for this plugin, or `TTS_SERVER_DEV=true` with no token), not against `pnpm tauri dev` or an installed app. See the plugin README, "Status".

9. **Generate Claude Desktop config** — Show the user the JSON snippet to add to their `claude_desktop_config.json`:
   ```json
   {
     "mcpServers": {
       "privatevoice": {
         "command": "uv",
         "args": ["run", "--directory", "<plugin-path>/mcp-server", "privatevoice-mcp"],
         "env": { "PRIVATEVOICE_API_TOKEN": "<sidecar token, if it has one>" }
       }
     }
   }
   ```

10. **Summary** — Print a status table showing what's installed and what's missing.

If the user passed `--check-only`, skip installation steps and only report status.
