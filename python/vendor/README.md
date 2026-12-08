# Vendored wheels

`sox-1.5.0-py3-none-any.whl` is built from the PyPI sdist
`sox-1.5.0.tar.gz` (SHA-256 `12c7be5bb1f548d891fe11e82c08cf5f1a1d74e225298f60082e5aeb2469ada0`).
qwen-tts depends on `sox`, which PyPI publishes only as an sdist, and first-run
setup installs with `--no-build`, so `pyproject.toml` points `sox` at this wheel.

- Wheel SHA-256: `f36611c7228776a7ad357d1db6b573b2a2ff48d8f873e361896433b7f8bce3be`
- Contents: the sdist's `sox/*.py` files unchanged (pure Python, `py3-none-any`).
- Reproduce and check: `scripts/build-vendored-sox.sh` (exits non-zero if the
  rebuild is not byte-identical).

The staging script copies this directory next to the exported `pylock.*.toml`
files, whose `sox` entry refers to it by relative path and SHA-256.
