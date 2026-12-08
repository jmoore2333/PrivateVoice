"""Model registry: pinned specs, offline-first resolution, integrity and config guard."""

import hashlib
import json
import os
import re
from pathlib import Path

import pytest

from tts_server import model_registry as registry
from tts_server.model_registry import (
    ConfigRule,
    ModelConfigRejected,
    ModelSpec,
    PinnedFile,
    guard_configs,
    verify_snapshot,
)

from .helpers import assert_ok, clean_env, has_real_module, run_python

SHA1_RE = re.compile(r"^[0-9a-f]{40}$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")

needs_hub = pytest.mark.skipif(
    not has_real_module("huggingface_hub"), reason="huggingface_hub not installed"
)


# ---------------------------------------------------------------------------
# Static checks on the pinned data
# ---------------------------------------------------------------------------


class TestPinnedSpecs:
    def test_every_spec_is_fully_pinned(self):
        specs = registry.all_specs()
        assert len(specs) == 12
        for spec in specs:
            assert SHA1_RE.match(spec.revision), spec.key
            paths = [f.path for f in spec.files]
            assert paths, spec.key
            assert len(paths) == len(set(paths)), spec.key
            # allow_patterns must never be empty: huggingface_hub treats an
            # empty list as "download nothing".
            assert spec.allow_patterns == paths
            for pinned in spec.files:
                assert pinned.size > 0, (spec.key, pinned.path)
                assert SHA256_RE.match(pinned.sha256), (spec.key, pinned.path)

    def test_qwen_specs_cover_everything_qwen_tts_loads(self):
        required = {
            "config.json", "generation_config.json", "merges.txt", "model.safetensors",
            "preprocessor_config.json", "speech_tokenizer/config.json",
            "speech_tokenizer/configuration.json", "speech_tokenizer/model.safetensors",
            "speech_tokenizer/preprocessor_config.json", "tokenizer_config.json", "vocab.json",
        }
        assert set(registry.QWEN_MODEL_SPECS) == {"0.6b", "0.6b-base", "1.7b", "1.7b-design", "1.7b-base"}
        for spec in registry.QWEN_MODEL_SPECS.values():
            assert {f.path for f in spec.files} == required
            assert spec.repo_id.startswith("Qwen/Qwen3-TTS-12Hz-")
            assert spec.config_rules is not None

    def test_known_revisions(self):
        assert registry.QWEN_MODEL_SPECS["0.6b"].revision == "85e237c12c027371202489a0ec509ded67b5e4b5"
        assert registry.TRANSLATION_MODEL_SPECS["nllb-600m"].revision == "f8d333a098d19b4fd9a8b18f94170487ad3f821d"

    def test_whisper_large_v3_uses_json_vocabulary(self):
        files = {f.path for f in registry.WHISPER_MODEL_SPECS["large-v3"].files}
        assert "vocabulary.json" in files
        assert "preprocessor_config.json" in files  # 128 mel bins
        assert "vocabulary.txt" not in files

    def test_whisper_turbo_points_at_an_existing_repo(self):
        spec = registry.WHISPER_MODEL_SPECS["large-v3-turbo"]
        assert spec.repo_id == "dropbox-dash/faster-whisper-large-v3-turbo"
        assert spec.revision == "0a363e9161cbc7ed1431c9597a8ceaf0c4f78fcf"
        assert "mobiuslabsgmbh/faster-whisper-large-v3-turbo" in spec.cache_aliases
        assert not spec.repo_id.startswith("Systran/")

    def test_nllb_ships_only_the_pinned_pickle(self):
        spec = registry.TRANSLATION_MODEL_SPECS["nllb-600m"]
        files = {f.path for f in spec.files}
        assert "pytorch_model.bin" in files
        assert not any(name.endswith(".safetensors") for name in files)
        # 2.48 GB, not the 1.3 GB the UI used to claim.
        assert spec.download_size_mb == 2483

    def test_pinned_configs_are_guarded(self):
        qwen = registry.QWEN_MODEL_SPECS["0.6b"]
        assert set(qwen.guarded_json_files) == {
            "config.json", "generation_config.json", "preprocessor_config.json",
            "speech_tokenizer/config.json", "speech_tokenizer/configuration.json",
            "speech_tokenizer/preprocessor_config.json", "tokenizer_config.json",
        }
        assert registry.WHISPER_MODEL_SPECS["base"].guarded_json_files == []


# ---------------------------------------------------------------------------
# Integrity marker (no huggingface_hub needed)
# ---------------------------------------------------------------------------


def _make_spec(tmp_path: Path, files: dict[str, bytes], rules=None) -> tuple[ModelSpec, Path]:
    snapshot = tmp_path / "snapshot"
    for rel, content in files.items():
        target = snapshot / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(content)
    spec = ModelSpec(
        key="t",
        label="Test Model",
        repo_id="Org/test",
        revision="0" * 40,
        files=tuple(PinnedFile(rel, len(c), hashlib.sha256(c).hexdigest()) for rel, c in files.items()),
        config_rules=rules,
    )
    return spec, snapshot


class TestVerifySnapshot:
    def test_verifies_and_caches_results(self, tmp_path, monkeypatch):
        spec, snapshot = _make_spec(tmp_path, {"a.bin": b"x" * 1000, "config.json": b"{}"})
        calls = []
        real = registry._sha256_file
        monkeypatch.setattr(registry, "_sha256_file", lambda p: calls.append(p.name) or real(p))

        assert verify_snapshot(spec, snapshot) == []
        assert sorted(calls) == ["a.bin", "config.json"]
        marker = json.loads((snapshot / registry.INTEGRITY_MARKER).read_text())
        assert marker["a.bin"]["sha256"] == spec.files[0].sha256

        calls.clear()
        assert verify_snapshot(spec, snapshot) == []
        assert calls == []  # size + mtime unchanged: no re-hash

    def test_modified_file_is_rehashed_and_rejected(self, tmp_path):
        spec, snapshot = _make_spec(tmp_path, {"a.bin": b"x" * 1000})
        assert verify_snapshot(spec, snapshot) == []
        (snapshot / "a.bin").write_bytes(b"y" * 1000)  # same size, new mtime
        os.utime(snapshot / "a.bin", ns=(1, 1))
        assert verify_snapshot(spec, snapshot) == ["a.bin"]

    def test_size_mismatch_and_missing_files_fail_without_hashing(self, tmp_path, monkeypatch):
        spec, snapshot = _make_spec(tmp_path, {"a.bin": b"x" * 10, "b.bin": b"z"})
        (snapshot / "a.bin").write_bytes(b"x" * 11)
        (snapshot / "b.bin").unlink()
        monkeypatch.setattr(registry, "_sha256_file", lambda p: pytest.fail("hashed"))
        assert sorted(verify_snapshot(spec, snapshot)) == ["a.bin", "b.bin"]

    def test_marker_from_the_previous_registry_format_is_reused(self, tmp_path, monkeypatch):
        spec, snapshot = _make_spec(tmp_path, {"model.bin": b"w" * 4096})
        stat = (snapshot / "model.bin").stat()
        (snapshot / registry.INTEGRITY_MARKER).write_text(json.dumps({
            "model.bin": {"sha256": spec.files[0].sha256, "size": stat.st_size, "mtime_ns": stat.st_mtime_ns},
        }))
        monkeypatch.setattr(registry, "_sha256_file", lambda p: pytest.fail("hashed"))
        assert verify_snapshot(spec, snapshot) == []

    def test_forged_marker_with_wrong_hash_is_not_trusted(self, tmp_path):
        spec, snapshot = _make_spec(tmp_path, {"model.bin": b"w" * 4096})
        stat = (snapshot / "model.bin").stat()
        (snapshot / registry.INTEGRITY_MARKER).write_text(json.dumps({
            "model.bin": {"sha256": "0" * 64, "size": stat.st_size, "mtime_ns": stat.st_mtime_ns},
        }))
        (snapshot / "model.bin").write_bytes(b"v" * 4096)
        os.utime(snapshot / "model.bin", ns=(stat.st_atime_ns, stat.st_mtime_ns))
        assert verify_snapshot(spec, snapshot) == ["model.bin"]


# ---------------------------------------------------------------------------
# Config guard (CVE-2026-5241 class gadgets)
# ---------------------------------------------------------------------------

QWEN_RULES = {
    "config.json": ConfigRule(
        top_level=frozenset({"qwen3_tts"}),
        nested=frozenset({"qwen3_tts_talker", "qwen3_tts_talker_code_predictor"}),
    ),
}
GOOD_CONFIG = {
    "model_type": "qwen3_tts",
    "talker_config": {
        "model_type": "qwen3_tts_talker",
        "code_predictor_config": {"model_type": "qwen3_tts_talker_code_predictor", "_name_or_path": ""},
    },
}


def _guard(tmp_path, config, extra=None):
    files = {"config.json": json.dumps(config).encode(), "tokenizer_config.json": b'{"tokenizer_class": "X"}'}
    files.update(extra or {})
    spec, snapshot = _make_spec(tmp_path, files, rules=QWEN_RULES)
    guard_configs(spec, snapshot)
    return snapshot


class TestConfigGuard:
    def test_pinned_shape_passes(self, tmp_path):
        _guard(tmp_path, GOOD_CONFIG)

    def test_lightglue_gadget_is_rejected(self, tmp_path):
        gadget = {
            "model_type": "lightglue",
            "trust_remote_code": True,
            "keypoint_detector_config": {"_name_or_path": "attacker/payload"},
        }
        with pytest.raises(ModelConfigRejected):
            _guard(tmp_path, gadget)

    @pytest.mark.parametrize("key, value", [
        ("trust_remote_code", True),
        ("auto_map", {"AutoConfig": "attacker--repo--mod.Cls"}),
        ("keypoint_detector_config", {"model_type": "superpoint"}),
    ])
    def test_risky_keys_rejected_at_any_depth(self, tmp_path, key, value):
        config = json.loads(json.dumps(GOOD_CONFIG))
        config["talker_config"]["code_predictor_config"][key] = value
        with pytest.raises(ModelConfigRejected):
            _guard(tmp_path, config)

    def test_risky_key_in_a_side_file_is_rejected(self, tmp_path):
        with pytest.raises(ModelConfigRejected):
            _guard(tmp_path, GOOD_CONFIG, {"tokenizer_config.json": b'{"auto_map": {"AutoTokenizer": ["x.Y", null]}}'})

    @pytest.mark.parametrize("value", ["attacker/payload", "speech_tokenizer", "../elsewhere", "/etc"])
    def test_name_or_path_outside_snapshot_is_rejected(self, tmp_path, value):
        config = json.loads(json.dumps(GOOD_CONFIG))
        config["talker_config"]["code_predictor_config"]["_name_or_path"] = value
        with pytest.raises(ModelConfigRejected):
            _guard(tmp_path, config)

    def test_absolute_path_inside_snapshot_is_allowed(self, tmp_path):
        config = json.loads(json.dumps(GOOD_CONFIG))
        config["talker_config"]["code_predictor_config"]["_name_or_path"] = str((tmp_path / "snapshot").resolve())
        _guard(tmp_path, config)

    def test_unexpected_model_types_are_rejected(self, tmp_path):
        top = dict(GOOD_CONFIG, model_type="lightglue")
        with pytest.raises(ModelConfigRejected):
            _guard(tmp_path / "a", top)
        nested = json.loads(json.dumps(GOOD_CONFIG))
        nested["talker_config"]["model_type"] = "superpoint"
        with pytest.raises(ModelConfigRejected):
            _guard(tmp_path / "b", nested)
        with pytest.raises(ModelConfigRejected):
            _guard(tmp_path / "c", GOOD_CONFIG, {"tokenizer_config.json": b'{"model_type": "bert"}'})

    def test_non_object_config_is_rejected(self, tmp_path):
        with pytest.raises(ModelConfigRejected):
            _guard(tmp_path, ["not", "an", "object"])


# ---------------------------------------------------------------------------
# Download / offline behaviour with the real huggingface_hub (child process)
# ---------------------------------------------------------------------------


def _scenario(name: str) -> dict:
    out = assert_ok(run_python(
        f"from tests.registry_scenarios import {name}; {name}()",
        env=clean_env(),
        timeout=120,
    ))
    return json.loads(out.strip().splitlines()[-1])


@needs_hub
class TestResolveWithRealHub:
    def test_first_load_downloads_pinned_files_then_cached_loads_make_no_requests(self):
        result = _scenario("scenario_download_then_cached")
        assert result["path_ok"] and result["same_path"]
        assert result["files_present"] == [
            ".privatevoice-integrity.json", "config.json", "model.safetensors", "speech_tokenizer/config.json",
        ]
        rev = "1" * 40
        # Only the pinned commit is ever asked for; never "main".
        assert all(rev in path for path in result["first_paths"]), result["first_paths"]
        assert not any("/main" in path for path in result["first_paths"])
        assert result["download_started_calls"] == 1
        assert result["marker_keys"] == ["config.json", "model.safetensors", "speech_tokenizer/config.json"]
        # Byte progress: ends at the exact pinned total, with values in between.
        assert result["progress_last"] == [result["total"], result["total"]]
        assert result["progress_intermediate"]
        # The second load is served from the cache: zero requests, zero sockets.
        assert result["second_requests"] == 0
        assert result["second_connects"] == 0
        assert result["second_lookups"] == 0

    def test_offline_with_nothing_cached_gives_an_actionable_error(self):
        result = _scenario("scenario_offline_missing")
        error = result["error"]
        assert error["type"] == "ModelUnavailableError"
        assert "huggingface.co could not be reached" in error["message"]
        assert "Fake TTS" in error["message"]

    def test_partial_snapshot_is_never_used(self):
        result = _scenario("scenario_partial_snapshot_offline")
        assert result["found"] is None
        assert result["error"]["type"] == "ModelUnavailableError"

    def test_tampered_config_is_refused_offline(self):
        result = _scenario("scenario_tampered_offline")
        assert result["error"]["type"] == "ModelIntegrityError"
        assert "config.json" in result["error"]["message"]
        assert result["config_still_tampered"]

    def test_tampered_weights_are_repaired_from_the_pinned_commit(self):
        result = _scenario("scenario_tampered_repaired_online")
        assert result["repaired"]
        assert result["refetched"], "expected a re-download"
        assert all("1" * 40 in path for path in result["refetched"])
        assert any(path.endswith("/model.safetensors") for path in result["refetched"])
        # The repair is a tracked download session with byte progress over
        # just the re-fetched file, and the tracker ends in "complete".
        assert result["download_started_calls"] == 1
        total = result["repair_total"]
        assert result["progress_first"] == [0, total]
        assert result["progress_last"] == [total, total]
        assert result["progress_intermediate"]
        assert result["statuses"] == ["downloading"]
        assert result["tracker_bytes"] == total
        assert result["tracker_final"] == "complete"

    def test_renamed_repo_cache_and_moved_main_do_not_trigger_network(self):
        result = _scenario("scenario_alias_and_pinned_revision")
        assert result["path_is_alias"]
        assert result["revision"] == "1" * 40
        assert result["connects"] == 0 and result["lookups"] == 0

    def test_online_download_fetches_only_pinned_files(self):
        result = _scenario("scenario_online_requests_only_pinned_files")
        assert not any("pytorch_model.bin" in p or "README.md" in p for p in result["paths"])
        assert "pytorch_model.bin" not in result["present"]


REAL_HF_HOME = os.environ.get("PRIVATEVOICE_TEST_HF_HOME")


@needs_hub
@pytest.mark.skipif(not REAL_HF_HOME, reason="set PRIVATEVOICE_TEST_HF_HOME to a (cloned) real model cache")
def test_real_cache_resolves_offline_with_zero_network():
    env = clean_env(HF_HOME=REAL_HF_HOME, HF_HUB_CACHE=str(Path(REAL_HF_HOME) / "hub"))
    out = assert_ok(run_python(
        "from tests.registry_scenarios import scenario_real_cache_offline as s; s()",
        env=env, timeout=900,
    ))
    results = json.loads(out.strip().splitlines()[-1])
    cached = {k: v for k, v in results.items() if v != "not cached"}
    assert cached, results
    for key, value in cached.items():
        assert value["outcome"].startswith("ok:"), (key, value)
        assert value["connects"] == 0 and value["lookups"] == 0, (key, value)


@pytest.mark.skipif(os.environ.get("PV_NETWORK_TESTS") != "1", reason="network test; set PV_NETWORK_TESTS=1")
def test_pins_match_huggingface():
    """Every pinned revision exists and every pinned file has the pinned size and sha256."""
    import urllib.request

    def fetch(url: str) -> bytes:
        with urllib.request.urlopen(url, timeout=60) as response:  # noqa: S310 - fixed https host
            return response.read()

    for spec in registry.all_specs():
        info = json.loads(fetch(f"https://huggingface.co/api/models/{spec.repo_id}/revision/{spec.revision}"))
        assert info["sha"] == spec.revision, spec.key
        tree = {}
        for directory in sorted({str(Path(f.path).parent) for f in spec.files}):
            suffix = "" if directory == "." else f"/{directory}"
            for entry in json.loads(fetch(
                f"https://huggingface.co/api/models/{spec.repo_id}/tree/{spec.revision}{suffix}"
            )):
                tree[entry["path"]] = entry
        for pinned in spec.files:
            entry = tree.get(pinned.path)
            assert entry is not None, (spec.key, pinned.path)
            assert entry["size"] == pinned.size, (spec.key, pinned.path)
            if entry.get("lfs"):
                assert entry["lfs"]["oid"] == pinned.sha256, (spec.key, pinned.path)
            else:
                content = fetch(f"https://huggingface.co/{spec.repo_id}/resolve/{spec.revision}/{pinned.path}")
                assert hashlib.sha256(content).hexdigest() == pinned.sha256, (spec.key, pinned.path)
