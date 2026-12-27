"""Unit tests for tools/release.py (no network)."""

import hashlib
import io
import json
import os
import re
import subprocess

import pytest
import release


def test_add_version_keeps_older_versions_sorted():
    feed = release.add_version({}, "talk@kingfisher", "1.0.10", "https://x/a.xpi", "aa")
    feed = release.add_version(feed, "talk@kingfisher", "1.0.9", "https://x/b.xpi", "bb")
    versions = [e["version"] for e in feed["addons"]["talk@kingfisher"]["updates"]]
    assert versions == ["1.0.9", "1.0.10"]


def test_add_version_replaces_the_same_version():
    feed = release.add_version({}, "talk@kingfisher", "1.0.0", "https://x/old.xpi", "aa")
    feed = release.add_version(feed, "talk@kingfisher", "1.0.0", "https://x/new.xpi", "bb")
    entries = feed["addons"]["talk@kingfisher"]["updates"]
    assert entries == [{"version": "1.0.0", "update_link": "https://x/new.xpi", "update_hash": "sha256:bb"}]


def test_feed_url_points_to_github_pages_and_download_url_to_the_release(monkeypatch):
    monkeypatch.setenv("GITHUB_REPOSITORY", "Owner/Kingfisher")
    assert release.feed_url("talk") == "https://owner.github.io/Kingfisher/talk/updates.json"
    assert release.download_url("talk-v1.0.0", "kingfisher-talk-1.0.0.xpi") == (
        "https://github.com/Owner/Kingfisher/releases/download/talk-v1.0.0/kingfisher-talk-1.0.0.xpi"
    )


XPI = b"the add-on"
SHA256 = hashlib.sha256(XPI).hexdigest()
DIGEST = f"sha256:{SHA256}"


def rel(tag, immutable=True, assets=None, **extra):
    version = tag.rsplit("-v", 1)[-1]
    if assets is None:
        xpi = f"kingfisher-talk-{version}.xpi"
        assets = [{"name": xpi, "digest": DIGEST}, {"name": f"{xpi}.asc", "digest": DIGEST}]
    return {"tag_name": tag, "immutable": immutable, "draft": False, "prerelease": False, "assets": assets, **extra}


def test_feed_has_the_immutable_releases_of_the_addon_only(monkeypatch):
    monkeypatch.setenv("GITHUB_REPOSITORY", "owner/Kingfisher")
    releases = [
        rel("talk-v1.0.2"),
        rel("talk-v1.0.5", immutable=False),
        rel("talk-v1.0.3", draft=True),
        rel("talk-v1.0.4", prerelease=True),
        rel("talk-updates"),
        rel("calendar-v1.0.5"),
        rel("talk-v1.0.10"),
    ]
    entries = release.feed_for("talk", "talk@kingfisher", releases)["addons"]["talk@kingfisher"]["updates"]
    assert [e["version"] for e in entries] == ["1.0.2", "1.0.10"]
    assert entries[0] == {
        "version": "1.0.2",
        "update_link": "https://github.com/owner/Kingfisher/releases/download/talk-v1.0.2/kingfisher-talk-1.0.2.xpi",
        "update_hash": DIGEST,
    }


def test_feed_stops_when_a_release_has_no_xpi_digest(monkeypatch):
    monkeypatch.setenv("GITHUB_REPOSITORY", "owner/Kingfisher")
    for assets in ([], [{"name": "kingfisher-talk-1.0.2.xpi"}], [{"name": "other.xpi", "digest": DIGEST}]):
        with pytest.raises(SystemExit):
            release.feed_for("talk", "talk@kingfisher", [rel("talk-v1.0.2", assets=assets)])


def test_feed_without_releases_is_empty():
    assert release.feed_for("talk", "talk@kingfisher", []) == {"addons": {"talk@kingfisher": {"updates": []}}}


def test_feed_stops_when_a_release_has_no_signature(monkeypatch):
    monkeypatch.setenv("GITHUB_REPOSITORY", "owner/Kingfisher")
    unsigned = rel("talk-v2.0.0", assets=[{"name": "kingfisher-talk-2.0.0.xpi", "digest": DIGEST}])
    with pytest.raises(SystemExit, match="no signature"):
        release.feed_for("talk", "talk@kingfisher", [unsigned])


def make_site(tmp_path, monkeypatch, releases, xpi=XPI):
    def download(tag, names, folder):
        for name in names:
            assert f"-{tag.removeprefix('talk-v')}.xpi" in name
            with open(os.path.join(folder, name), "wb") as f:
                f.write(xpi)

    monkeypatch.setattr(release, "download", download)
    monkeypatch.setenv("GITHUB_REPOSITORY", "owner/Kingfisher")
    monkeypatch.setattr("sys.stdin", io.StringIO("\n".join(json.dumps(r) for r in releases)))
    release.site(str(tmp_path))
    feed = json.loads((tmp_path / "talk/updates.json").read_text())["addons"]["talk@kingfisher"]["updates"]
    return feed, (tmp_path / "index.html").read_text()


def test_site_offers_the_newest_version_of_the_feed(tmp_path, monkeypatch):
    feed, page = make_site(tmp_path, monkeypatch, [rel("talk-v2.0.10"), rel("talk-v2.0.9")])
    link = "https://github.com/owner/Kingfisher/releases/download/talk-v2.0.10/kingfisher-talk-2.0.10.xpi"
    assert feed[-1]["update_link"] == link
    assert SHA256 in page and release.FINGERPRINT in page
    assert "2.0.9" not in page and "not available" not in page and "<!--" not in page and "${" not in page
    for name in re.findall(r'(?:src|href)="([\w.-]+)"', page):
        assert (tmp_path / name).is_file(), name
    # Only a file of the same site, with "download": Firefox saves it.
    files = ["kingfisher-talk-2.0.10.xpi", "kingfisher-talk-2.0.10.xpi.asc", "KEYS.asc"]
    assert re.findall(r'href="([^"]+)" download>', page) == files
    assert all(f"curl -O https://owner.github.io/Kingfisher/{name}\n" in page for name in files)


def test_site_stops_when_the_file_is_not_the_one_of_the_release(tmp_path, monkeypatch):
    with pytest.raises(SystemExit, match="not the file of the release"):
        make_site(tmp_path, monkeypatch, [rel("talk-v2.0.0")], xpi=b"other")


def test_site_without_a_release_has_no_download(tmp_path, monkeypatch):
    feed, page = make_site(tmp_path, monkeypatch, [])
    assert feed == [] and "not available" in page
    assert '.xpi"' not in page and "gpg" not in page and "${" not in page


def test_the_fingerprint_is_the_one_of_the_public_key(tmp_path):
    keys = os.path.join(os.path.dirname(release.__file__), "..", "KEYS.asc")
    out = subprocess.run(
        ["gpg", "--homedir", str(tmp_path), "--batch", "--show-keys", "--with-colons", keys],
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    fingerprints = [line.split(":")[9] for line in out.splitlines() if line.startswith("fpr:")]
    assert fingerprints == [release.FINGERPRINT.replace(" ", "")]
