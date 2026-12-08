import os
import stat
from pathlib import Path

from privatevoice_mcp import sandbox


def test_output_dir_is_private_and_stable():
    d = sandbox.output_dir()
    assert d.is_dir()
    assert stat.S_IMODE(d.stat().st_mode) == 0o700
    assert d.name.startswith("privatevoice-mcp-")
    assert sandbox.output_dir() == d


def test_new_output_path_is_inside_dir_unique_and_private():
    a = sandbox.new_output_path("pv_screenshot_", ".png")
    b = sandbox.new_output_path("pv_screenshot_", ".png")
    assert a != b
    for p in (a, b):
        assert Path(p).is_absolute()
        assert sandbox.is_inside_output_dir(p)
        assert p.endswith(".png")
        assert stat.S_IMODE(os.stat(p).st_mode) == 0o600


def test_is_inside_output_dir_rejects_outside_and_traversal_and_symlinks(tmp_path):
    inside = sandbox.new_output_path("x_", ".wav")
    assert sandbox.is_inside_output_dir(inside)
    assert not sandbox.is_inside_output_dir("/etc/passwd")
    assert not sandbox.is_inside_output_dir(str(sandbox.output_dir() / ".." / "escape.png"))

    outside = tmp_path / "outside.txt"
    outside.write_text("x")
    link = sandbox.output_dir() / "link.png"
    link.symlink_to(outside)
    assert not sandbox.is_inside_output_dir(str(link))
