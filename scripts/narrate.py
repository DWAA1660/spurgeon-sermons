"""Render an original Qwen narrator and assemble reviewable sermon MP3s."""

import argparse
import gc
import hashlib
import json
import os
import random
import re
import shutil
import socket
import ssl
import subprocess
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import imageio_ffmpeg
import numpy as np
import soundfile as sf
import torch
from qwen_tts import Qwen3TTSModel


ROOT = Path(__file__).resolve().parent.parent
DESIGN = "Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign"
BASE = "Qwen/Qwen3-TTS-12Hz-1.7B-Base"
REFERENCE = (
    "Consider the promise of God. It speaks with tenderness to the weary, "
    "and with strength to the fearful. Let us pause here, and take these words "
    "to heart. What greater comfort could we ask?"
)
PERFORMANCE = (
    "Original male narrator, mature, southern English accent. Warm, resonant and clear, "
    "with an unhurried, conversational pulpit delivery. Give clauses space to breathe; "
    "land rhetorical questions gently. Use natural emphasis and a musical cadence. "
    "Clean studio audiobook speech, intimate microphone, without music or ambience."
)


def arguments():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sermons", nargs="*", help="Catalog sermon slugs")
    parser.add_argument("--device", default="cuda:0" if torch.cuda.is_available() else "cpu")
    parser.add_argument("--work-dir", type=Path, default=ROOT / ".work" / "narration")
    parser.add_argument("--library-dir", type=Path, default=ROOT / "public" / "library")
    parser.add_argument("--audio-dir", type=Path, default=ROOT / "public" / "audio")
    parser.add_argument("--reference", type=Path, help="Use an existing narrator reference WAV")
    parser.add_argument("--excerpt", type=int, help="Limit a voice audition to this many text segments")
    operation = parser.add_mutually_exclusive_group()
    operation.add_argument("--approve", type=Path, help="Publish a reviewed full sermon from its generated JSON manifest")
    operation.add_argument("--publish-preview", type=Path, help="Expose a generated excerpt with a separate preview label")
    operation.add_argument("--publish-draft", type=Path, help="Make a complete draft playable with its review label")
    operation.add_argument("--repair", type=Path, help="Build a new draft that replaces selected segments")
    operation.add_argument("--volume", type=int, help="Draft the readable sermons in a numbered volume")
    operation.add_argument("--all", action="store_true", help="Draft the full sermon catalog in volume order")
    parser.add_argument("--shard", help="For --all, select a distinct share of the catalog as PART/TOTAL")
    parser.add_argument("--limit", type=int, help="Limit the number of ordered titles")
    parser.add_argument("--batch-size", type=int, help="Group missing segments for Qwen inference")
    parser.add_argument("--dry-run", action="store_true", help="Print the selected titles without running a model")
    parser.add_argument("--stream-drafts", action="store_true", help="Make each finished draft playable automatically")
    parser.add_argument("--server", help="Remote Spurgeon server URL (e.g. https://spurgeon.faithcentral.app)")
    parser.add_argument("--token", help="Worker Bearer token (or set SPURGEON_WORKER_TOKEN)")
    parser.add_argument("--env-file", type=Path, help="Read SPURGEON_WORKER_TOKEN from a local KEY=VALUE file")
    parser.add_argument("--worker-name", default=socket.gethostname(), help="Worker label reported to --server")
    parser.add_argument("--cpu-threads", type=int, help="Maximum PyTorch CPU threads when running on CPU")
    parser.add_argument("--backend", choices=("auto", "faster", "standard"), default="auto", help="Inference backend (auto uses faster-qwen3-tts on CUDA when installed)")
    parser.add_argument("--reverse", action="store_true", help="Process selected catalog titles in reverse order")
    parser.add_argument("--shuffle", action="store_true", help="Process selected catalog titles in random order")
    parser.add_argument("--clean-work", action="store_true", help="Delete local WAV checkpoints for a sermon after remote publish succeeds")
    parser.add_argument("--segments", type=int, nargs="+", help="One-based segment numbers to repair")
    parser.add_argument("--take", type=int, default=1, help="Choose an alternate deterministic repair take")
    args = parser.parse_args()
    if args.env_file and args.env_file.is_file():
        for line in args.env_file.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line.startswith("SPURGEON_WORKER_TOKEN="):
                os.environ.setdefault("SPURGEON_WORKER_TOKEN", line.split("=", 1)[1].strip())
    if args.server:
        args.server = args.server.rstrip("/")
        args.token = args.token or os.environ.get("SPURGEON_WORKER_TOKEN", "").strip()
        if not args.token and not args.dry_run:
            parser.error("--server requires --token, --env-file, or SPURGEON_WORKER_TOKEN")
    if args.cpu_threads is not None and args.cpu_threads < 1:
        parser.error("--cpu-threads must be positive")
    if args.repair and (not args.segments or args.take < 1):
        parser.error("--repair requires --segments and a positive --take")
    if args.volume is not None and not 1 <= args.volume <= 63:
        parser.error("--volume must be from 1 to 63")
    if args.limit is not None and args.limit < 1:
        parser.error("--limit must be positive")
    if args.batch_size is not None and not 1 <= args.batch_size <= 64:
        parser.error("--batch-size must be from 1 to 64")
    if (args.volume or args.all) and args.sermons:
        parser.error("Choose explicit sermon IDs or an ordered catalog selection")
    if args.excerpt and args.stream_drafts:
        parser.error("--stream-drafts requires complete recordings")
    if args.shard:
        match = re.fullmatch(r"([1-9][0-9]*)/([1-9][0-9]*)", args.shard)
        if not args.all or not match or int(match[1]) > int(match[2]):
            parser.error("--shard requires --all and a valid PART/TOTAL, such as 1/3")
        args.shard = (int(match[1]), int(match[2]))
    if args.reference is not None and not args.reference.is_file() and not args.server:
        parser.error("--reference must point to an existing WAV file")
    return args


class FasterNarrator:
    def __init__(self, inner):
        self.inner = inner
        self.is_faster = True

    def create_voice_clone_prompt(self, ref_audio, ref_text):
        return {"ref_audio": str(ref_audio), "ref_text": ref_text}

    def generate_voice_clone(self, text, language, voice_clone_prompt, **options):
        lines = [text] if isinstance(text, str) else list(text)
        waves = []
        rate = 24000
        for line in lines:
            audio_list, sr = self.inner.generate_voice_clone(
                text=line,
                language=language,
                ref_audio=voice_clone_prompt["ref_audio"],
                ref_text=voice_clone_prompt["ref_text"],
                **options,
            )
            waves.append(audio_list[0])
            rate = sr
        return waves, rate


def model(name, device, backend="auto"):
    if device.startswith("cuda"):
        dtype = torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16
    else:
        dtype = torch.float32
    if device.startswith("cuda") and backend in ("auto", "faster") and name == BASE:
        try:
            from faster_qwen3_tts import FasterQwen3TTS
            print(f"Loading {name} on {device} with faster-qwen3-tts (CUDA Graphs, {dtype})", flush=True)
            return FasterNarrator(FasterQwen3TTS.from_pretrained(name, device=device, dtype=dtype, attn_implementation="sdpa"))
        except Exception as error:
            if backend == "faster":
                raise
            print(f"faster-qwen3-tts unavailable ({error}); falling back to standard qwen-tts", flush=True)
            gc.collect()
            torch.cuda.empty_cache()
    print(f"Loading {name} on {device}", flush=True)
    return Qwen3TTSModel.from_pretrained(name, device_map=device, dtype=dtype, attn_implementation="sdpa")


def file_hash(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


class RemoteHub:
    def __init__(self, base_url, token, worker_name):
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.worker_name = worker_name
        self.instance_id = f"{worker_name}-{os.urandom(3).hex()}"
        try:
            import certifi
            self.ssl_context = ssl.create_default_context(cafile=certifi.where())
        except Exception:
            self.ssl_context = ssl.create_default_context()

    def _headers(self, extra=None):
        headers = {"User-Agent": "spurgeon-narrate-worker/1.0"}
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        if extra:
            headers.update(extra)
        return headers

    def _request(self, method, path, data=None, headers=None, timeout=120, retries=3):
        url = f"{self.base_url}{path}"
        last_error = None
        for attempt in range(1, retries + 1):
            req = urllib.request.Request(url, data=data, headers=self._headers(headers), method=method)
            try:
                with urllib.request.urlopen(req, timeout=timeout, context=self.ssl_context) as resp:
                    return resp.status, dict(resp.headers.items()), resp.read()
            except urllib.error.HTTPError as error:
                body = error.read().decode("utf-8", errors="replace")
                if error.code < 500 or attempt == retries:
                    raise RuntimeError(f"{method} {path} failed ({error.code}): {body}") from error
                last_error = error
            except Exception as error:
                if attempt == retries:
                    raise
                last_error = error
            time.sleep(min(15, 2 ** attempt))
        raise last_error

    def download_file(self, path, destination, expected_header_sha=None):
        destination.parent.mkdir(parents=True, exist_ok=True)
        _, headers, payload = self._request("GET", path, timeout=120)
        if expected_header_sha:
            expected = headers.get(expected_header_sha) or headers.get(expected_header_sha.lower())
            if expected and hashlib.sha256(payload).hexdigest() != expected.lower():
                raise ValueError(f"Checksum mismatch downloading {path}")
        staged = destination.with_suffix(destination.suffix + ".tmp")
        staged.write_bytes(payload)
        staged.replace(destination)

    def ensure_catalog(self, library_dir):
        catalog = library_dir / "catalog.json"
        if not catalog.is_file():
            print(f"Downloading catalog.json from {self.base_url}", flush=True)
            self.download_file("/library/catalog.json", catalog)
        return catalog

    def ensure_sermon(self, library_dir, slug):
        sermon_path = library_dir / "sermons" / f"{slug}.json"
        if not sermon_path.is_file():
            self.download_file(f"/library/sermons/{slug}.json", sermon_path)
        return sermon_path

    def ensure_reference(self, reference_path):
        if not reference_path.is_file():
            print(f"Downloading narrator-reference.wav from {self.base_url}", flush=True)
            self.download_file("/api/worker/reference.wav", reference_path, expected_header_sha="X-Reference-Sha256")
        return reference_path

    def completed_slugs(self):
        _, _, payload = self._request("GET", "/api/worker/completed", timeout=60)
        data = json.loads(payload.decode("utf-8"))
        done = set(data.get("completed", []))
        busy = {
            w["slug"]
            for w in data.get("workers", [])
            if w.get("slug") and (w.get("instance") or w.get("worker")) != self.instance_id
        }
        return done | busy

    def heartbeat(self, slug, done, total):
        try:
            body = json.dumps({
                "worker": self.worker_name,
                "instance": self.instance_id,
                "slug": slug,
                "done": done,
                "total": total,
            }).encode("utf-8")
            self._request("POST", "/api/worker/heartbeat", data=body, headers={"Content-Type": "application/json"}, timeout=15, retries=1)
        except Exception:
            pass

    def publish_remote(self, manifest, library, draft=True):
        record = json.loads(manifest.read_text(encoding="utf-8"))
        slug = record["id"]
        if not re.fullmatch(r"[a-z0-9-]+", slug) or record.get("excerpt"):
            raise ValueError("Remote publish requires a complete sermon")
        audio = manifest.with_name(f"{slug}.mp3")
        text = library / "sermons" / f"{slug}.json"
        audio_sha = file_hash(audio)
        if audio_sha != record["audioHash"] or file_hash(text) != record["sourceHash"]:
            raise ValueError("The recording or its source text has changed since generation")
        audio_bytes = audio.read_bytes()
        self._request(
            "PUT",
            f"/api/worker/audio/{slug}.mp3",
            data=audio_bytes,
            headers={"Content-Type": "audio/mpeg", "X-Audio-Sha256": audio_sha},
            timeout=300,
            retries=3,
        )
        record["draft"] = draft
        self._request(
            "PUT",
            f"/api/worker/audio/{slug}.json",
            data=json.dumps(record, indent=2).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            timeout=60,
            retries=3,
        )
        print(f"Published to {self.base_url}: {slug}{' (draft)' if draft else ''}", flush=True)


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


def make_reference(path, device):
    if path.exists():
        return
    narrator = model(DESIGN, device)
    waves, rate = narrator.generate_voice_design(text=REFERENCE, language="English", instruct=PERFORMANCE, do_sample=False)
    temporary = path.with_suffix(".tmp.wav")
    sf.write(temporary, waves[0], rate, subtype="PCM_24")
    temporary.replace(path)
    print(f"Narrator reference saved to {path}", flush=True)
    del narrator
    gc.collect()
    if device.startswith("cuda"):
        torch.cuda.empty_cache()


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


def write_draft(sermon, origin, folder, segments, reference_sha, excerpt, repair=None):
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
        "referenceHash": reference_sha, "paragraphs": timeline, "excerpt": bool(excerpt),
        "credit": credit, "license": "https://creativecommons.org/publicdomain/zero/1.0/",
    }
    if repair:
        record["repair"] = repair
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
        torch.cuda.empty_cache()
        mid = len(lines) // 2
        return synthesize_batch_safe(narrator, prompt, lines[:mid]) + synthesize_batch_safe(narrator, prompt, lines[mid:])


def assemble(narrator, prompt, origin, work, reference_sha, excerpt, batch_size, hub=None, defer_draft=False):
    sermon = json.loads(origin.read_text(encoding="utf-8"))
    slug = sermon["id"]
    segments = narration_segments(sermon)
    if excerpt:
        segments = segments[:excerpt]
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
            return (manifest, None) if defer_draft else manifest
    pending = [(index, segment[1]) for index, segment in enumerate(segments, 1) if not (folder / f"{index:05d}.wav").is_file()]
    if batch_size > 1 and len(pending) > batch_size:
        pending.sort(key=lambda item: len(item[1]))
    done_count = len(segments) - len(pending)
    if hub and pending:
        hub.heartbeat(slug, done_count, len(segments))
    for offset in range(0, len(pending), batch_size):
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
        if hub:
            hub.heartbeat(slug, done_count, len(segments))
    if defer_draft:
        return (manifest, (sermon, origin, folder, segments, reference_sha, excerpt))
    write_draft(sermon, origin, folder, segments, reference_sha, excerpt)
    return manifest


def ordered_sermons(args, hub=None):
    if not (args.volume or args.all):
        return args.sermons
    catalog = hub.ensure_catalog(args.library_dir) if hub else (args.library_dir / "catalog.json")
    entries = json.loads(catalog.read_text(encoding="utf-8"))["items"]
    titles = [item["id"] for item in entries if (args.all or item["volume"] == args.volume)
              and item["kind"] not in {"guest contribution", "proceedings"} and not item.get("linkOnly")]
    if args.shard:
        part, total = args.shard
        titles = titles[part - 1::total]
    if args.reverse:
        titles = list(reversed(titles))
    if args.shuffle:
        random.shuffle(titles)
    if hub and args.limit:
        # Volunteers render in small batches; count only titles nobody has finished or claimed.
        taken = hub.completed_slugs()
        titles = [title for title in titles if title not in taken]
    return titles[:args.limit] if args.limit else titles


def repair_draft(args, narrator, prompt, reference_sha):
    original = json.loads(args.repair.read_text(encoding="utf-8"))
    slug = original["id"]
    if original["excerpt"] or not re.fullmatch(r"[a-z0-9-]+", slug):
        raise ValueError("Select a complete narration draft")
    origin = args.library_dir / "sermons" / f"{slug}.json"
    if original["referenceHash"] != reference_sha:
        raise ValueError("The narrator reference has changed")
    sermon = json.loads(origin.read_text(encoding="utf-8"))
    segments = narration_segments(sermon)
    original_script = (args.repair.parent / "script.txt").read_text(encoding="utf-8").split("\n\n")
    if len(segments) != len(original_script):
        raise ValueError("The corrected text changes the number of segments. Render a new complete draft.")
    changed = {index for index, (segment, prior) in enumerate(zip(segments, original_script), 1) if segment[1] != prior}
    selected = sorted(set(args.segments) | changed)
    if any(index < 1 or index > len(segments) for index in selected):
        raise ValueError(f"Repair segments must be between 1 and {len(segments)}")
    repair = {"previousEdition": original["edition"], "previousAudioHash": original["audioHash"],
              "sourceHash": file_hash(origin), "segments": selected, "take": args.take, "strategy": "short-phrases-v2"}
    identity = json.dumps(repair, sort_keys=True).encode()
    folder = args.work_dir / slug / hashlib.sha256(identity).hexdigest()[:20]
    folder.mkdir(parents=True, exist_ok=True)
    for index, (_, text, _, _) in enumerate(segments, 1):
        filename = f"{index:05d}.wav"
        target = folder / filename
        if target.is_file():
            continue
        if index not in selected:
            shutil.copy2(args.repair.parent / filename, target)
            continue
        print(f"Repairing {slug}, segment {index}, take {args.take}", flush=True)
        phrases = list(split_text(text, limit=220))
        waves = []
        for phrase_no, phrase in enumerate(phrases):
            if phrase_no:
                waves.append(np.zeros(2160, dtype=np.float32))
            seed = int(hashlib.sha256(f"{slug}:{args.take}:{index}:{phrase_no}".encode()).hexdigest()[:8], 16)
            waves.append(synthesize(narrator, prompt, phrase, seed))
        write_segment(target, np.concatenate(waves))
    write_draft(sermon, origin, folder, segments, reference_sha, False, repair)


def publish(manifest, library, target, preview=False, draft=False):
    record = json.loads(manifest.read_text(encoding="utf-8"))
    slug = record["id"]
    if not re.fullmatch(r"[a-z0-9-]+", slug) or bool(record["excerpt"]) != preview:
        raise ValueError("Choose a complete sermon for approval or an excerpt for preview")
    audio = manifest.with_name(f"{slug}.mp3")
    text = library / "sermons" / f"{slug}.json"
    if file_hash(audio) != record["audioHash"] or file_hash(text) != record["sourceHash"]:
        raise ValueError("The recording or its source text has changed since generation")
    target.mkdir(parents=True, exist_ok=True)
    base = f"{slug}.preview" if preview else slug
    audio_stage = target / f"{base}.mp3.tmp"
    shutil.copyfile(audio, audio_stage)
    audio_stage.replace(target / f"{base}.mp3")
    record["draft"] = draft
    metadata_stage = target / f"{base}.json.tmp"
    metadata_stage.write_text(json.dumps(record, indent=2), encoding="utf-8")
    metadata_stage.replace(target / f"{base}.json")
    print(f"Available in player: {slug}{' (draft)' if draft else ''}", flush=True)


def already_streaming(slug, source, reference_sha, target):
    audio = target / f"{slug}.mp3"
    metadata = audio.with_suffix(".json")
    if not audio.is_file() or not metadata.is_file():
        return False
    record = json.loads(metadata.read_text(encoding="utf-8"))
    return (not record["excerpt"] and record["referenceHash"] == reference_sha and
            record["sourceHash"] == file_hash(source) and record["audioHash"] == file_hash(audio))


def main():
    args = arguments()
    hub = RemoteHub(args.server, args.token, args.worker_name) if args.server else None
    if args.approve:
        publish(args.approve, args.library_dir, args.audio_dir)
        return
    if args.publish_preview:
        publish(args.publish_preview, args.library_dir, args.audio_dir, preview=True)
        return
    if args.publish_draft:
        if hub:
            hub.publish_remote(args.publish_draft, args.library_dir, draft=True)
        else:
            publish(args.publish_draft, args.library_dir, args.audio_dir, draft=True)
        return
    titles = ordered_sermons(args, hub=hub)
    if args.dry_run:
        print(f"{len(titles)} catalog entries selected")
        print("\n".join(titles))
        return
    args.work_dir.mkdir(parents=True, exist_ok=True)
    if args.device == "cpu":
        threads = args.cpu_threads or min(6, torch.get_num_threads())
        torch.set_num_threads(threads)
    reference_path = args.reference or args.work_dir / "narrator-reference.wav"
    if hub:
        hub.ensure_reference(reference_path)
    else:
        make_reference(reference_path, args.device)
    if not titles and not args.repair:
        return
    narrator = model(BASE, args.device, backend=args.backend)
    prompt = narrator.create_voice_clone_prompt(ref_audio=str(reference_path), ref_text=REFERENCE)
    reference_sha = file_hash(reference_path)
    if args.repair:
        repair_draft(args, narrator, prompt, reference_sha)
        return
    if getattr(narrator, "is_faster", False):
        batch_size = 1
    else:
        batch_size = args.batch_size or (4 if args.device.startswith("cuda") else 1)
    remote_done = hub.completed_slugs() if hub else set()
    failures = []
    use_async = len(titles) > 1 and args.stream_drafts
    bg_pool = ThreadPoolExecutor(max_workers=2) if use_async else None
    bg_futures = []

    def _finalize_job(slug, manifest, draft_args):
        if draft_args is not None:
            write_draft(*draft_args)
        if args.stream_drafts:
            if hub:
                hub.publish_remote(manifest, args.library_dir, draft=True)
                if args.clean_work:
                    shutil.rmtree(manifest.parent, ignore_errors=True)
            else:
                publish(manifest, args.library_dir, args.audio_dir, draft=True)

    def _drain_futures(limit=0):
        while len(bg_futures) > limit:
            f_slug, fut = bg_futures.pop(0)
            try:
                fut.result()
                remote_done.add(f_slug)
            except Exception as error:
                failures.append(f_slug)
                print(f"{f_slug} needs retry: {error}", flush=True)

    try:
        for slug in titles:
            if not re.fullmatch(r"[a-z0-9-]+", slug):
                raise ValueError(f"Invalid sermon slug: {slug}")
            try:
                if hub and args.stream_drafts:
                    remote_done = hub.completed_slugs()
                    if slug in remote_done:
                        print(f"Already on server: {slug}", flush=True)
                        continue
                path = hub.ensure_sermon(args.library_dir, slug) if hub else (args.library_dir / "sermons" / f"{slug}.json")
                if not hub and args.stream_drafts and already_streaming(slug, path, reference_sha, args.audio_dir):
                    print(f"Already available: {slug}", flush=True)
                    continue
                if shutil.disk_usage(args.work_dir).free < 12 * 1024**3:
                    _drain_futures(0)
                    if shutil.disk_usage(args.work_dir).free < 12 * 1024**3:
                        raise SystemExit("Narration queue paused with less than 12 GiB free. Existing segments are saved.")
                if use_async:
                    manifest, draft_args = assemble(
                        narrator, prompt, path, args.work_dir, reference_sha,
                        args.excerpt, batch_size, hub=hub, defer_draft=True,
                    )
                    bg_futures.append((slug, bg_pool.submit(_finalize_job, slug, manifest, draft_args)))
                    _drain_futures(2)
                else:
                    manifest = assemble(narrator, prompt, path, args.work_dir, reference_sha, args.excerpt, batch_size, hub=hub)
                    _finalize_job(slug, manifest, None)
                    remote_done.add(slug)
            except Exception as error:
                if len(titles) == 1:
                    raise
                failures.append(slug)
                print(f"{slug} needs retry: {error}", flush=True)
    finally:
        _drain_futures(0)
        if bg_pool is not None:
            bg_pool.shutdown(wait=True)
    if failures:
        raise SystemExit(f"Rendering failed for {len(failures)} titles: {', '.join(failures)}")


if __name__ == "__main__":
    main()
