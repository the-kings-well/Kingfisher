"""Unit tests for tools/release.py (no network)."""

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


DIGEST = "sha256:" + "a" * 64


def rel(tag, immutable=True, assets=None, **extra):
    version = tag.rsplit("-v", 1)[-1]
    if assets is None:
        assets = [{"name": f"kingfisher-talk-{version}.xpi", "digest": DIGEST}]
    return {"tag_name": tag, "immutable": immutable, "draft": False, "prerelease": False, "assets": assets, **extra}


def test_feed_has_the_immutable_releases_of_the_addon_only(monkeypatch):
    monkeypatch.setenv("GITHUB_REPOSITORY", "owner/Kingfisher")
    releases = [
        rel("talk-v1.0.2"),
        rel("talk-v1.0.1", immutable=False),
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
