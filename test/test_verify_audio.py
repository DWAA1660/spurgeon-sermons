"""Unit tests for scripts/verify_audio.py detectors and helpers."""

import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import verify_audio as va  # noqa: E402


class TestNormalization(unittest.TestCase):
    def test_spoken_and_uk_variants(self):
        self.assertEqual(
            va.normalize_words("The Saviour's honour, to-day, amongst us."),
            ["the", "savior's", "honor", "today", "among", "us"],
        )

    def test_numbers_and_ordinals(self):
        self.assertEqual(
            va.normalize_words("In chapter 3, verse 16, on the 1st day."),
            ["in", "chapter", "three", "verse", "sixteen", "on", "the", "first", "day"],
        )

    def test_whisper_compound_splits_do_not_trigger_false_repeat(self):
        expected = va.normalize_words("That is yourself, yes, that is yourself, holding the sceptre.")
        heard = va.normalize_words("That is your self, yes, that is your self, holding the scepter.")
        self.assertEqual(va.detect_repetitions(expected, heard), [])
        self.assertEqual(va.diff_expected_heard(expected, heard)["ratio"], 1.0)


class TestRepetitionDetector(unittest.TestCase):
    def test_catches_triple_word_repeat(self):
        expected = va.normalize_words("Let us keep the remembrance of Christ in our hearts.")
        heard = va.normalize_words("Let us keep the remembrance remembrance remembrance of Christ in our hearts.")
        reps = va.detect_repetitions(expected, heard)
        self.assertTrue(any(r["phrase"] == "remembrance" and r["count"] == 3 for r in reps))

    def test_catches_phrase_loop(self):
        expected = va.normalize_words("We come to the table of the Lord with joy.")
        heard = va.normalize_words("We come to the table to the table to the table of the Lord with joy.")
        reps = va.detect_repetitions(expected, heard)
        self.assertTrue(any(r["phrase"] == "to the table" and r["count"] == 3 for r in reps))

    def test_allows_expected_repetition(self):
        expected = va.normalize_words("Holy, holy, holy is the Lord of hosts.")
        heard = va.normalize_words("Holy, holy, holy is the Lord of hosts.")
        self.assertEqual(va.detect_repetitions(expected, heard), [])

    def test_catches_nearby_echo(self):
        expected = va.normalize_words(
            "He gave his only begotten Son that whosoever believeth in him should not perish but have everlasting life."
        )
        heard = va.normalize_words(
            "He gave his only begotten Son that whosoever believeth in him only begotten Son should not perish but have everlasting life."
        )
        reps = va.detect_repetitions(expected, heard)
        self.assertTrue(any(r["kind"] == "nearby_phrase" for r in reps))

    def test_ignores_homophone_pair_in_nearby_phrase(self):
        expected = va.normalize_words(
            "thirdly the gracious help to our memory this do in remembrance of me and fourthly the gentle command this do in remembrance of me"
        )
        heard = va.normalize_words(
            "thirdly the gracious help to our memory this due in remembrance of me and fourthly the gentle command this due in remembrance of me"
        )
        self.assertEqual(va.detect_repetitions(expected, heard), [])


class TestDiffClassification(unittest.TestCase):
    def test_detects_cutoff_tail(self):
        expected = va.normalize_words("The Lord is my shepherd I shall not want forever and ever.")
        heard = va.normalize_words("The Lord is my shepherd I shall not")
        diff = va.diff_expected_heard(expected, heard)
        self.assertGreaterEqual(diff["tailMissing"], 3)

    def test_detects_critical_negation_drop(self):
        expected = va.normalize_words("We shall never forget the love of God.")
        heard = va.normalize_words("We shall forget the love of God.")
        diff = va.diff_expected_heard(expected, heard)
        self.assertTrue(any("never" in f["words"] for f in diff["criticalFlips"]))

    def test_detects_clean_match(self):
        expected = va.normalize_words("Grace be unto you and peace from God our Father.")
        heard = va.normalize_words("Grace be unto you and peace from God our Father.")
        diff = va.diff_expected_heard(expected, heard)
        self.assertEqual(diff["ratio"], 1.0)
        self.assertEqual(diff["missingWords"], 0)
        self.assertEqual(diff["repetitions"], [])


class TestSilenceDetector(unittest.TestCase):
    def test_detects_long_gap_and_bridges_click(self):
        sr = va.SAMPLE_RATE
        # 1s tone, 3s silence (with a 10ms click in the middle), 1s tone
        t = np.linspace(0, 1.0, sr, dtype=np.float32)
        tone = 0.2 * np.sin(2 * np.pi * 440 * t)
        silence = np.zeros(3 * sr, dtype=np.float32)
        silence[int(1.5 * sr) : int(1.5 * sr) + int(0.01 * sr)] = 0.3  # 10ms click
        wave = np.concatenate([tone, silence, tone])
        gaps = va.detect_silences(wave, threshold_db=-38.0, min_gap=2.0)
        self.assertEqual(len(gaps), 1)
        self.assertGreaterEqual(gaps[0]["duration"], 2.9)


class TestPatchQueue(unittest.TestCase):
    def test_builds_patch_queue(self):
        results = [
            {"slug": "sermon-a", "status": "fail", "flaggedAnchors": ["p1"], "patchAnchors": ["p1", "p4"]},
            {"slug": "sermon-b", "status": "pass", "flaggedAnchors": []},
        ]
        q = va.build_patch_queue(results)
        self.assertEqual(q["totalSermons"], 1)
        self.assertEqual(q["totalParagraphs"], 2)
        self.assertEqual(q["items"], [{"slug": "sermon-a", "anchors": ["p1", "p4"]}])


if __name__ == "__main__":
    unittest.main()
