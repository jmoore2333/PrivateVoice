import plistlib

from privatevoice_mcp.app_bundle import BUNDLE_ID, validate_app_bundle


def make_bundle(root, name="PrivateVoice.app", bundle_id=BUNDLE_ID):
    app = root / name
    (app / "Contents").mkdir(parents=True)
    with open(app / "Contents" / "Info.plist", "wb") as f:
        plistlib.dump({"CFBundleIdentifier": bundle_id}, f)
    return app


def test_genuine_bundle_is_accepted_wherever_it_lives(tmp_path):
    app = make_bundle(tmp_path)
    real, problem = validate_app_bundle(str(app))
    assert problem is None
    assert real == str(app.resolve())


def test_other_application_is_refused(tmp_path):
    app = make_bundle(tmp_path, "Terminal.app", "com.apple.Terminal")
    real, problem = validate_app_bundle(str(app))
    assert real is None
    assert "com.apple.Terminal" in problem


def test_non_app_paths_are_refused(tmp_path):
    (tmp_path / "plain").mkdir()
    assert validate_app_bundle(str(tmp_path / "plain"))[0] is None
    assert validate_app_bundle(str(tmp_path / "missing.app"))[0] is None
    assert validate_app_bundle("")[0] is None
    assert validate_app_bundle("/bin/sh")[0] is None


def test_bundle_without_readable_plist_is_refused(tmp_path):
    app = tmp_path / "PrivateVoice.app"
    app.mkdir()
    real, problem = validate_app_bundle(str(app))
    assert real is None and "Info.plist" in problem


def test_symlink_to_another_app_is_judged_by_its_target(tmp_path):
    other = make_bundle(tmp_path, "Other.app", "com.example.other")
    link = tmp_path / "PrivateVoice.app"
    link.symlink_to(other)
    assert validate_app_bundle(str(link))[0] is None
