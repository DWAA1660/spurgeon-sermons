"""Record the spoken section numbers ("One." ... "Ten.") once in the narrator voice.

The paragraph patcher splices these into existing narration in place of a garbled Roman
numeral ("II." read as "Aye aye"), instead of re-recording the whole heading paragraph.
Several takes are recorded per number; a take is kept only if Whisper hears exactly that
number and it has a natural length. Up to --variants clean takes are saved per number as
24 kHz mono WAVs plus a manifest, for example public/assets/numerals/two-1.wav.

    python scripts/render_numerals.py --reference work/narrator-reference.wav --out public/assets/numerals
"""

import argparse
import hashlib
import json
import sys
from pathlib import Path

import numpy as np
import soundfile as sf
import torch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import narrate  # noqa: E402

WORDS = ["One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten"]
HEARD_AS = {
    "one": {"one", "1", "won"}, "two": {"two", "2", "to", "too"}, "three": {"three", "3"},
    "four": {"four", "4", "for"}, "five": {"five", "5"}, "six": {"six", "6"},
    "seven": {"seven", "7"}, "eight": {"eight", "8", "ate"}, "nine": {"nine", "9"}, "ten": {"ten", "10"},
}
RATE = 24000


def trim(samples: np.ndarray, threshold_db: float = -40.0, pad: float = 0.02) -> np.ndarray:
    hop = int(RATE * 0.01)
    n = len(samples) // hop
    if n == 0:
        return samples
    rms = np.sqrt(np.mean(samples[: n * hop].reshape(n, hop) ** 2, axis=1) + 1e-12)
    active = np.where(20 * np.log10(rms) >= threshold_db)[0]
    if not len(active):
        return samples[:0]
    start = max(0, active[0] * hop - int(pad * RATE))
    end = min(len(samples), (active[-1] + 1) * hop + int(pad * RATE))
    return samples[start:end]


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--reference", type=Path, required=True)
    parser.add_argument("--out", type=Path, default=Path("public/assets/numerals"))
    parser.add_argument("--takes", type=int, default=8)
    parser.add_argument("--variants", type=int, default=3)
    parser.add_argument("--device", default="cuda:0" if torch.cuda.is_available() else "cpu")
    args = parser.parse_args()

    from faster_whisper import WhisperModel
    asr = WhisperModel("small.en", device="cpu", compute_type="int8")
    model = narrate.model(narrate.BASE, args.device, backend="standard")
    prompt = model.create_voice_clone_prompt(ref_audio=str(args.reference), ref_text=narrate.REFERENCE)
    args.out.mkdir(parents=True, exist_ok=True)

    manifest = {"rate": RATE, "words": {}}
    for word in WORDS:
        key = word.lower()
        kept = []
        for take in range(args.takes):
            if len(kept) >= args.variants:
                break
            seed = None if take == 0 else 101 + take * 17
            clip = trim(narrate.synthesize(model, prompt, f"{word}.", seed=seed))
            seconds = len(clip) / RATE
            speech = np.interp(np.arange(0, len(clip), 1.5), np.arange(len(clip)), clip).astype(np.float32)
            segments, _ = asr.transcribe(speech, language="en", beam_size=5, temperature=0, vad_filter=False,
                                         condition_on_previous_text=False)
            heard = " ".join(s.text for s in segments).strip().lower().strip(" .,!?")
            ok = heard in HEARD_AS[key] and 0.25 <= seconds <= 1.1
            print(f"{word} take {take + 1}: heard {heard!r} {seconds:.2f}s {'KEEP' if ok else 'drop'}", flush=True)
            if ok:
                name = f"{key}-{len(kept) + 1}.wav"
                sf.write(args.out / name, clip, RATE, subtype="PCM_16")
                kept.append({"file": name, "seconds": round(seconds, 3),
                             "sha256": hashlib.sha256((args.out / name).read_bytes()).hexdigest()})
        if not kept:
            raise SystemExit(f"No clean take for {word}")
        manifest["words"][key] = kept
    (args.out / "numerals.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(f"Saved {sum(len(v) for v in manifest['words'].values())} clips to {args.out}")


if __name__ == "__main__":
    main()
