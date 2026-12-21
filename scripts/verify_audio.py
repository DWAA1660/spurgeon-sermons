"""Full verification suite for finished Spurgeon sermon MP3/JSON pairs.

Designed to catch all three major production defects across thousands of sermons:
  1. Excessive silence gaps (leading, trailing, or mid-sermon dead air).
  2. Missing, silent, or cut-off paragraphs (DSP + Whisper tail/deletion checks).
  3. Repeated words or phrase loops (DSP slow-WPM heuristic + Whisper n-gram detector).

Plus integrity checks: missing pairs, SHA-256 audioHash/sourceHash drift,
duration mismatches, non-monotonic paragraph timestamps, clipping, and near-silence.

Two-tier workflow (fast first, Whisper where needed or sharded on GPU):

    # Tier 1: Fast zero-ML structural + silence + per-paragraph WPM scan (entire library)
    python3 scripts/verify_audio.py --audio-dir public/audio --library-dir public/library \
        --tier fast --report reports/tier1.json --patch-queue reports/patch-queue-fast.json

    # Tier 2 (targeted): Whisper-verify ONLY sermons/paragraphs flagged by Tier 1
    python3 scripts/verify_audio.py --audio-dir public/audio --library-dir public/library \
        --tier whisper --from-report reports/tier1.json --only-flagged-paragraphs \
        --model distil-large-v3 --device cuda --report reports/tier2-targeted.json \
        --patch-queue reports/patch-queue-whisper.json

    # Tier 2 (single sermon): Deep check one sermon (e.g. the-remembrance-of-christ)
    python3 scripts/verify_audio.py --audio-dir public/audio --library-dir public/library \
        --tier whisper --slug the-remembrance-of-christ --model small.en --device cpu

    # Tier 2 (full catalog, sharded & resumable across GPUs):
    python3 scripts/verify_audio.py --audio-dir public/audio --library-dir public/library \
        --tier whisper --shard 1/4 --resume --state reports/verify-s1.jsonl \
        --model large-v3-turbo --device cuda --report reports/verify-s1.json
"""

from __future__ import annotations

import argparse
import difflib
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
import unicodedata
from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

import numpy as np


SAMPLE_RATE = 24000
FRAME_MS = 20
WHISPER_RATE = 16000

HEADER_LINE_RE = re.compile(
    r"^(?:\(?no\.\s*\d+|a sermon(?:\s|$)|delivered by\b|"
    r"at the metropolitan tabernacle\b|"
    r"by (?:the )?(?:rev(?:erend)?\.?\s+)?c\s*\.\s*h\s*\.\s*spurgeon\b)",
    re.I,
)

# Canonical spelling variants to reduce Whisper false positives on 19th-century prose
SPOKEN_SPELLING = {
    "be cause": "because",
    "death beds": "deathbeds",
    "ever more": "evermore",
    "for ever": "forever",
    "for evermore": "forevermore",
    "hand writing": "handwriting",
    "now a days": "nowadays",
    "nut shell": "nutshell",
    "some one": "someone",
    "to day": "today",
    "to morrow": "tomorrow",
    "to night": "tonight",
    "per adventure": "peradventure",
    "pair adventure": "peradventure",
    "all mighty": "almighty",
    "with out": "without",
    "there fore": "therefore",
    "where fore": "wherefore",
    "your self": "yourself",
    "my self": "myself",
    "him self": "himself",
    "her self": "herself",
    "it self": "itself",
    "our selves": "ourselves",
    "your selves": "yourselves",
    "them selves": "themselves",
    "up stairs": "upstairs",
    "down stairs": "downstairs",
    "any thing": "anything",
    "every thing": "everything",
    "some thing": "something",
    "no thing": "nothing",
    "through out": "throughout",
    "can not": "cannot",
    "al together": "altogether",
    "up on": "upon",
}

US_UK_VARIANTS = {
    "honour": "honor", "honoured": "honored", "honours": "honors", "honourable": "honorable",
    "favour": "favor", "favoured": "favored", "favours": "favors", "favourable": "favorable",
    "saviour": "savior", "saviours": "saviors",
    "labour": "labor", "laboured": "labored", "labours": "labors", "labourer": "laborer", "labourers": "laborers",
    "colour": "color", "coloured": "colored", "colours": "colors",
    "neighbour": "neighbor", "neighbours": "neighbors",
    "endeavour": "endeavor", "endeavoured": "endeavored", "endeavours": "endeavors",
    "splendour": "splendor", "fervour": "fervor", "humour": "humor", "vigour": "vigor",
    "armour": "armor", "harbour": "harbor", "behaviour": "behavior", "valour": "valor",
    "judgement": "judgment", "acknowledgement": "acknowledgment",
    "fulfil": "fulfill", "fulfilled": "fulfilled", "skilful": "skillful", "wilful": "willful",
    "shew": "show", "shewed": "showed", "shewn": "shown", "shews": "shows",
    "whilst": "while", "amongst": "among", "amidst": "amid", "towards": "toward",
    "afterwards": "afterward", "forwards": "forward", "backwards": "backward",
    "centre": "center", "centres": "centers", "theatre": "theater", "lustre": "luster",
    "sceptre": "scepter", "sceptres": "scepters", "spectre": "specter", "sepulchre": "sepulcher",
    "sombre": "somber", "calibre": "caliber", "meagre": "meager", "fibre": "fiber",
    "oh": "o",
    "defence": "defense", "offence": "offense", "pretence": "pretense", "licence": "license",
    "practise": "practice", "counselled": "counseled", "counsellor": "counselor",
    "travelled": "traveled", "traveller": "traveler", "marvelled": "marveled",
    "marvellous": "marvelous", "worshipped": "worshiped", "worshipper": "worshiper",
    "baptise": "baptize", "baptised": "baptized", "realise": "realize", "realised": "realized",
    "recognise": "recognize", "recognised": "recognized",
    "chastise": "chastize", "sympathise": "sympathize", "emphasise": "emphasize",
    "organisation": "organization", "glorify": "glorify",
    "grey": "gray", "plough": "plow", "draught": "draft", "gaol": "jail",
    "woe": "woe", "wo": "woe",
    "aye": "ay", "yea": "yea",
}

CRITICAL_WORDS = {"no", "not", "never", "none", "nothing", "cannot", "without"}

_ONES = [
    "", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
    "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen",
    "seventeen", "eighteen", "nineteen",
]
_TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"]
_ORDINAL_MAP = {
    "one": "first", "two": "second", "three": "third", "five": "fifth",
    "eight": "eighth", "nine": "ninth", "twelve": "twelfth",
}


def int_to_words(n: int) -> str:
    """Convert small non-negative integers (0..9999) to spoken English words."""
    if n < 0 or n > 9999:
        return str(n)
    if n == 0:
        return "zero"
    parts: list[str] = []
    if n >= 1000:
        parts.append(_ONES[n // 1000] + " thousand")
        n %= 1000
    if n >= 100:
        parts.append(_ONES[n // 100] + " hundred")
        n %= 100
    if n >= 20:
        ten = _TENS[n // 10]
        one = _ONES[n % 10]
        parts.append(f"{ten} {one}".strip())
    elif n > 0:
        parts.append(_ONES[n])
    return " ".join(parts)


def ordinal_to_words(n: int) -> str:
    base = int_to_words(n)
    tokens = base.split()
    last = tokens[-1]
    if last in _ORDINAL_MAP:
        tokens[-1] = _ORDINAL_MAP[last]
    elif last.endswith("y"):
        tokens[-1] = last[:-1] + "ieth"
    else:
        tokens[-1] = last + "th"
    return " ".join(tokens)


SECTION_NUMERALS = {
    "I": "One", "II": "Two", "III": "Three", "IV": "Four", "V": "Five",
    "VI": "Six", "VII": "Seven", "VIII": "Eight", "IX": "Nine", "X": "Ten",
}
SECTION_NUMERAL_RE = re.compile(r"^(" + "|".join(sorted(SECTION_NUMERALS, key=len, reverse=True)) + r")\.\s+")


def spoken_text(text: str) -> str:
    """Mirror scripts/narrate.py spoken_text() without importing torch/qwen_tts."""
    text = SECTION_NUMERAL_RE.sub(lambda m: f"{SECTION_NUMERALS[m[1]]}. ", text)
    text = re.sub(r"\bC\s*\.\s*H\s*\.", "C H", text)
    titles = {"Rev": "Reverend", "Dr": "Doctor", "Mr": "Mister", "Mrs": "Missus"}
    text = re.sub(r"\b(Rev|Dr|Mr|Mrs)\.(?=\s+[A-Z])", lambda m: titles[m[1]], text)
    return re.sub(r"\b(\d+):(\d+)\b", r"chapter \1, verse \2", text)


def expected_blocks(sermon: dict) -> list[dict]:
    """Mirror scripts/narrate.py header-skipping filter for sermon blocks."""
    out = []
    for index, block in enumerate(sermon.get("blocks") or []):
        text = str(block.get("text") or "")
        if index >= 5 or len(text) > 240 or not HEADER_LINE_RE.search(text):
            out.append({
                "id": block["id"],
                "type": block.get("type", "paragraph"),
                "text": text,
                "spoken": spoken_text(text),
            })
    return out


def normalize_words(text: str) -> list[str]:
    """Normalize text for low-false-positive ASR comparison."""
    text = unicodedata.normalize("NFKC", text).casefold()
    text = text.replace("\u2019", "'").replace("\u2018", "'").replace("\u2014", " ").replace("\u2013", " ")
    text = text.replace("-", " ")
    # Expand ordinals like 1st, 2nd, 3rd, 24th
    text = re.sub(r"\b(\d+)(?:st|nd|rd|th)\b", lambda m: ordinal_to_words(int(m[1])) if len(m[1]) <= 4 else m[0], text)
    # Expand standalone small integers (0..9999)
    text = re.sub(r"\b(\d{1,4})\b", lambda m: int_to_words(int(m[1])), text)
    tokens = re.findall(r"[a-z]+(?:'[a-z]+)?|\d+", text)
    joined = " ".join(tokens)
    for variant, canonical in SPOKEN_SPELLING.items():
        if variant in joined:
            joined = re.sub(rf"\b{re.escape(variant)}\b", canonical, joined)
    out = []
    for tok in joined.split():
        if tok.endswith("'s") and tok[:-2] in US_UK_VARIANTS:
            out.append(US_UK_VARIANTS[tok[:-2]] + "'s")
        else:
            out.append(US_UK_VARIANTS.get(tok, tok))
    return out


def detect_repetitions(expected: list[str], heard: list[str]) -> list[dict]:
    """Detect repeated words or phrases present in `heard` but NOT in `expected`.

    Catches:
      - Consecutive repeated unigrams (e.g. 'lord lord lord' >= 3x when expected <= 1x)
      - Consecutive repeated bigrams/n-grams (2..8 words repeated back-to-back >= 2x)
      - Local sliding-window repeats where a 3..8 word phrase appears extra times
        within 24 words of itself compared to the expected text.
    """
    findings: list[dict] = []
    seen_spans: list[tuple[int, int]] = []

    def overlaps(start: int, end: int) -> bool:
        return any(not (end <= s or start >= e) for s, e in seen_spans)

    def exp_ngram_counts(n: int) -> Counter[tuple[str, ...]]:
        return Counter(tuple(expected[i : i + n]) for i in range(max(0, len(expected) - n + 1)))

    # 1. Consecutive repeated phrases (longest n first so 4-word loop isn't double-counted as 2-word)
    for n in range(8, 1, -1):
        if len(heard) < 2 * n:
            continue
        exp_counts = exp_ngram_counts(n)
        i = 0
        while i + 2 * n <= len(heard):
            gram = tuple(heard[i : i + n])
            if gram == tuple(heard[i + n : i + 2 * n]):
                reps = 2
                j = i + 2 * n
                while j + n <= len(heard) and tuple(heard[j : j + n]) == gram:
                    reps += 1
                    j += n
                # Count how many consecutive times this gram appears in expected
                max_exp_reps = 0
                k = 0
                while k + n <= len(expected):
                    if tuple(expected[k : k + n]) == gram:
                        c = 1
                        while k + (c + 1) * n <= len(expected) and tuple(expected[k + c * n : k + (c + 1) * n]) == gram:
                            c += 1
                        max_exp_reps = max(max_exp_reps, c)
                        k += c * n
                    else:
                        k += 1
                if reps > max(1, max_exp_reps) and not overlaps(i, j):
                    # Also guard against legitimate repeated non-consecutive usage like "amen, amen"
                    if exp_counts[gram] < reps:
                        findings.append({
                            "kind": "consecutive_phrase",
                            "phrase": " ".join(gram),
                            "count": reps,
                            "expectedCount": exp_counts[gram],
                            "heardIndex": i,
                        })
                        seen_spans.append((i, j))
                        i = j
                        continue
            i += 1

    # 2. Consecutive repeated single words (3+ in a row when not in expected, or 2+ for longer words)
    exp_uni = exp_ngram_counts(1)
    i = 0
    while i < len(heard):
        w = heard[i]
        j = i + 1
        while j < len(heard) and heard[j] == w:
            j += 1
        run_len = j - i
        if run_len >= 2 and not overlaps(i, j):
            # Check max consecutive run of `w` in expected
            max_exp_run = 0
            k = 0
            while k < len(expected):
                if expected[k] == w:
                    m = k + 1
                    while m < len(expected) and expected[m] == w:
                        m += 1
                    max_exp_run = max(max_exp_run, m - k)
                    k = m
                else:
                    k += 1
            # Flag 3+ consecutive repeats, OR 2 consecutive repeats of a content word (len >= 4) that's not repeated in expected
            is_suspicious = (run_len >= 3 and run_len > max_exp_run) or (
                run_len == 2 and max_exp_run <= 1 and len(w) >= 4 and exp_uni[(w,)] < 2
            )
            if is_suspicious:
                findings.append({
                    "kind": "consecutive_word",
                    "phrase": w,
                    "count": run_len,
                    "expectedCount": exp_uni[(w,)],
                    "heardIndex": i,
                })
                seen_spans.append((i, j))
        i = j

    # 3. Near-duplicate phrase echo (3..8 words repeated within a 24-word window more than expected)
    for n in (5, 4, 3):
        if len(heard) < 2 * n:
            continue
        exp_counts = exp_ngram_counts(n)
        heard_counts = Counter(tuple(heard[i : i + n]) for i in range(len(heard) - n + 1))
        positions: dict[tuple[str, ...], list[int]] = {}
        for i in range(len(heard) - n + 1):
            gram = tuple(heard[i : i + n])
            if heard_counts[gram] > exp_counts[gram]:
                positions.setdefault(gram, []).append(i)
        for gram, idxs in positions.items():
            if len(idxs) < 2:
                continue
            close_pairs = [
                (a, b) for a, b in zip(idxs, idxs[1:]) if (b - a) <= 24
            ]
            if close_pairs:
                # Guard against homophone substitutions (e.g. "this do" -> "this due" twice):
                # count how many expected n-grams share >= (n - 1) words in matching positions.
                fuzzy_exp = 0
                for k in range(max(0, len(expected) - n + 1)):
                    matches = sum(1 for a, b in zip(gram, expected[k : k + n]) if a == b)
                    if matches >= n - 1:
                        fuzzy_exp += 1
                if heard_counts[gram] <= fuzzy_exp:
                    continue
                start, end = close_pairs[0][0], close_pairs[0][1] + n
                if not overlaps(start, end):
                    findings.append({
                        "kind": "nearby_phrase",
                        "phrase": " ".join(gram),
                        "count": heard_counts[gram],
                        "expectedCount": max(exp_counts[gram], fuzzy_exp),
                        "heardIndex": start,
                    })
                    seen_spans.append((start, end))

    return findings


def diff_expected_heard(expected: list[str], heard: list[str]) -> dict:
    """Compare normalized expected and heard word lists and classify issues."""
    matcher = difflib.SequenceMatcher(a=expected, b=heard, autojunk=False)
    edits = []
    missing_words = 0
    inserted_words = 0
    critical_flips = []
    tail_missing = 0
    total_exp = len(expected)

    opcodes = matcher.get_opcodes()
    for tag, i1, i2, j1, j2 in opcodes:
        if tag == "equal":
            continue
        exp_slice = expected[i1:i2]
        hrd_slice = heard[j1:j2]
        edits.append({
            "kind": tag,
            "expected": " ".join(exp_slice),
            "heard": " ".join(hrd_slice),
        })
        if tag == "delete":
            missing_words += i2 - i1
            if i2 == total_exp:
                tail_missing += i2 - i1
        elif tag == "insert":
            inserted_words += j2 - j1
        elif tag == "replace":
            missing_words += max(0, (i2 - i1) - (j2 - j1))
            inserted_words += max(0, (j2 - j1) - (i2 - i1))
            if i2 == total_exp and j2 - j1 < (i2 - i1):
                tail_missing += (i2 - i1) - (j2 - j1)

        # Check critical negation mismatches
        diff_crit = (set(exp_slice) ^ set(hrd_slice)) & CRITICAL_WORDS
        if diff_crit:
            critical_flips.append({
                "words": sorted(diff_crit),
                "expected": " ".join(exp_slice),
                "heard": " ".join(hrd_slice),
            })

    ratio = matcher.ratio() if (expected or heard) else 1.0
    repetitions = detect_repetitions(expected, heard)

    return {
        "ratio": round(ratio, 4),
        "expectedWords": total_exp,
        "heardWords": len(heard),
        "missingWords": missing_words,
        "insertedWords": inserted_words,
        "tailMissing": tail_missing,
        "criticalFlips": critical_flips,
        "repetitions": repetitions,
        "edits": edits[:25],  # cap verbose diff list
        "totalEdits": len(edits),
    }


def get_ffmpeg() -> str:
    exe = shutil.which("ffmpeg")
    if exe:
        return exe
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception as exc:
        raise RuntimeError("ffmpeg not found on PATH and imageio_ffmpeg is not installed") from exc


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def decode_mp3(ffmpeg: str, mp3_path: Path, sample_rate: int = SAMPLE_RATE) -> np.ndarray:
    proc = subprocess.run(
        [
            ffmpeg, "-hide_banner", "-loglevel", "error",
            "-i", str(mp3_path),
            "-ac", "1", "-ar", str(sample_rate),
            "-f", "f32le", "pipe:1",
        ],
        capture_output=True,
        check=True,
    )
    return np.frombuffer(proc.stdout, dtype=np.float32).copy()


def detect_silences(samples: np.ndarray, threshold_db: float = -38.0, min_gap: float = 2.0) -> list[dict]:
    hop = int(SAMPLE_RATE * FRAME_MS / 1000)
    n_frames = len(samples) // hop
    if n_frames == 0:
        return []
    frames = samples[: n_frames * hop].reshape(n_frames, hop)
    rms = np.sqrt(np.mean(frames * frames, axis=1) + 1e-12)
    silent = (20.0 * np.log10(rms)) < threshold_db

    # Bridge isolated 1-frame (20ms) clicks inside long silence runs
    if n_frames >= 3:
        isolated = (~silent[1:-1]) & silent[:-2] & silent[2:]
        silent[1:-1] |= isolated

    gaps: list[dict] = []
    in_run = False
    start_idx = 0
    frame_sec = FRAME_MS / 1000.0
    for i, is_sil in enumerate(silent):
        if is_sil and not in_run:
            in_run = True
            start_idx = i
        elif not is_sil and in_run:
            in_run = False
            dur = (i - start_idx) * frame_sec
            if dur >= min_gap:
                gaps.append({"start": round(start_idx * frame_sec, 2), "end": round(i * frame_sec, 2), "duration": round(dur, 2)})
    if in_run:
        dur = (n_frames - start_idx) * frame_sec
        if dur >= min_gap:
            gaps.append({"start": round(start_idx * frame_sec, 2), "end": round(len(samples) / SAMPLE_RATE, 2), "duration": round(dur, 2)})
    return gaps


def tier1_verify_sermon(
    slug: str,
    audio_dir: Path,
    library_dir: Path,
    ffmpeg: str,
    *,
    threshold_db: float = -38.0,
    min_gap: float = 2.0,
    min_wpm: float = 95.0,
    max_wpm: float = 225.0,
    check_hashes: bool = True,
) -> dict:
    """Run zero-ML integrity, gap, silence, truncation, clipping, and per-paragraph WPM checks."""
    mp3_path = audio_dir / f"{slug}.mp3"
    json_path = audio_dir / f"{slug}.json"
    sermon_path = library_dir / "sermons" / f"{slug}.json"

    issues: list[dict] = []
    flagged_anchors: dict[str, list[str]] = {}

    def flag_anchor(anchor: str, reason: str):
        flagged_anchors.setdefault(anchor, [])
        if reason not in flagged_anchors[anchor]:
            flagged_anchors[anchor].append(reason)

    if not mp3_path.is_file():
        return {"slug": slug, "status": "fail", "issues": [{"type": "missing_mp3"}], "flaggedParagraphs": []}
    if not json_path.is_file():
        return {"slug": slug, "status": "fail", "issues": [{"type": "missing_json"}], "flaggedParagraphs": []}
    if not sermon_path.is_file():
        return {"slug": slug, "status": "fail", "issues": [{"type": "missing_source_text"}], "flaggedParagraphs": []}

    try:
        meta = json.loads(json_path.read_text(encoding="utf-8"))
    except Exception as exc:
        return {"slug": slug, "status": "fail", "issues": [{"type": "invalid_json", "detail": str(exc)}], "flaggedParagraphs": []}

    try:
        sermon = json.loads(sermon_path.read_text(encoding="utf-8"))
    except Exception as exc:
        return {"slug": slug, "status": "fail", "issues": [{"type": "invalid_source_json", "detail": str(exc)}], "flaggedParagraphs": []}

    audio_sha = None
    source_sha = None
    if check_hashes:
        audio_sha = sha256_file(mp3_path)
        source_sha = sha256_file(sermon_path)
        if meta.get("audioHash") and meta["audioHash"].lower() != audio_sha:
            issues.append({"type": "audio_hash_mismatch", "expected": meta["audioHash"], "actual": audio_sha})
        if meta.get("sourceHash") and meta["sourceHash"].lower() != source_sha:
            issues.append({"type": "source_hash_mismatch", "expected": meta["sourceHash"], "actual": source_sha})

    try:
        samples = decode_mp3(ffmpeg, mp3_path, SAMPLE_RATE)
    except Exception as exc:
        return {
            "slug": slug,
            "status": "fail",
            "audioHash": audio_sha,
            "sourceHash": source_sha,
            "issues": issues + [{"type": "corrupt_mp3", "detail": str(exc)}],
            "flaggedParagraphs": [],
        }

    actual_sec = len(samples) / SAMPLE_RATE
    manifest_sec = float(meta.get("seconds") or 0.0)
    if manifest_sec <= 0 or abs(actual_sec - manifest_sec) > 2.0:
        issues.append({
            "type": "duration_mismatch",
            "manifestSeconds": round(manifest_sec, 2),
            "actualSeconds": round(actual_sec, 2),
        })

    if not len(samples) or float(np.max(np.abs(samples))) < 0.02:
        issues.append({"type": "nearly_silent_audio"})
    elif float(np.count_nonzero(np.abs(samples) > 0.999)) / len(samples) > 0.002:
        issues.append({"type": "clipping"})

    # Gap detection
    gaps = detect_silences(samples, threshold_db=threshold_db, min_gap=min_gap)
    if gaps:
        issues.append({
            "type": "silence_gaps",
            "count": len(gaps),
            "maxGap": max(g["duration"] for g in gaps),
            "totalGapSeconds": round(sum(g["duration"] for g in gaps), 2),
            "gaps": gaps,
        })

    # Paragraph alignment & per-paragraph WPM checks
    blocks = expected_blocks(sermon)
    block_by_id = {b["id"]: b for b in blocks}
    paras = meta.get("paragraphs") or []
    para_anchors = [p.get("anchor") for p in paras]
    missing_anchors = [b["id"] for b in blocks if b["id"] not in set(para_anchors)]
    if missing_anchors:
        issues.append({"type": "missing_paragraph_anchors", "anchors": missing_anchors[:20], "count": len(missing_anchors)})

    prev_t = -1.0
    non_monotonic = 0
    for p in paras:
        t = float(p.get("seconds", -1.0))
        if t < prev_t or t < 0 or t > actual_sec + 1.0:
            non_monotonic += 1
        prev_t = t
    if non_monotonic:
        issues.append({"type": "bad_paragraph_timestamps", "count": non_monotonic})

    para_reports = []
    for i, p in enumerate(paras):
        anchor = p.get("anchor")
        if not anchor or anchor not in block_by_id:
            continue
        p_start = max(0.0, float(p.get("seconds", 0.0)))
        p_end = min(actual_sec, float(paras[i + 1]["seconds"]) if i + 1 < len(paras) else actual_sec)
        p_dur = max(0.0, p_end - p_start)
        block = block_by_id[anchor]
        words = len(block["spoken"].split())

        # Compute silence inside this paragraph
        sil_covered = 0.0
        for g in gaps:
            ov = min(p_end, g["end"]) - max(p_start, g["start"])
            if ov > 0:
                sil_covered += ov
        active_sec = max(0.0, p_dur - sil_covered)
        eff_wpm = (words / active_sec) * 60.0 if active_sec > 0.05 and words > 0 else 0.0

        reasons = []
        if p_dur >= 2.5 and sil_covered / max(p_dur, 1e-6) >= 0.85 and active_sec < 0.5:
            reasons.append("silent_paragraph")
            flag_anchor(anchor, "silent_paragraph")
        elif sil_covered >= 4.0 and (
            (p_dur > 0 and sil_covered / p_dur >= 0.65 and active_sec < 1.8)
            or (words >= 4 and eff_wpm > 360.0)
        ):
            reasons.append("truncated_with_silence")
            flag_anchor(anchor, "truncated_with_silence")
        elif words >= 12 and active_sec < 1.0:
            reasons.append("cut_off_or_missing")
            flag_anchor(anchor, "cut_off_or_missing")
        elif words >= 15 and eff_wpm > max_wpm:
            reasons.append("wpm_too_fast")
            flag_anchor(anchor, "wpm_too_fast")
        elif words >= 15 and eff_wpm < min_wpm:
            reasons.append("wpm_too_slow")
            flag_anchor(anchor, "wpm_too_slow")

        if reasons:
            para_reports.append({
                "anchor": anchor,
                "start": round(p_start, 2),
                "end": round(p_end, 2),
                "duration": round(p_dur, 2),
                "activeSeconds": round(active_sec, 2),
                "silentSeconds": round(sil_covered, 2),
                "words": words,
                "wpm": round(eff_wpm, 1),
                "reasons": reasons,
            })

    if para_reports:
        issues.append({"type": "flagged_paragraphs_dsp", "count": len(para_reports)})

    # Determine status
    hard_fail_types = {
        "missing_mp3", "missing_json", "missing_source_text", "invalid_json",
        "invalid_source_json", "corrupt_mp3", "duration_mismatch", "nearly_silent_audio",
        "audio_hash_mismatch", "source_hash_mismatch", "missing_paragraph_anchors",
    }
    if any(it["type"] in hard_fail_types for it in issues):
        status = "fail"
    elif issues:
        status = "warn"
    else:
        status = "pass"

    return {
        "slug": slug,
        "status": status,
        "tier": "fast",
        "audioHash": audio_sha,
        "sourceHash": source_sha,
        "seconds": round(actual_sec, 2),
        "gapCount": len(gaps),
        "maxGap": round(max((g["duration"] for g in gaps), default=0.0), 2),
        "issues": issues,
        "flaggedParagraphs": para_reports,
        "flaggedAnchors": sorted(flagged_anchors.keys()),
    }


def whisper_verify_sermon(
    slug: str,
    audio_dir: Path,
    library_dir: Path,
    ffmpeg: str,
    whisper_model,
    *,
    tier1_result: dict | None = None,
    only_anchors: set[str] | None = None,
    beam_size: int = 3,
    min_ratio: float = 0.88,
    min_missing_run: int = 4,
    min_tail_missing: int = 3,
) -> dict:
    """Run paragraph-by-paragraph Whisper ASR comparison on a finished MP3/JSON pair."""
    mp3_path = audio_dir / f"{slug}.mp3"
    json_path = audio_dir / f"{slug}.json"
    sermon_path = library_dir / "sermons" / f"{slug}.json"
    meta = json.loads(json_path.read_text(encoding="utf-8"))
    sermon = json.loads(sermon_path.read_text(encoding="utf-8"))
    blocks = expected_blocks(sermon)
    block_by_id = {b["id"]: b for b in blocks}
    paras = meta.get("paragraphs") or []

    samples_16k = decode_mp3(ffmpeg, mp3_path, WHISPER_RATE)
    total_sec = len(samples_16k) / WHISPER_RATE

    findings: list[dict] = []
    checked = 0

    for i, p in enumerate(paras):
        anchor = p.get("anchor")
        if not anchor or anchor not in block_by_id:
            continue
        if only_anchors is not None and anchor not in only_anchors:
            continue
        p_start = max(0.0, float(p.get("seconds", 0.0)))
        p_end = min(total_sec, float(paras[i + 1]["seconds"]) if i + 1 < len(paras) else total_sec)
        # Small safety margin to avoid slicing off first/last consonant
        s_idx = max(0, int((p_start - 0.12) * WHISPER_RATE))
        e_idx = min(len(samples_16k), int((p_end + 0.12) * WHISPER_RATE))
        clip = samples_16k[s_idx:e_idx]
        if len(clip) < int(0.15 * WHISPER_RATE):
            findings.append({
                "anchor": anchor,
                "start": round(p_start, 2),
                "end": round(p_end, 2),
                "categories": ["missing_or_truncated"],
                "severity": "fail",
                "expected": block_by_id[anchor]["spoken"],
                "heard": "",
                "reason": "audio slice < 0.15s",
            })
            checked += 1
            continue

        segments, _ = whisper_model.transcribe(
            clip,
            language="en",
            beam_size=beam_size,
            condition_on_previous_text=False,
            vad_filter=True,
        )
        heard_text = " ".join(seg.text.strip() for seg in segments if seg.text.strip()).strip()
        expected_text = block_by_id[anchor]["spoken"]
        exp_words = normalize_words(expected_text)
        hrd_words = normalize_words(heard_text)
        diff = diff_expected_heard(exp_words, hrd_words)
        checked += 1

        categories: list[str] = []
        if diff["repetitions"]:
            categories.append("repetition")
        if diff["tailMissing"] >= min_tail_missing:
            categories.append("cut_off_tail")
        # Any single contiguous deletion >= min_missing_run words
        long_deletions = [
            e for e in diff["edits"]
            if e["kind"] == "delete" and len(e["expected"].split()) >= min_missing_run
        ]
        if long_deletions:
            categories.append("missing_phrase")
        if diff["criticalFlips"]:
            categories.append("critical_word_mismatch")
        if exp_words and len(hrd_words) == 0:
            categories.append("empty_transcript")
        elif exp_words and (
            (len(exp_words) >= 12 and diff["ratio"] < min_ratio)
            or (8 <= len(exp_words) < 12 and diff["ratio"] < min(min_ratio, 0.82))
        ):
            categories.append("low_similarity")

        if categories:
            severe = any(c in {
                "repetition", "cut_off_tail", "missing_phrase", "empty_transcript", "critical_word_mismatch",
            } for c in categories)
            findings.append({
                "anchor": anchor,
                "start": round(p_start, 2),
                "end": round(p_end, 2),
                "categories": categories,
                "severity": "fail" if severe else "warn",
                "ratio": diff["ratio"],
                "expectedWords": diff["expectedWords"],
                "heardWords": diff["heardWords"],
                "missingWords": diff["missingWords"],
                "tailMissing": diff["tailMissing"],
                "repetitions": diff["repetitions"],
                "criticalFlips": diff["criticalFlips"],
                "expected": expected_text,
                "heard": heard_text,
                "edits": diff["edits"],
            })

    base = dict(tier1_result) if tier1_result else {
        "slug": slug,
        "status": "pass",
        "issues": [],
        "flaggedParagraphs": [],
        "flaggedAnchors": [],
    }
    base["tier"] = "whisper"
    base["whisperCheckedParagraphs"] = checked
    base["whisperFindings"] = findings
    whisper_anchors = {f["anchor"] for f in findings}
    base["patchAnchors"] = sorted(set(base.get("flaggedAnchors") or []) | whisper_anchors)
    if any(f["severity"] == "fail" for f in findings):
        base["status"] = "fail"
    elif findings and base["status"] == "pass":
        base["status"] = "warn"
    return base


def build_patch_queue(results: list[dict]) -> dict:
    """Build a JSON payload directly compatible with /api/admin/patch-paragraphs."""
    items = []
    for r in results:
        anchors = r.get("patchAnchors") or r.get("flaggedAnchors") or []
        if anchors:
            items.append({"slug": r["slug"], "anchors": sorted(set(anchors))})
    return {"items": items, "totalSermons": len(items), "totalParagraphs": sum(len(i["anchors"]) for i in items)}


def select_slugs(args, audio_dir: Path) -> list[str]:
    if args.slug:
        return [s.removesuffix(".mp3").removesuffix(".json") for s in args.slug]
    if args.from_report:
        prev = json.loads(args.from_report.read_text(encoding="utf-8"))
        entries = prev["results"] if isinstance(prev, dict) and "results" in prev else prev
        if args.only_flagged_paragraphs:
            return sorted({e["slug"] for e in entries if e.get("flaggedAnchors")})
        return sorted({
            e["slug"] for e in entries
            if e.get("status") in {"warn", "fail"} or e.get("flaggedAnchors")
        })
    slugs = sorted(
        p.stem for p in audio_dir.glob("*.mp3")
        if not p.name.endswith(".preview.mp3") and not p.name.endswith(".tmp.mp3")
    )
    if args.shard:
        part, total = args.shard
        slugs = slugs[part - 1 :: total]
    if args.limit:
        slugs = slugs[: args.limit]
    return slugs


def load_resume_state(state_path: Path | None) -> dict[str, dict]:
    if not state_path or not state_path.is_file():
        return {}
    cache: dict[str, dict] = {}
    for line in state_path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            rec = json.loads(line)
            if rec.get("slug"):
                cache[rec["slug"]] = rec
        except Exception:
            continue
    return cache


def parse_args():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--audio-dir", type=Path, default=Path("public/audio"))
    parser.add_argument("--library-dir", type=Path, default=Path("public/library"))
    parser.add_argument("--tier", choices=("fast", "whisper"), default="fast",
                        help="Verification tier: 'fast' (DSP + integrity + WPM) or 'whisper' (adds ASR check)")
    parser.add_argument("--slug", nargs="+", help="Check specific sermon slug(s)")
    parser.add_argument("--from-report", type=Path, help="Select warn/fail sermons from a previous fast report")
    parser.add_argument("--only-flagged-paragraphs", action="store_true",
                        help="With --from-report and --tier whisper, transcribe only flagged paragraphs")
    parser.add_argument("--shard", help="Split catalog across workers as PART/TOTAL, e.g. 1/4")
    parser.add_argument("--limit", type=int, help="Maximum number of sermons to process")
    parser.add_argument("--workers", type=int, default=max(1, min(8, os.cpu_count() or 4)),
                        help="Parallel threads for Tier 1 fast scan")
    parser.add_argument("--model", default="small.en", help="faster-whisper model (e.g. small.en, distil-large-v3, large-v3-turbo)")
    parser.add_argument("--device", default="cpu", choices=("cpu", "cuda"), help="Whisper device")
    parser.add_argument("--compute-type", help="Override faster-whisper compute_type (default: int8 on cpu, float16 on cuda)")
    parser.add_argument("--beam-size", type=int, default=3)
    parser.add_argument("--threshold-db", type=float, default=-38.0)
    parser.add_argument("--min-gap", type=float, default=2.0)
    parser.add_argument("--min-wpm", type=float, default=95.0, help="Flag paragraphs slower than this active WPM (catches repeats/stalls)")
    parser.add_argument("--max-wpm", type=float, default=225.0, help="Flag paragraphs faster than this active WPM (catches truncations)")
    parser.add_argument("--skip-hashes", action="store_true", help="Skip SHA-256 hash verification for extra speed")
    parser.add_argument("--resume", action="store_true", help="Skip sermons already recorded in --state with matching hashes")
    parser.add_argument("--state", type=Path, help="JSONL checkpoint file for --resume")
    parser.add_argument("--report", type=Path, help="Write JSON verification report")
    parser.add_argument("--patch-queue", type=Path, help="Write patch-queue JSON compatible with /api/admin/patch-paragraphs")
    args = parser.parse_args()
    if args.shard:
        m = re.fullmatch(r"([1-9][0-9]*)/([1-9][0-9]*)", args.shard)
        if not m or int(m[1]) > int(m[2]):
            parser.error("--shard must be PART/TOTAL like 1/4")
        args.shard = (int(m[1]), int(m[2]))
    return args


def main():
    args = parse_args()
    ffmpeg = get_ffmpeg()
    slugs = select_slugs(args, args.audio_dir)
    if not slugs:
        print("No sermons selected.", file=sys.stderr)
        sys.exit(1)

    prev_flagged_map: dict[str, set[str]] = {}
    if args.from_report and args.only_flagged_paragraphs:
        prev = json.loads(args.from_report.read_text(encoding="utf-8"))
        entries = prev["results"] if isinstance(prev, dict) and "results" in prev else prev
        for e in entries:
            if e.get("flaggedAnchors"):
                prev_flagged_map[e["slug"]] = set(e["flaggedAnchors"])

    resume_cache = load_resume_state(args.state) if args.resume else {}
    state_fh = None
    if args.state:
        args.state.parent.mkdir(parents=True, exist_ok=True)
        state_fh = args.state.open("a", encoding="utf-8")

    t0 = time.time()
    print(f"[VERIFY tier={args.tier}] Processing {len(slugs)} sermon(s) from {args.audio_dir}", flush=True)

    results: list[dict] = []
    skipped = 0

    try:
        if args.tier == "fast":
            with ThreadPoolExecutor(max_workers=args.workers) as pool:
                futs = {}
                for slug in slugs:
                    if args.resume and slug in resume_cache:
                        rec = resume_cache[slug]
                        if rec.get("tier") in {"fast", "whisper"}:
                            results.append(rec)
                            skipped += 1
                            continue
                    futs[pool.submit(
                        tier1_verify_sermon,
                        slug, args.audio_dir, args.library_dir, ffmpeg,
                        threshold_db=args.threshold_db,
                        min_gap=args.min_gap,
                        min_wpm=args.min_wpm,
                        max_wpm=args.max_wpm,
                        check_hashes=not args.skip_hashes,
                    )] = slug
                done = 0
                for fut in as_completed(futs):
                    done += 1
                    res = fut.result()
                    results.append(res)
                    if state_fh:
                        state_fh.write(json.dumps(res) + "\n")
                        state_fh.flush()
                    if len(slugs) > 25 and done % 100 == 0:
                        print(f"  ... {done}/{len(futs)} ({time.time() - t0:.1f}s)", flush=True)
        else:
            from faster_whisper import WhisperModel
            compute = args.compute_type or ("int8" if args.device == "cpu" else "float16")
            print(f"Loading faster-whisper model={args.model} device={args.device} compute={compute}", flush=True)
            whisper_model = WhisperModel(args.model, device=args.device, compute_type=compute)

            for idx, slug in enumerate(slugs, 1):
                if args.resume and slug in resume_cache:
                    rec = resume_cache[slug]
                    if rec.get("tier") == "whisper":
                        mp3 = args.audio_dir / f"{slug}.mp3"
                        if mp3.is_file() and rec.get("audioHash") == sha256_file(mp3):
                            results.append(rec)
                            skipped += 1
                            continue
                t1 = tier1_verify_sermon(
                    slug, args.audio_dir, args.library_dir, ffmpeg,
                    threshold_db=args.threshold_db,
                    min_gap=args.min_gap,
                    min_wpm=args.min_wpm,
                    max_wpm=args.max_wpm,
                    check_hashes=not args.skip_hashes,
                )
                if not (args.audio_dir / f"{slug}.mp3").is_file() or any(
                    it["type"] == "corrupt_mp3" for it in t1["issues"]
                ):
                    res = t1
                else:
                    only_anchors = prev_flagged_map.get(slug, set()) if args.only_flagged_paragraphs else None
                    if only_anchors is not None and not only_anchors:
                        res = t1
                    else:
                        res = whisper_verify_sermon(
                            slug, args.audio_dir, args.library_dir, ffmpeg, whisper_model,
                            tier1_result=t1,
                            only_anchors=only_anchors,
                            beam_size=args.beam_size,
                        )
                results.append(res)
                if state_fh:
                    state_fh.write(json.dumps(res) + "\n")
                    state_fh.flush()
                wf = len(res.get("whisperFindings") or [])
                print(
                    f"  [{idx}/{len(slugs)}] {slug}: {res['status'].upper()} "
                    f"(gaps={res.get('gapCount', 0)}, dsp_flags={len(res.get('flaggedParagraphs') or [])}, whisper_flags={wf})",
                    flush=True,
                )
    finally:
        if state_fh:
            state_fh.close()

    results.sort(key=lambda r: ({"fail": 0, "warn": 1, "pass": 2}.get(r["status"], 3), r["slug"]))
    counts = Counter(r["status"] for r in results)
    elapsed = time.time() - t0
    patch_queue = build_patch_queue(results)

    print(f"\nDone in {elapsed:.1f}s ({len(results)} sermons, {skipped} resumed):")
    print(f"  PASS: {counts['pass']} | WARN: {counts['warn']} | FAIL: {counts['fail']}")
    print(f"  Sermons with patchable flagged paragraphs: {patch_queue['totalSermons']} ({patch_queue['totalParagraphs']} paragraphs)")

    if args.tier == "whisper":
        rep_hits = sum(
            1 for r in results for f in (r.get("whisperFindings") or []) if "repetition" in f["categories"]
        )
        tail_hits = sum(
            1 for r in results for f in (r.get("whisperFindings") or []) if "cut_off_tail" in f["categories"]
        )
        miss_hits = sum(
            1 for r in results for f in (r.get("whisperFindings") or []) if "missing_phrase" in f["categories"]
        )
        print(f"  Whisper findings -> repetitions: {rep_hits} | cut-off tails: {tail_hits} | missing phrases: {miss_hits}")

    if args.report:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "tier": args.tier,
            "summary": dict(counts),
            "total": len(results),
            "results": results,
        }
        args.report.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
        print(f"Report written to {args.report}")

    if args.patch_queue:
        args.patch_queue.parent.mkdir(parents=True, exist_ok=True)
        args.patch_queue.write_text(json.dumps(patch_queue, indent=2), encoding="utf-8")
        print(f"Patch queue written to {args.patch_queue}")


if __name__ == "__main__":
    main()
