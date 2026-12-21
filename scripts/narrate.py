"""Render reviewable Qwen narration with the collection’s synthetic voice."""

import gc
import hashlib
import json
import re
import subprocess

import imageio_ffmpeg
import numpy as np
import soundfile as sf
import torch
from qwen_tts import Qwen3TTSModel


DESIGN = "Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign"
BASE = "Qwen/Qwen3-TTS-12Hz-1.7B-Base"
REFERENCE = (
    "Consider the promise of God. It speaks with tenderness to the weary, "
    "and with strength to the fearful. Let us pause here, and take these words "
    "to heart. What greater comfort could we ask?"
)


def model(device):
    dtype = torch.bfloat16 if torch.cuda.get_device_capability(device)[0] >= 8 else torch.float16
    return Qwen3TTSModel.from_pretrained(BASE, device_map=device, dtype=dtype, attn_implementation="sdpa")


def file_hash(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def split_text(text, limit=430):
    pieces = re.split(r"(?<=[.!?;:])\s+(?=[A-Z“‘\d])", text)
    current = ""
    for piece in pieces:
        words = piece.split()
        for word in words:
            if current and len(current) + len(word) + 1 > limit:
                boundary = max(current.rfind(mark) for mark in (". ", "? ", "! ", "; ", ", "))
                if boundary > limit // 2:
                    yield current[: boundary + 1]
                    current = current[boundary + 2 :]
                else:
                    yield current
                    current = ""
            current = f"{current} {word}".strip()
    if current:
        yield current


SECTION_NUMERALS = {
    "I": "One", "II": "Two", "III": "Three", "IV": "Four", "V": "Five",
    "VI": "Six", "VII": "Seven", "VIII": "Eight", "IX": "Nine", "X": "Ten",
}
SECTION_NUMERAL = re.compile(r"^(" + "|".join(sorted(SECTION_NUMERALS, key=len, reverse=True)) + r")\.\s+")


def spoken_text(text):
    # Section headings such as "III. Now, thirdly" were read as letters ("Aye aye aye").
    text = SECTION_NUMERAL.sub(lambda match: f"{SECTION_NUMERALS[match[1]]}. ", text)
    text = re.sub(r"\bC\s*\.\s*H\s*\.", "C H", text)
    titles = {"Rev": "Reverend", "Dr": "Doctor", "Mr": "Mister", "Mrs": "Missus"}
    text = re.sub(r"\b(Rev|Dr|Mr|Mrs)\.(?=\s+[A-Z])", lambda match: titles[match[1]], text)
    return re.sub(r"\b(\d+):(\d+)\b", r"chapter \1, verse \2", text)


def narration_segments(sermon):
    header_line = re.compile(r"^(?:\(?no\.\s*\d+|a sermon(?:\s|$)|delivered by\b|at the metropolitan tabernacle\b|by (?:the )?(?:rev(?:erend)?\.?\s+)?c\s*\.\s*h\s*\.\s*spurgeon\b)", re.I)
    blocks = [block for index, block in enumerate(sermon["blocks"])
              if index >= 5 or len(block["text"]) > 240 or not header_line.search(block["text"])]
    return [(block["id"], part, block["type"], n == 0) for block in blocks
            for n, part in enumerate(split_text(spoken_text(block["text"])))]


def token_budget(text):
    return max(160, min(550, 9 * len(text.split()) + 80))


def synthesize(narrator, prompt, text, seed=None):
    options = {"do_sample": seed is not None, "max_new_tokens": token_budget(text)}
    if seed is not None:
        torch.manual_seed(seed)
        options.update(temperature=0.65, top_p=0.9, top_k=40)
    waves, rate = narrator.generate_voice_clone(text=text, language="English", voice_clone_prompt=prompt, **options)
    samples = np.asarray(waves[0], dtype=np.float32).reshape(-1)
    if not len(samples) or not np.isfinite(samples).all() or rate != 24000:
        raise ValueError(f"Invalid synthesis ({rate} Hz)")
    return samples


def synthesize_batch(narrator, prompt, lines):
    if len(lines) == 1:
        return [synthesize(narrator, prompt, lines[0])]
    budget = max(token_budget(line) for line in lines)
    waves, rate = narrator.generate_voice_clone(text=lines, language="English", voice_clone_prompt=prompt, do_sample=False, max_new_tokens=budget)
    if rate != 24000 or len(waves) != len(lines):
        raise ValueError("The model returned an invalid batch")
    clips = [np.asarray(wave, dtype=np.float32).reshape(-1) for wave in waves]
    if any(not len(clip) or not np.isfinite(clip).all() for clip in clips):
        raise ValueError("A batch contains an invalid audio segment")
    return clips


def clip_needs_retry(samples, text, budget, rate=24000, threshold_db=-38.0):
    words = len(text.split())
    hop = int(rate * 0.02)
    n = len(samples) // hop
    if n == 0:
        return words >= 1
    frames = samples[: n * hop].reshape(n, hop)
    rms = np.sqrt(np.mean(frames * frames, axis=1) + 1e-12)
    active = np.where((20.0 * np.log10(rms)) >= threshold_db)[0]
    active_sec = len(active) * 0.02
    if words >= 3 and active_sec < 0.15:
        return "silent"
    if not len(active):
        return "silent" if words >= 1 else None
    lead_sec = int(active[0]) * 0.02
    trail_sec = (n - 1 - int(active[-1])) * 0.02
    dur_sec = len(samples) / rate
    # Qwen3-TTS runs at 12.5 Hz; hitting max_new_tokens cuts speech off mid-sentence
    near_ceiling = dur_sec >= (budget / 12.5) - 0.5
    if near_ceiling and (lead_sec >= 1.5 or trail_sec < 0.06):
        return f"truncated at {dur_sec:.1f}s (lead={lead_sec:.1f}s)"
    if lead_sec >= 4.0:
        return f"stalled {lead_sec:.1f}s at start"
    return None


def trim_segment_silence(
    samples, rate=24000, threshold_db=-38.0,
    max_lead=0.12, max_trail=0.18, max_internal=1.6, target_internal=0.55,
):
    hop = int(rate * 0.02)
    n = len(samples) // hop
    if n < 5:
        return samples
    frames = samples[: n * hop].reshape(n, hop)
    rms = np.sqrt(np.mean(frames * frames, axis=1) + 1e-12)
    silent = (20.0 * np.log10(rms)) < threshold_db
    active = np.where(~silent)[0]
    if not len(active):
        return samples[: min(len(samples), int(rate * max_trail))]

    lead_pad = int(round(max_lead / 0.02))
    trail_pad = int(round(max_trail / 0.02))
    start_f = max(0, int(active[0]) - lead_pad)
    end_f = min(n, int(active[-1]) + 1 + trail_pad)
    trimmed = samples[start_f * hop : min(len(samples), end_f * hop)].copy()

    # Clamp overly long internal silences down to target_internal with 20ms cosine fades
    tn = len(trimmed) // hop
    if tn < 5:
        return trimmed
    tframes = trimmed[: tn * hop].reshape(tn, hop)
    trms = np.sqrt(np.mean(tframes * tframes, axis=1) + 1e-12)
    tsilent = (20.0 * np.log10(trms)) < threshold_db
    min_run = int(round(max_internal / 0.02))
    keep_samples = int(round(target_internal * rate))
    fade_len = int(round(0.02 * rate))

    chunks = []
    cursor = 0
    in_run = False
    run_start = 0
    for i, is_s in enumerate(tsilent):
        if is_s and not in_run:
            in_run = True
            run_start = i
        elif not is_s and in_run:
            in_run = False
            if i - run_start >= min_run:
                s_idx = run_start * hop
                e_idx = i * hop
                if s_idx > cursor:
                    seg = trimmed[cursor:s_idx].copy()
                    fl = min(fade_len, len(seg))
                    if fl > 1:
                        seg[-fl:] *= 0.5 * (1.0 + np.cos(np.linspace(0.0, np.pi, fl, dtype=np.float32)))
                    chunks.append(seg)
                chunks.append(np.zeros(keep_samples, dtype=np.float32))
                cursor = e_idx
                if cursor < len(trimmed):
                    fl = min(fade_len, len(trimmed) - cursor)
                    if fl > 1:
                        trimmed[cursor : cursor + fl] *= 0.5 * (1.0 - np.cos(np.linspace(0.0, np.pi, fl, dtype=np.float32)))
    if not chunks:
        return trimmed
    if cursor < len(trimmed):
        chunks.append(trimmed[cursor:])
    return np.concatenate(chunks)


def write_segment(path, samples):
    staged = path.with_suffix(".tmp.wav")
    sf.write(staged, samples, 24000, subtype="PCM_24")
    staged.replace(path)


def write_draft(sermon, origin, folder, segments, reference_sha):
    slug = sermon["id"]
    timeline = []
    duration = 0.0
    combined = folder / "master.wav"
    with sf.SoundFile(combined, mode="w", samplerate=24000, channels=1, subtype="PCM_24") as master:
        for index, (anchor, _, kind, new_paragraph) in enumerate(segments, 1):
            samples, rate = sf.read(folder / f"{index:05d}.wav", dtype="float32")
            if rate != 24000 or samples.ndim != 1 or not len(samples):
                raise ValueError(f"Invalid draft segment {index}")
            samples = trim_segment_silence(samples, rate)
            pause = (0.55 if kind == "heading" else 0.27 if new_paragraph else 0.11) if index > 1 else 0.0
            master.write(np.zeros(round(rate * pause), dtype=np.float32))
            duration += pause
            if new_paragraph or not timeline:
                timeline.append({"anchor": anchor, "seconds": round(duration, 3)})
            master.write(samples)
            duration += len(samples) / rate
    mp3 = folder / f"{slug}.mp3"
    staged_mp3 = folder / f"{slug}.tmp.mp3"
    ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
    credit = "AI narration inspired by accounts of Spurgeon's preaching. CC0 1.0 Universal."
    subprocess.run([ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-i", str(combined),
                    "-af", "loudnorm=I=-18:TP=-1.5:LRA=8", "-ar", "24000", "-codec:a", "libmp3lame", "-b:a", "96k",
                    "-metadata", f"title={sermon['title']}", "-metadata", "artist=Charles Haddon Spurgeon",
                    "-metadata", "album=Spurgeon's Sermons", "-metadata", f"comment={credit}", str(staged_mp3)], check=True)
    staged_mp3.replace(mp3)
    record = {
        "id": slug, "edition": folder.name, "seconds": round(duration, 3), "bytes": mp3.stat().st_size,
        "sourceHash": file_hash(origin), "audioHash": file_hash(mp3), "model": BASE, "voiceDesign": DESIGN,
        "referenceHash": reference_sha, "paragraphs": timeline, "excerpt": False,
        "credit": credit, "license": "https://creativecommons.org/publicdomain/zero/1.0/",
    }
    manifest = folder / f"{slug}.json"
    (folder / "script.txt").write_text("\n\n".join(item[1] for item in segments), encoding="utf-8")
    staged_manifest = manifest.with_suffix(".tmp.json")
    staged_manifest.write_text(json.dumps(record, indent=2), encoding="utf-8")
    staged_manifest.replace(manifest)
    print(f"Review {mp3} against {folder / 'script.txt'} ({duration:.1f}s)", flush=True)
    print(f"Review manifest: {manifest}", flush=True)


def synthesize_batch_safe(narrator, prompt, lines):
    """Run batched synthesis with automatic half-split OOM fallback."""
    try:
        return synthesize_batch(narrator, prompt, lines)
    except torch.cuda.OutOfMemoryError:
        if len(lines) <= 1:
            raise
    gc.collect()
    torch.cuda.empty_cache()
    mid = len(lines) // 2
    return synthesize_batch_safe(narrator, prompt, lines[:mid]) + synthesize_batch_safe(narrator, prompt, lines[mid:])


def assemble(narrator, prompt, origin, work, reference_sha, batch_size, check_lease, progress=lambda *_: None):
    sermon = json.loads(origin.read_text(encoding="utf-8"))
    slug = sermon["id"]
    segments = narration_segments(sermon)
    if not segments:
        raise ValueError(f"No narration text for {slug}")
    manifest_text = json.dumps([BASE, reference_sha, segments], ensure_ascii=False)
    edition = hashlib.sha256(manifest_text.encode()).hexdigest()[:20]
    folder = work / slug / edition
    folder.mkdir(parents=True, exist_ok=True)
    manifest = folder / f"{slug}.json"
    mp3 = folder / f"{slug}.mp3"
    if manifest.is_file() and mp3.is_file():
        completed = json.loads(manifest.read_text(encoding="utf-8"))
        if completed["sourceHash"] == file_hash(origin) and completed["audioHash"] == file_hash(mp3):
            print(f"Already rendered: {slug} ({edition})", flush=True)
            return manifest
    pending = [(index, segment[1]) for index, segment in enumerate(segments, 1) if not (folder / f"{index:05d}.wav").is_file()]
    if batch_size > 1 and len(pending) > batch_size:
        pending.sort(key=lambda item: len(item[1]))
    done_count = len(segments) - len(pending)
    progress("rendering", done_count, len(segments))
    for offset in range(0, len(pending), batch_size):
        check_lease()
        batch = pending[offset : offset + batch_size]
        print(f"{slug}: segment {done_count + 1}–{done_count + len(batch)} of {len(segments)}", flush=True)
        clips = synthesize_batch_safe(narrator, prompt, [text for _, text in batch])
        batch_budget = max(token_budget(text) for _, text in batch) if len(batch) > 1 else token_budget(batch[0][1])
        for (index, text), clip in zip(batch, clips):
            seg_budget = token_budget(text)
            reason = clip_needs_retry(clip, text, batch_budget if len(batch) > 1 else seg_budget)
            for attempt in range(2):
                if not reason:
                    break
                print(f"{slug}: segment {index} {reason}; retrying ({attempt + 1}/2)", flush=True)
                clip = synthesize(narrator, prompt, text, seed=17 + index + attempt * 1009)
                reason = clip_needs_retry(clip, text, seg_budget)
            write_segment(folder / f"{index:05d}.wav", clip)
        done_count += len(batch)
        progress("rendering", done_count, len(segments))
    check_lease()
    progress("encoding", done_count, len(segments))
    write_draft(sermon, origin, folder, segments, reference_sha)
    return manifest
