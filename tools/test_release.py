"""Unit tests for tools/release.py (no network)."""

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


def test_feed_and_download_urls_point_to_github_releases(monkeypatch):
    monkeypatch.setenv("GITHUB_REPOSITORY", "owner/Kingfisher")
    assert release.feed_url("talk") == "https://github.com/owner/Kingfisher/releases/download/talk-updates/updates.json"
    assert release.download_url("talk-v1.0.0", "kingfisher-talk-1.0.0.xpi") == (
        "https://github.com/owner/Kingfisher/releases/download/talk-v1.0.0/kingfisher-talk-1.0.0.xpi"
    )
