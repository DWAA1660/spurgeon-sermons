"""Server-side single-paragraph audio patcher for Spurgeon's Sermons.

Re-synthesizes ONLY defective (silent or truncated) paragraphs using the exact
same Qwen3-TTS narrator and narrator-reference.wav, splices the clean audio
into the finished MP3 at the paragraph's [start, end] timestamps with 25ms
cosine fades and matching -18 LUFS loudness, and atomically updates the
companion JSON manifest (shifted paragraph timestamps, seconds, bytes, hash).

Usage:
    # Patch specific paragraph(s) directly:
    python scripts/patch_paragraphs.py --audio-dir public/audio --library-dir public/library \
        --reference .work/narration/narrator-reference.wav \
        --patch filling-with-the-spirit-and-drunkenness-with-wine:p59

    # Watch mode for the web Admin panel (writes live progress to data/patch-status.json):
    python scripts/patch_paragraphs.py --audio-dir .../public/audio --library-dir .../public/library \
        --reference .../narrator-reference.wav --watch .../data
"""

import argparse
import gc
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

import numpy as np
import torch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import narrate  # noqa: E402


SAMPLE_RATE = 24000
FADE_MS = 25


def get_ffmpeg() -> str:
    exe = shutil.which("ffmpeg")
    if exe:
        return exe
    import imageio_ffmpeg
    return imageio_ffmpeg.get_ffmpeg_exe()


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def decode_mp3(ffmpeg: str, mp3_path: Path) -> np.ndarray:
    proc = subprocess.run(
        [
            ffmpeg, "-hide_banner", "-loglevel", "error",
            "-i", str(mp3_path),
            "-ac", "1", "-ar", str(SAMPLE_RATE),
            "-f", "f32le", "pipe:1",
        ],
        capture_output=True,
        check=True,
    )
    return np.frombuffer(proc.stdout, dtype=np.float32).copy()


def normalize_clip(ffmpeg: str, samples: np.ndarray) -> np.ndarray:
    """Apply the same -18 LUFS loudnorm used in narrate.py so spliced audio matches seamlessly."""
    proc = subprocess.run(
        [
            ffmpeg, "-hide_banner", "-loglevel", "error",
            "-f", "f32le", "-ar", str(SAMPLE_RATE), "-ac", "1", "-i", "pipe:0",
            "-af", "loudnorm=I=-18:TP=-1.5:LRA=8",
            "-ar", str(SAMPLE_RATE), "-ac", "1", "-f", "f32le", "pipe:1",
        ],
        input=samples.astype(np.float32, copy=False).tobytes(),
        capture_output=True,
        check=True,
    )
    return np.frombuffer(proc.stdout, dtype=np.float32).copy()


def encode_mp3(ffmpeg: str, samples: np.ndarray, dest: Path, title: str, credit: str) -> None:
    staged = dest.with_suffix(".tmp.mp3")
    proc = subprocess.run(
        [
            ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
            "-f", "f32le", "-ar", str(SAMPLE_RATE), "-ac", "1", "-i", "pipe:0",
            "-ar", str(SAMPLE_RATE), "-codec:a", "libmp3lame", "-b:a", "96k",
            "-metadata", f"title={title}",
            "-metadata", "artist=Charles Haddon Spurgeon",
            "-metadata", "album=Spurgeon's Sermons",
            "-metadata", f"comment={credit}",
            str(staged),
        ],
        input=samples.astype(np.float32, copy=False).tobytes(),
        capture_output=True,
    )
    if proc.returncode != 0:
        staged.unlink(missing_ok=True)
        raise RuntimeError(f"ffmpeg encode failed: {proc.stderr.decode('utf-8', 'replace')}")
    try:
        st = dest.stat()
        os.chown(staged, st.st_uid, st.st_gid)
    except Exception:
        pass
    staged.replace(dest)


SPLIT_TAIL = re.compile(r"(\w+)-\s*$")
SPLIT_HEAD = re.compile(r"^([a-z]+)\b")
ALL_CAPS = re.compile(r"\b(?![IVXLCDM]+\b)[A-Z]{3,}(?:[’'][A-Z]+)?\b")
PATCH_CHUNK_CHARS = 235
GATE_SEEDS = (None, 31, 433, 971, 2179)

# Optional hooks set by run_remote_poll: a Whisper transcript gate and a per-clip callback
# (used to renew the server lease and send heartbeats while slow CPU workers render).
TRANSCRIPT_GATE = None
ON_CLIP = None


def patch_text(text: str) -> str:
    """Text actually spoken for a patched paragraph: narrator rules plus no shouted capitals."""
    spoken = narrate.spoken_text(text)
    return ALL_CAPS.sub(lambda match: match[0].lower(), spoken)


def join_split_words(sermon: dict, anchors: list[str]) -> list[str]:
    """Rejoin words the source splits across paragraphs ("contin-" / "ued").

    Re-rendering only one side leaves a stutter, so any patched paragraph that starts or
    ends inside a split word pulls in its neighbour, and the whole word is spoken once,
    at the start of the later paragraph. Block text in `sermon` is rewritten in place.
    """
    blocks = sermon.get("blocks") or []
    position = {block["id"]: i for i, block in enumerate(blocks)}
    wanted = set(anchors)
    for anchor in list(anchors):
        i = position.get(anchor)
        if i is None:
            continue
        if i > 0 and SPLIT_HEAD.match(blocks[i]["text"]) and SPLIT_TAIL.search(blocks[i - 1]["text"]):
            wanted.add(blocks[i - 1]["id"])
        if i + 1 < len(blocks) and SPLIT_TAIL.search(blocks[i]["text"]) and SPLIT_HEAD.match(blocks[i + 1]["text"]):
            wanted.add(blocks[i + 1]["id"])
    ordered = [block["id"] for block in blocks if block["id"] in wanted]
    for before, after in zip(ordered, ordered[1:]):
        b, a = blocks[position[before]], blocks[position[after]]
        if position[after] != position[before] + 1:
            continue
        tail, head = SPLIT_TAIL.search(b["text"]), SPLIT_HEAD.match(a["text"])
        if tail and head:
            b["text"] = b["text"][: tail.start()].rstrip()
            a["text"] = tail[1] + a["text"]
    return ordered + [a for a in anchors if a not in position]


class LeaseLost(RuntimeError):
    """Raised mid-job when the server says another worker now holds the sermon."""


class TranscriptGate:
    """Accept a synthesized clip only if Whisper hears the expected words, with no loops."""

    def __init__(self, model_name: str = "small.en", cpu_threads: int = 3):
        from faster_whisper import WhisperModel
        import verify_audio
        self.verify = verify_audio
        self.asr = WhisperModel(model_name, device="cpu", compute_type="int8", cpu_threads=max(1, cpu_threads))

    def check(self, samples: np.ndarray, text: str) -> tuple[bool, float]:
        positions = np.arange(0, len(samples), 1.5)  # 24 kHz -> 16 kHz
        speech = np.interp(positions, np.arange(len(samples)), samples).astype(np.float32)
        segments, _ = self.asr.transcribe(speech, language="en", beam_size=3, temperature=0,
                                          condition_on_previous_text=False, vad_filter=False)
        heard = " ".join(segment.text.strip() for segment in segments)
        expected_words = self.verify.normalize_words(text)
        heard_words = self.verify.normalize_words(heard)
        diff = self.verify.diff_expected_heard(expected_words, heard_words)
        import difflib
        tail = difflib.SequenceMatcher(a=expected_words[-4:], b=heard_words[-5:], autojunk=False).ratio()
        passed = (
            diff["ratio"] >= 0.89
            and tail >= 0.64
            and not diff["repetitions"]
            and not diff["criticalFlips"]
            and not any(
                edit["kind"] in {"delete", "replace"}
                and len(edit["expected"].split()) > len(edit["heard"].split()) + 2
                for edit in diff["edits"]
            )
        )
        return passed, diff["ratio"]


def synthesize_paragraph(narrator_model, prompt, sermon: dict, anchor: str, ffmpeg: str) -> tuple[np.ndarray, float]:
    """Synthesize one paragraph, retrying each chunk until it passes the checks."""
    block = next((block for block in sermon.get("blocks") or [] if block["id"] == anchor), None)
    if block is None:
        raise ValueError(f"Anchor {anchor} not found in sermon {sermon['id']}")
    parts = list(narrate.split_text(patch_text(block["text"]), limit=PATCH_CHUNK_CHARS))
    if len(parts) > 1 and len(parts[-1].split()) < 5:
        parts[-2] = f"{parts[-2]} {parts.pop()}"
    if not parts:
        raise ValueError(f"No speakable text in {sermon['id']}:{anchor}")

    chunks = []
    for idx, text in enumerate(parts):
        budget = narrate.token_budget(text)
        accepted = None
        for attempt, seed in enumerate(GATE_SEEDS, start=1):
            clip = narrate.synthesize(narrator_model, prompt, text, seed=None if seed is None else seed + idx)
            reason = narrate.clip_needs_retry(clip, text, budget)
            if not reason:
                clip = narrate.trim_segment_silence(clip, SAMPLE_RATE)
                if TRANSCRIPT_GATE is None:
                    accepted = clip
                else:
                    passed, score = TRANSCRIPT_GATE.check(clip, text)
                    reason = None if passed else f"transcript {score:.3f}"
                    if passed:
                        accepted = clip
            print(f"  {sermon['id']}:{anchor} clip {idx + 1}/{len(parts)} attempt {attempt}: "
                  f"{'accepted' if accepted is not None else reason + ', retry'}", flush=True)
            if ON_CLIP is not None:
                ON_CLIP()
            if accepted is not None:
                break
        if accepted is None:
            raise ValueError(f"No clean take for {sermon['id']}:{anchor} clip {idx + 1} after {len(GATE_SEEDS)} attempts")
        if chunks:
            chunks.append(np.zeros(int(round(SAMPLE_RATE * 0.11)), dtype=np.float32))
        chunks.append(accepted)

    normed = normalize_clip(ffmpeg, np.concatenate(chunks))
    pause_after = 0.55 if block.get("type") == "heading" else 0.27
    padded = np.concatenate([normed, np.zeros(int(round(SAMPLE_RATE * pause_after)), dtype=np.float32)])
    return padded, pause_after


def create_backup(backup_dir: Path, slug: str, mp3_path: Path, json_path: Path, meta: dict, reason: str = "paragraph-patch") -> Path:
    stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
    suffix = f"{int(time.time() * 1000) % 1000:03d}"
    backup_id = f"{stamp}-{suffix}-{reason}"
    dest = backup_dir / slug / backup_id
    dest.mkdir(parents=True, exist_ok=True)
    shutil.copy2(mp3_path, dest / f"{slug}.mp3")
    shutil.copy2(json_path, dest / f"{slug}.json")
    info = {
        "id": backup_id,
        "slug": slug,
        "reason": reason,
        "createdAt": int(time.time() * 1000),
        "bytes": mp3_path.stat().st_size,
        "seconds": float(meta.get("seconds") or 0.0),
        "audioHash": meta.get("audioHash") or sha256_file(mp3_path),
    }
    write_json_atomic(dest / "meta.json", info)
    return dest


def patch_sermon_paragraphs(
    slug: str,
    anchors: list[str],
    audio_dir: Path,
    library_dir: Path,
    narrator_model,
    prompt,
    ffmpeg: str,
    backup_dir: Path | None = None,
) -> dict:
    mp3_path = audio_dir / f"{slug}.mp3"
    json_path = audio_dir / f"{slug}.json"
    sermon_path = library_dir / "sermons" / f"{slug}.json"
    if not mp3_path.is_file() or not json_path.is_file() or not sermon_path.is_file():
        raise FileNotFoundError(f"Missing files for {slug}")

    meta = json.loads(json_path.read_text(encoding="utf-8"))
    sermon = json.loads(sermon_path.read_text(encoding="utf-8"))
    anchors = join_split_words(sermon, list(anchors))
    paras = meta.get("paragraphs") or []
    samples = decode_mp3(ffmpeg, mp3_path)
    fade_len = int(round(SAMPLE_RATE * FADE_MS / 1000))

    # Map anchor -> paragraph index; patch from back to front so earlier indices stay valid
    index_by_anchor = {p["anchor"]: i for i, p in enumerate(paras)}
    targets = sorted(
        [(index_by_anchor[a], a) for a in dict.fromkeys(anchors) if a in index_by_anchor],
        key=lambda x: x[0],
        reverse=True,
    )
    if not targets:
        return {"slug": slug, "patched": [], "skipped": anchors}

    patched_anchors = []
    for p_idx, anchor in targets:
        p_start = float(paras[p_idx]["seconds"])
        p_end = float(paras[p_idx + 1]["seconds"]) if p_idx + 1 < len(paras) else len(samples) / SAMPLE_RATE
        s_idx = max(0, min(len(samples), int(round(p_start * SAMPLE_RATE))))
        e_idx = max(s_idx, min(len(samples), int(round(p_end * SAMPLE_RATE))))

        replacement, _ = synthesize_paragraph(narrator_model, prompt, sermon, anchor, ffmpeg)

        before = samples[:s_idx].copy()
        after = samples[e_idx:].copy()
        if len(before) > 1:
            fl = min(fade_len, len(before))
            before[-fl:] *= 0.5 * (1.0 + np.cos(np.linspace(0.0, np.pi, fl, dtype=np.float32)))
        if len(after) > 1:
            fl = min(fade_len, len(after))
            after[:fl] *= 0.5 * (1.0 - np.cos(np.linspace(0.0, np.pi, fl, dtype=np.float32)))

        samples = np.concatenate([before, replacement, after])
        delta = (len(replacement) - (e_idx - s_idx)) / SAMPLE_RATE
        for j in range(p_idx + 1, len(paras)):
            paras[j]["seconds"] = max(0.0, round(float(paras[j]["seconds"]) + delta, 3))
        patched_anchors.append(anchor)

    credit = meta.get("credit") or "AI narration inspired by accounts of Spurgeon's preaching. CC0 1.0 Universal."
    title = sermon.get("title") or slug
    if backup_dir is not None:
        create_backup(backup_dir, slug, mp3_path, json_path, meta, reason="paragraph-patch")
    encode_mp3(ffmpeg, samples, mp3_path, title=title, credit=credit)

    new_sec = round(len(samples) / SAMPLE_RATE, 3)
    meta["seconds"] = new_sec
    meta["bytes"] = mp3_path.stat().st_size
    meta["audioHash"] = sha256_file(mp3_path)
    meta["paragraphs"] = paras
    existing = meta.get("paragraphsPatched") or []
    meta["paragraphsPatched"] = sorted(set(existing + patched_anchors))

    staged_json = json_path.with_suffix(".tmp.json")
    staged_json.write_text(json.dumps(meta, indent=2), encoding="utf-8")
    try:
        st = json_path.stat()
        os.chown(staged_json, st.st_uid, st.st_gid)
    except Exception:
        pass
    staged_json.replace(json_path)

    return {"slug": slug, "patched": list(reversed(patched_anchors)), "seconds": new_sec}


def write_json_atomic(path: Path, payload: dict) -> None:
    staged = path.with_suffix(".tmp.json")
    staged.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    try:
        st = path.parent.stat()
        os.chown(staged, st.st_uid, st.st_gid)
    except Exception:
        pass
    staged.replace(path)


def run_batch(items: list[dict], audio_dir: Path, library_dir: Path, reference: Path, device: str, cpu_threads: int, status_path: Path | None = None, backup_dir: Path | None = None):
    if cpu_threads and not device.startswith("cuda"):
        torch.set_num_threads(cpu_threads)
    ffmpeg = get_ffmpeg()

    status = {
        "running": True,
        "startedAt": int(time.time() * 1000),
        "finishedAt": None,
        "total": len(items),
        "processed": 0,
        "patched": 0,
        "errors": 0,
        "current": "Loading Qwen3-TTS model...",
        "log": [f"[{time.strftime('%H:%M:%S')}] Starting server-side patch for {len(items)} sermon(s)..."],
    }
    if status_path:
        write_json_atomic(status_path, status)

    narrator_model = None
    try:
        narrator_model = narrate.model(narrate.BASE, device, backend="standard")
        prompt = narrator_model.create_voice_clone_prompt(ref_audio=str(reference), ref_text=narrate.REFERENCE)

        for item in items:
            slug = item["slug"]
            anchors = item["anchors"]
            status["current"] = f"{slug} ({', '.join(anchors)})"
            if status_path:
                write_json_atomic(status_path, status)
            try:
                res = patch_sermon_paragraphs(slug, anchors, audio_dir, library_dir, narrator_model, prompt, ffmpeg, backup_dir=backup_dir)
                status["processed"] += 1
                status["patched"] += 1
                status["log"].append(f"[{time.strftime('%H:%M:%S')}] Patched {slug}: {', '.join(res['patched'])}")
                print(f"Patched {slug}: {', '.join(res['patched'])}", flush=True)
            except Exception as exc:
                status["processed"] += 1
                status["errors"] += 1
                status["log"].append(f"[{time.strftime('%H:%M:%S')}] ERROR {slug}: {exc}")
                print(f"ERROR {slug}: {exc}", file=sys.stderr, flush=True)
            if len(status["log"]) > 40:
                status["log"] = status["log"][-40:]
            if status_path:
                write_json_atomic(status_path, status)
    finally:
        if narrator_model is not None:
            del narrator_model
            gc.collect()
            if device.startswith("cuda"):
                torch.cuda.empty_cache()
        status["running"] = False
        status["current"] = None
        status["finishedAt"] = int(time.time() * 1000)
        status["log"].append(f"[{time.strftime('%H:%M:%S')}] Finished: {status['patched']} patched, {status['errors']} errors")
        if status_path:
            write_json_atomic(status_path, status)


def run_remote_poll(server: str, token: str, work_dir: Path, device: str, cpu_threads: int, poll_seconds: int, worker_name: str, backend: str = "auto",
                    gate: bool = True, gate_model: str = "small.en", exit_when_idle: int = 0):
    """Continuously poll a Spurgeon server for queued paragraph patches, fix on GPU/CPU, and upload.

    With exit_when_idle > 0 the worker returns once the queue has stayed empty that many
    seconds, so the volunteer script can go back to rendering new sermons.
    """
    global TRANSCRIPT_GATE, ON_CLIP
    if cpu_threads and not device.startswith("cuda"):
        torch.set_num_threads(cpu_threads)
    ffmpeg = get_ffmpeg()
    work_dir.mkdir(parents=True, exist_ok=True)
    audio_dir = work_dir / "audio"
    library_dir = work_dir / "library"
    audio_dir.mkdir(parents=True, exist_ok=True)
    (library_dir / "sermons").mkdir(parents=True, exist_ok=True)
    reference_path = work_dir / "narrator-reference.wav"

    hub = narrate.RemoteHub(server, token, worker_name)
    # Ask the server for work before loading several GiB of models.
    if exit_when_idle > 0 and not peek_patch_queue(hub):
        print(f"[{time.strftime('%H:%M:%S')}] No paragraph patches queued.", flush=True)
        return 0
    hub.ensure_reference(reference_path)
    if gate:
        print(f"Loading transcript gate (faster-whisper {gate_model}, CPU)...", flush=True)
        TRANSCRIPT_GATE = TranscriptGate(gate_model, cpu_threads=3 if device.startswith("cuda") else max(1, cpu_threads // 2))

    print(f"Loading Qwen3-TTS model on {device} (backend={backend})...", flush=True)
    narrator_model = narrate.model(narrate.BASE, device, backend=backend)
    prompt = narrator_model.create_voice_clone_prompt(ref_audio=str(reference_path), ref_text=narrate.REFERENCE)
    print(f"Remote patcher ready ({worker_name}) — polling {server} every {poll_seconds}s...", flush=True)

    patched_count = 0
    error_count = 0
    idle_announced = False
    idle_since = None
    current = {"slug": None, "renewed": 0.0, "clips": 0}

    def on_clip():
        """Keep the 15-minute lease alive and show progress while a slow worker renders."""
        current["clips"] += 1
        slug = current["slug"]
        if not slug or time.time() - current["renewed"] < 60:
            return
        current["renewed"] = time.time()
        hub.heartbeat(slug, current["clips"], current["clips"] + 1)
        try:
            hub._request("POST", "/api/worker/patch/renew", data=json.dumps({"slug": slug}).encode("utf-8"),
                         headers={"Content-Type": "application/json"}, timeout=20, retries=1)
        except Exception as exc:
            if "(409)" in str(exc):
                # Another worker owns this sermon now; stop rather than duplicate its work.
                raise LeaseLost(f"{slug} is now held by another worker") from exc
            print(f"  lease renew failed for {slug}: {exc}", file=sys.stderr, flush=True)

    ON_CLIP = on_clip

    while True:
        try:
            body = json.dumps({"worker": worker_name}).encode("utf-8")
            _, _, payload = hub._request(
                "POST",
                "/api/worker/patch/claim",
                data=body,
                headers={"Content-Type": "application/json"},
                timeout=30,
                retries=2,
            )
            resp = json.loads(payload.decode("utf-8"))
        except Exception as exc:
            if exit_when_idle > 0 and ("(401)" in str(exc) or "(403)" in str(exc)):
                print(f"[{time.strftime('%H:%M:%S')}] This token cannot take paragraph repairs on {server}; skipping.", flush=True)
                return patched_count
            print(f"[{time.strftime('%H:%M:%S')}] Poll error: {exc} — retrying in {poll_seconds}s", file=sys.stderr, flush=True)
            time.sleep(poll_seconds)
            continue

        job = resp.get("job")
        if not job:
            idle_since = idle_since or time.time()
            if exit_when_idle > 0 and time.time() - idle_since >= exit_when_idle:
                print(f"[{time.strftime('%H:%M:%S')}] Patch queue empty; patched {patched_count}, errors {error_count}.", flush=True)
                return patched_count
            if not idle_announced:
                print(
                    f"[{time.strftime('%H:%M:%S')}] Queue empty (done: {patched_count} patched, {error_count} errors). Waiting for new sermons to patch...",
                    flush=True,
                )
                idle_announced = True
            time.sleep(poll_seconds)
            continue

        idle_announced = False
        idle_since = None
        slug = job["slug"]
        current.update(slug=slug, renewed=time.time(), clips=0)
        hub.heartbeat(slug, 0, 1)
        anchors = job["anchors"]
        remaining = resp.get("remaining", 0)
        t0 = time.time()
        print(f"[{time.strftime('%H:%M:%S')}] Patching {slug} ({', '.join(anchors)}) — {remaining} in queue", flush=True)
        mp3_path = audio_dir / f"{slug}.mp3"
        json_path = audio_dir / f"{slug}.json"
        sermon_path = library_dir / "sermons" / f"{slug}.json"
        try:
            hub.download_file(f"/audio/{slug}.mp3", mp3_path)
            hub.download_file(f"/audio/{slug}.json", json_path)
            hub.ensure_sermon(library_dir, slug)

            res = patch_sermon_paragraphs(slug, anchors, audio_dir, library_dir, narrator_model, prompt, ffmpeg, backup_dir=None)
            updated_meta = json.loads(json_path.read_text(encoding="utf-8"))
            audio_sha = updated_meta["audioHash"]
            hub._request(
                "PUT",
                f"/api/worker/patch/audio/{slug}.mp3",
                data=mp3_path.read_bytes(),
                headers={"Content-Type": "audio/mpeg", "X-Audio-Sha256": audio_sha},
                timeout=300,
                retries=3,
            )
            hub._request(
                "PUT",
                f"/api/worker/patch/audio/{slug}.json",
                data=json.dumps(updated_meta, indent=2).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                timeout=60,
                retries=3,
            )
            patched_count += 1
            print(
                f"[{time.strftime('%H:%M:%S')}] Uploaded patched {slug}: {', '.join(res['patched'])} ({time.time() - t0:.1f}s, total patched={patched_count})",
                flush=True,
            )
        except Exception as exc:
            error_count += 1
            print(f"[{time.strftime('%H:%M:%S')}] ERROR {slug}: {exc}", file=sys.stderr, flush=True)
            if isinstance(exc, LeaseLost) or "(409)" in str(exc):
                continue  # another worker owns this job now; nothing to report
            try:
                fail_body = json.dumps({"slug": slug, "error": str(exc)[:300]}).encode("utf-8")
                hub._request(
                    "POST",
                    "/api/worker/patch/fail",
                    data=fail_body,
                    headers={"Content-Type": "application/json"},
                    timeout=30,
                    retries=2,
                )
            except Exception:
                pass
        finally:
            current["slug"] = None
            mp3_path.unlink(missing_ok=True)
            json_path.unlink(missing_ok=True)
            sermon_path.unlink(missing_ok=True)


def peek_patch_queue(hub) -> bool:
    """True when the server has (or may have) queued patches; avoids loading models for nothing."""
    try:
        _, _, payload = hub._request("GET", "/api/worker/patch/queue", timeout=30, retries=2)
        return int(json.loads(payload.decode("utf-8")).get("remaining", 0)) > 0
    except Exception as exc:
        # Refused (token not allowed) or an older server without this endpoint: no repairs here.
        return not any(code in str(exc) for code in ("(401)", "(403)", "(404)"))


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--audio-dir", type=Path)
    parser.add_argument("--library-dir", type=Path)
    parser.add_argument("--reference", type=Path)
    parser.add_argument("--device", default="cuda:0" if torch.cuda.is_available() else "cpu")
    parser.add_argument("--cpu-threads", type=int, default=8)
    parser.add_argument("--backend", choices=("auto", "faster", "standard"), default="auto")
    parser.add_argument("--patch", nargs="*", help="One or more slug:anchor pairs, e.g. my-sermon:p59")
    parser.add_argument("--watch", type=Path, help="Data directory to watch for patch-request.json")
    parser.add_argument("--backup-dir", type=Path, help="Optional directory to store backups before patching (defaults to <watch>/audio-backups in --watch mode)")
    parser.add_argument("--server", help="Remote Spurgeon server URL to continuously poll for queued paragraph patches")
    parser.add_argument("--token", help="Admin or admin-account Bearer token (or set SPURGEON_WORKER_TOKEN)")
    parser.add_argument("--work-dir", type=Path, default=Path("/content/patch-work"), help="Temporary working directory for --server mode")
    parser.add_argument("--poll-seconds", type=int, default=15, help="Seconds between polls when the remote patch queue is empty")
    parser.add_argument("--worker-name", default=os.environ.get("SPURGEON_WORKER_NAME") or "colab-patcher", help="Worker label reported when claiming patch jobs")
    parser.add_argument("--env-file", type=Path, help="File with SPURGEON_WORKER_TOKEN=... (as written by the volunteer join scripts)")
    parser.add_argument("--no-gate", action="store_true", help="Skip the Whisper transcript check on each synthesized clip")
    parser.add_argument("--gate-model", default="small.en", help="faster-whisper model used by the transcript gate")
    parser.add_argument("--exit-when-idle", type=int, default=0, help="In --server mode, exit after the queue stays empty this many seconds")
    args = parser.parse_args()

    if args.server:
        token = (args.token or os.environ.get("SPURGEON_WORKER_TOKEN") or "").strip()
        if not token and args.env_file and args.env_file.is_file():
            for line in args.env_file.read_text(encoding="utf-8").splitlines():
                key, _, value = line.partition("=")
                if key.strip() == "SPURGEON_WORKER_TOKEN":
                    token = value.strip()
        if not token:
            parser.error("--server requires --token or SPURGEON_WORKER_TOKEN")
        run_remote_poll(
            server=args.server.rstrip("/"),
            token=token,
            work_dir=args.work_dir,
            device=args.device,
            cpu_threads=args.cpu_threads,
            poll_seconds=max(3, args.poll_seconds),
            worker_name=args.worker_name,
            backend=args.backend,
            gate=not args.no_gate,
            gate_model=args.gate_model,
            exit_when_idle=max(0, args.exit_when_idle),
        )
        return

    if not args.audio_dir or not args.library_dir or not args.reference:
        parser.error("--audio-dir, --library-dir, and --reference are required unless using --server")

    if args.watch:
        req_path = args.watch / "patch-request.json"
        status_path = args.watch / "patch-status.json"
        backup_dir = args.backup_dir or (args.watch / "audio-backups")
        print(f"Watching {req_path} for server-side paragraph patch requests (backups -> {backup_dir})...", flush=True)
        while True:
            if req_path.is_file():
                try:
                    req = json.loads(req_path.read_text(encoding="utf-8"))
                    req_path.unlink(missing_ok=True)
                    items = req.get("items") or []
                    use_backup = backup_dir if req.get("backup", True) else None
                    if items:
                        run_batch(items, args.audio_dir, args.library_dir, args.reference, args.device, args.cpu_threads, status_path, backup_dir=use_backup)
                except Exception as exc:
                    print(f"Watch error: {exc}", file=sys.stderr, flush=True)
            time.sleep(3)
        return

    if not args.patch:
        parser.error("Provide --patch slug:anchor ..., --watch <data-dir>, or --server <url>")

    grouped: dict[str, list[str]] = {}
    for entry in args.patch:
        if ":" not in entry:
            parser.error(f"Expected slug:anchor, got {entry!r}")
        slug, anchor = entry.split(":", 1)
        grouped.setdefault(slug, []).append(anchor)
    items = [{"slug": s, "anchors": a} for s, a in grouped.items()]
    run_batch(items, args.audio_dir, args.library_dir, args.reference, args.device, args.cpu_threads, backup_dir=args.backup_dir)


if __name__ == "__main__":
    main()
