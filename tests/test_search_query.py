from __future__ import annotations

import sys
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
BACKEND_DIR = REPO_ROOT / "backend"
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from core.search_query import parse_query, match_query
from core.search_engine import OptimizedAudioSearcher


def _file(name: str, haystack: str):
    lower = name.lower()
    return {
        "file_id": name,
        "file_path": "/sounds/" + name,
        "filename": name,
        "_haystack": haystack.lower(),
        "_filename_lower": lower,
        "_filename_base": lower.rsplit(".", 1)[0] if "." in lower else lower,
        "duration": 1.0,
        "format": "wav",
    }


class SearchQuerySyntaxTests(unittest.TestCase):
    def test_space_is_and(self):
        spec = parse_query("舒缓 温柔")
        self.assertEqual(spec.mode, "and")
        self.assertEqual(spec.terms, ("舒缓", "温柔"))
        self.assertTrue(spec.is_structured)

    def test_pipe_and_or_keyword_are_or(self):
        for raw in ("舒缓|温柔", "舒缓 OR 温柔"):
            spec = parse_query(raw)
            self.assertEqual(spec.mode, "or")
            self.assertEqual(set(spec.terms), {"舒缓", "温柔"})

    def test_quotes_are_phrase(self):
        spec = parse_query('"舒缓 温柔"')
        self.assertEqual(spec.phrases, ("舒缓 温柔",))
        self.assertEqual(spec.terms, ())

    def test_single_token_stays_unstructured(self):
        self.assertFalse(parse_query("explosion").is_structured)

    def test_match_query_and_requires_all(self):
        spec = parse_query("舒缓 温柔")
        ok, matched, missing = match_query(spec, "旋律舒缓的钢琴")
        self.assertFalse(ok)
        self.assertEqual(matched, ("舒缓",))
        self.assertEqual(missing, ("温柔",))

    def test_match_query_or_requires_any(self):
        spec = parse_query("舒缓|温柔")
        ok, matched, missing = match_query(spec, "旋律舒缓的钢琴")
        self.assertTrue(ok)
        self.assertEqual(matched, ("舒缓",))
        self.assertEqual(missing, ())


class StructuredKeywordSearchTests(unittest.TestCase):
    def setUp(self):
        self.searcher = OptimizedAudioSearcher.__new__(OptimizedAudioSearcher)
        self.files = [
            _file("a.wav", "a.wav|/sounds/a.wav|舒缓 温柔"),
            _file("舒缓温柔.wav", "舒缓温柔.wav|/sounds/舒缓温柔.wav|舒缓 温柔"),
            _file("c.wav", "c.wav|/sounds/c.wav|舒缓 轻快"),
        ]

    def test_and_returns_full_then_partial_labeled(self):
        full, partial = self.searcher._structured_keyword_search(
            "舒缓 温柔", files_snapshot=self.files
        )
        self.assertEqual({r.filename for r in full}, {"a.wav", "舒缓温柔.wav"})
        for result in full:
            self.assertEqual(result.metadata["match_mode"], "full")
        self.assertEqual([r.filename for r in partial], ["c.wav"])
        self.assertEqual(partial[0].metadata["match_mode"], "partial")
        self.assertEqual(partial[0].metadata["matched_tokens"], ["舒缓"])
        self.assertEqual(partial[0].metadata["missing_tokens"], ["温柔"])
        self.assertLess(partial[0].similarity, full[-1].similarity)

    def test_or_matches_any_without_partial_label(self):
        full, partial = self.searcher._structured_keyword_search(
            "舒缓|温柔", files_snapshot=self.files
        )
        self.assertEqual(len(full), 3)
        self.assertEqual(partial, [])
        self.assertTrue(all(r.metadata["match_mode"] == "full" for r in full))

    def test_phrase_requires_contiguous_substring(self):
        full, partial = self.searcher._structured_keyword_search(
            '"舒缓温柔"', files_snapshot=self.files
        )
        self.assertEqual([r.filename for r in full], ["舒缓温柔.wav"])
        self.assertEqual(partial, [])


if __name__ == "__main__":
    unittest.main()
