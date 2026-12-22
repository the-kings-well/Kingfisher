"""Test for addons/talk/tools/fetch_fluent.py: the fonts are part of the reproducible build."""

import importlib.util
from pathlib import Path

from fontTools.fontBuilder import FontBuilder
from fontTools.ttLib.tables._g_l_y_f import Glyph

SCRIPT = Path(__file__).parent.parent / "addons/talk/tools/fetch_fluent.py"


def test_the_same_source_gives_the_same_font_at_another_time(tmp_path, monkeypatch):
    spec = importlib.util.spec_from_file_location("fetch_fluent", SCRIPT)
    fluent = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(fluent)
    src = tmp_path / "src"
    src.mkdir()
    builder = FontBuilder(1000)
    builder.setupGlyphOrder([".notdef"])
    builder.setupCharacterMap({})
    builder.setupGlyf({".notdef": Glyph()})
    builder.setupHorizontalMetrics({".notdef": (500, 0)})
    builder.setupHorizontalHeader()
    builder.setupPost()
    builder.save(src / "a.woff2")
    monkeypatch.setattr(fluent, "SRC", str(src))
    results = []
    for now in (1_000_000_000, 1_700_000_000):
        out = tmp_path / str(now)
        out.mkdir()
        monkeypatch.setattr(fluent, "OUT", str(out))
        monkeypatch.setattr("time.time", lambda now=now: now)
        fluent.strip_font("a.woff2")
        results.append((out / "a.woff2").read_bytes())
    assert results[0] == results[1]
