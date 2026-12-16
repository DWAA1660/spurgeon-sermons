"""Report likely omissions, substitutions, and technical defects in sermon audio."""

import argparse
import difflib
import hashlib
import json
import math
import re
import unicodedata
from pathlib import Path

import numpy as np
import soundfile as sf
from faster_whisper import WhisperModel
from scipy.signal import resample_poly


SPOKEN_SPELLING = {
    "be cause": "because", "death beds": "deathbeds", "ever more": "evermore",
    "for evermore": "forevermore", "hand writing": "handwriting", "now a days": "nowadays",
    "nut shell": "nutshell", "some one": "someone", "to day": "today", "to morrow": "tomorrow",
    "to night": "tonight", "per adventure": "peradventure", "pair adventure": "peradventure",
}
CRITICAL_WORDS = {"no", "not", "never", "none", "nothing", "cannot", "without"}


def words(text):
    text = unicodedata.normalize("NFKC", text).casefold().replace("’", "'")
    text = " ".join(re.findall(r"[a-z]+(?:'[a-z]+)?|\d+", text))
    for variant, canonical in SPOKEN_SPELLING.items():
        text = re.sub(rf"\b{re.escape(variant)}\b", canonical, text)
    return text.split()


def differences(expected, recorded):
    matcher = difflib.SequenceMatcher(a=expected, b=recorded, autojunk=False)
    return [{"kind": kind, "expected": " ".join(expected[a:b]), "heard": " ".join(recorded[c:d])}
            for kind, a, b, c, d in matcher.get_opcodes() if kind != "equal"]


def priority(edits, flags):
    if flags:
        return "technical"
    for edit in edits:
        expected = edit["expected"].split()
        heard = edit["heard"].split()
        if (set(expected) ^ set(heard)) & CRITICAL_WORDS or max(len(expected), len(heard)) >= 3:
            return "priority"
    return "check"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("--model", default="small.en")
    parser.add_argument("--device", default="cpu", choices=("cpu", "cuda"))
    selection = parser.add_mutually_exclusive_group()
    selection.add_argument("--from-report", type=Path, help="Review only segments flagged by a previous pass")
    selection.add_argument("--segments", type=int, nargs="+", help="Review specific one-based segment numbers")
    parser.add_argument("--output", type=Path, help="Save a separate review report")
    args = parser.parse_args()
    folder = args.manifest.parent
    manifest = json.loads(args.manifest.read_text(encoding="utf-8"))
    script = (folder / "script.txt").read_text(encoding="utf-8").split("\n\n")
    selected = args.segments
    if args.from_report:
        previous = json.loads(args.from_report.read_text(encoding="utf-8"))
        if previous["edition"] != manifest["edition"] or previous["segments"] != len(script):
            raise ValueError("Previous report belongs to a different narration draft")
        selected = [finding["segment"] for finding in previous["review"]]
    if selected is None:
        selected = list(range(1, len(script) + 1))
    selected = sorted(set(selected))
    if any(index < 1 or index > len(script) for index in selected):
        raise ValueError(f"Segments must be between 1 and {len(script)}")
    engine = WhisperModel(args.model, device=args.device, compute_type="int8" if args.device == "cpu" else "float16")
    findings = []
    for processed, index in enumerate(selected, 1):
        expected = script[index - 1]
        path = folder / f"{index:05d}.wav"
        samples, rate = sf.read(path, dtype="float32")
        divisor = math.gcd(rate, 16000)
        resampled = resample_poly(samples, 16000 // divisor, rate // divisor)
        heard = " ".join(segment.text.strip() for segment in engine.transcribe(resampled, language="en", beam_size=5, condition_on_previous_text=False)[0])
        edits = differences(words(expected), words(heard))
        seconds = len(samples) / rate
        flags = []
        if not len(samples) or np.max(np.abs(samples)) < 0.02:
            flags.append("silent or nearly silent")
        if len(samples) and np.count_nonzero(np.abs(samples) > 0.999) / len(samples) > 0.002:
            flags.append("possible clipping")
        if len(words(expected)) > 10 and not 65 <= (len(words(expected)) / max(seconds, 0.01)) * 60 <= 230:
            flags.append("unusual reading speed")
        if edits or flags:
            findings.append({"segment": index, "seconds": round(seconds, 2), "expected": expected, "heard": heard,
                             "edits": edits, "flags": flags, "priority": priority(edits, flags)})
        print(f"Reviewed {processed}/{len(selected)} (segment {index})", flush=True)
    report = {"edition": manifest["edition"], "audioHash": manifest["audioHash"], "model": args.model, "segments": len(script),
              "checked": selected, "scriptHash": hashlib.sha256("\n\n".join(script).encode()).hexdigest(), "review": findings}
    filename = args.output or folder / "review.json"
    staged = filename.with_suffix(".tmp.json")
    staged.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    staged.replace(filename)
    print(f"{len(findings)} segments flagged for listening. Review {filename}.")


if __name__ == "__main__":
    main()
