"""Scan finished Spurgeon sermon MP3s for excessive silence gaps and patch them.

Qwen3-TTS occasionally emits long leading, trailing, or mid-segment silence runs
(2-27 seconds) when greedy decoding stalls or misses EOS. This tool:

1. Scans finished MP3/JSON pairs to report long silence gaps and flag any
   paragraphs that appear to have been dropped (100% silent).
2. Patches excessive silences down to natural pulpit pauses with smooth cosine
   fades, re-encodes to 24 kHz mono 96 kbps MP3 with original ID3 tags, and
   updates the companion JSON manifest (shifted paragraph timestamps, duration,
   byte size, and SHA-256 audioHash) atomically.

Examples:
    # Scan all sermons and write a report (no files modified)
    python3 scripts/repair_gaps.py --audio-dir public/audio --report gaps-report.json

    # Patch a single sermon
    python3 scripts/repair_gaps.py --audio-dir public/audio --apply the-immutability-of-god

    # Patch all sermons with gaps >= 2.0s using 8 worker threads
    python3 scripts/repair_gaps.py --audio-dir public/audio --apply --workers 8
"""

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

import numpy as np


SAMPLE_RATE = 24000
FRAME_MS = 20
FADE_MS = 25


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
        raise RuntimeError(f"ffmpeg encode failed for {dest.name}: {proc.stderr.decode('utf-8', 'replace')}")
    staged.replace(dest)


def detect_silences(samples: np.ndarray, threshold_db: float = -38.0, min_gap: float = 2.0):
    """Return list of (start_sec, end_sec, duration_sec) where RMS < threshold_db."""
    hop = int(SAMPLE_RATE * FRAME_MS / 1000)
    n_frames = len(samples) // hop
    if n_frames == 0:
        return []
    frames = samples[: n_frames * hop].reshape(n_frames, hop)
    rms = np.sqrt(np.mean(frames * frames, axis=1) + 1e-12)
    db = 20.0 * np.log10(rms)
    silent = db < threshold_db

    # Bridge tiny 1-frame (20ms) clicks/breaths inside long silence runs
    if n_frames >= 3:
        isolated = (~silent[1:-1]) & silent[:-2] & silent[2:]
        silent[1:-1] |= isolated

    gaps = []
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
                gaps.append((start_idx * frame_sec, i * frame_sec, dur))
    if in_run:
        dur = (n_frames - start_idx) * frame_sec
        if dur >= min_gap:
            gaps.append((start_idx * frame_sec, len(samples) / SAMPLE_RATE, dur))
    return gaps


def classify_target_pause(
    start_sec: float,
    end_sec: float,
    total_sec: float,
    para_times: list[float],
    target_gap: float,
    target_para_gap: float,
    max_edge_silence: float,
) -> float:
    """Choose a natural replacement pause length based on where the gap sits."""
    if start_sec <= 0.15 or end_sec >= total_sec - 0.15:
        return max_edge_silence
    # Check whether a paragraph boundary falls inside (or within 0.35s of) this silence
    for pt in para_times:
        if start_sec - 0.35 <= pt <= end_sec + 0.35:
            return target_para_gap
    return target_gap


def find_silent_paragraphs(meta: dict, gaps: list[tuple[float, float, float]]) -> list[dict]:
    """Flag paragraphs where >= 85% of the paragraph duration is silence."""
    paras = meta.get("paragraphs") or []
    total = float(meta.get("seconds") or 0.0)
    flagged = []
    for i, p in enumerate(paras):
        p_start = float(p["seconds"])
        p_end = float(paras[i + 1]["seconds"]) if i + 1 < len(paras) else total
        p_dur = p_end - p_start
        if p_dur < 2.5:
            continue
        covered = 0.0
        for gs, ge, _ in gaps:
            ov = min(p_end, ge) - max(p_start, gs)
            if ov > 0:
                covered += ov
        if covered / p_dur >= 0.85:
            flagged.append({
                "anchor": p["anchor"],
                "start": round(p_start, 2),
                "duration": round(p_dur, 2),
                "silentSeconds": round(covered, 2),
            })
    return flagged


def patch_waveform(
    samples: np.ndarray,
    gaps: list[tuple[float, float, float]],
    para_times: list[float],
    target_gap: float,
    target_para_gap: float,
    max_edge_silence: float,
):
    """Replace each gap (s, e, d) with a clean pause and return (new_samples, edits).

    edits is a list of (orig_start, orig_end, removed_seconds) in chronological order.
    """
    total_sec = len(samples) / SAMPLE_RATE
    fade_len = int(SAMPLE_RATE * FADE_MS / 1000)
    out_chunks = []
    edits = []
    cursor = 0

    for gs, ge, gd in gaps:
        target = classify_target_pause(
            gs, ge, total_sec, para_times,
            target_gap, target_para_gap, max_edge_silence,
        )
        if gd <= target + 0.15:
            continue
        s_idx = max(cursor, int(round(gs * SAMPLE_RATE)))
        e_idx = min(len(samples), int(round(ge * SAMPLE_RATE)))
        if e_idx <= s_idx:
            continue

        # Keep speech up to s_idx, apply short fade-out into silence
        if s_idx > cursor:
            seg = samples[cursor:s_idx].copy()
            fl = min(fade_len, len(seg))
            if fl > 1:
                ramp = 0.5 * (1.0 + np.cos(np.linspace(0.0, np.pi, fl, dtype=np.float32)))
                seg[-fl:] *= ramp
            out_chunks.append(seg)

        # Insert clean silence of `target` seconds
        pause_samples = int(round(target * SAMPLE_RATE))
        if pause_samples > 0:
            out_chunks.append(np.zeros(pause_samples, dtype=np.float32))

        removed = ((e_idx - s_idx) - pause_samples) / SAMPLE_RATE
        edits.append((s_idx / SAMPLE_RATE, e_idx / SAMPLE_RATE, removed))
        cursor = e_idx

        # Apply short fade-in at the start of the next speech chunk (handled via look-ahead on next copy)
        if cursor < len(samples):
            fl = min(fade_len, len(samples) - cursor)
            if fl > 1:
                ramp = 0.5 * (1.0 - np.cos(np.linspace(0.0, np.pi, fl, dtype=np.float32)))
                samples[cursor : cursor + fl] *= ramp

    if cursor < len(samples):
        out_chunks.append(samples[cursor:])

    if not edits:
        return samples, []
    return np.concatenate(out_chunks) if out_chunks else np.zeros(0, dtype=np.float32), edits


def shift_timestamp(t: float, edits: list[tuple[float, float, float]]) -> float:
    """Map an original timestamp t to its new timestamp after silence edits."""
    shift = 0.0
    for gs, ge, removed in edits:
        if t >= ge:
            shift += removed
        elif t > gs:
            # Timestamp fell inside a trimmed silence; clamp to the kept pause end
            kept = (ge - gs) - removed
            shift += max(0.0, (t - gs) - kept)
            break
        else:
            break
    return max(0.0, round(t - shift, 3))


def process_sermon(
    slug: str,
    audio_dir: Path,
    library_dir: Path | None,
    ffmpeg: str,
    threshold_db: float,
    min_gap: float,
    target_gap: float,
    target_para_gap: float,
    max_edge_silence: float,
    apply: bool,
    force: bool,
    backup_dir: Path | None,
) -> dict:
    mp3_path = audio_dir / f"{slug}.mp3"
    json_path = audio_dir / f"{slug}.json"
    if not mp3_path.is_file() or not json_path.is_file():
        return {"slug": slug, "status": "missing"}

    meta = json.loads(json_path.read_text(encoding="utf-8"))
    if apply and not force and meta.get("gapsRepaired"):
        return {"slug": slug, "status": "already_repaired"}

    samples = decode_mp3(ffmpeg, mp3_path)
    orig_sec = len(samples) / SAMPLE_RATE
    gaps = detect_silences(samples, threshold_db=threshold_db, min_gap=min_gap)
    silent_paras = find_silent_paragraphs(meta, gaps)

    result = {
        "slug": slug,
        "status": "clean" if not gaps else "needs_repair",
        "origSeconds": round(orig_sec, 2),
        "gapCount": len(gaps),
        "maxGap": round(max((d for _, _, d in gaps), default=0.0), 2),
        "totalGapSeconds": round(sum(d for _, _, d in gaps), 2),
        "gaps": [{"start": round(s, 2), "end": round(e, 2), "duration": round(d, 2)} for s, e, d in gaps],
        "silentParagraphs": silent_paras,
    }

    if not gaps or not apply:
        return result

    para_times = [float(p["seconds"]) for p in (meta.get("paragraphs") or [])]
    patched, edits = patch_waveform(
        samples, gaps, para_times,
        target_gap=target_gap,
        target_para_gap=target_para_gap,
        max_edge_silence=max_edge_silence,
    )
    if not edits:
        result["status"] = "clean"
        return result

    if backup_dir is not None:
        backup_dir.mkdir(parents=True, exist_ok=True)
        shutil.copy2(mp3_path, backup_dir / mp3_path.name)
        shutil.copy2(json_path, backup_dir / json_path.name)

    title = slug
    if library_dir:
        sermon_file = library_dir / "sermons" / f"{slug}.json"
        if sermon_file.is_file():
            try:
                title = json.loads(sermon_file.read_text(encoding="utf-8")).get("title") or slug
            except Exception:
                pass

    credit = meta.get("credit") or "AI narration inspired by accounts of Spurgeon's preaching. CC0 1.0 Universal."
    encode_mp3(ffmpeg, patched, mp3_path, title=title, credit=credit)

    new_sec = round(len(patched) / SAMPLE_RATE, 3)
    removed_total = round(sum(r for _, _, r in edits), 3)
    new_paras = []
    prev_t = -1.0
    for p in meta.get("paragraphs") or []:
        nt = shift_timestamp(float(p["seconds"]), edits)
        if nt < prev_t:
            nt = prev_t
        nt = min(nt, new_sec)
        prev_t = nt
        new_paras.append({"anchor": p["anchor"], "seconds": nt})

    meta["seconds"] = new_sec
    meta["bytes"] = mp3_path.stat().st_size
    meta["audioHash"] = sha256_file(mp3_path)
    meta["paragraphs"] = new_paras
    meta["gapsRepaired"] = {
        "gapsFixed": len(edits),
        "secondsRemoved": removed_total,
        "minGapThreshold": min_gap,
    }
    staged_json = json_path.with_suffix(".tmp.json")
    staged_json.write_text(json.dumps(meta, indent=2), encoding="utf-8")
    staged_json.replace(json_path)

    result["status"] = "repaired"
    result["newSeconds"] = new_sec
    result["secondsRemoved"] = removed_total
    result["gapsFixed"] = len(edits)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("slugs", nargs="*", help="Specific sermon slugs to process (default: all MP3s in --audio-dir)")
    parser.add_argument("--audio-dir", type=Path, default=Path("public/audio"), help="Directory containing <slug>.mp3 and <slug>.json")
    parser.add_argument("--library-dir", type=Path, default=Path("public/library"), help="Optional library directory for MP3 title metadata")
    parser.add_argument("--threshold-db", type=float, default=-38.0, help="Silence threshold in dBFS (default: -38)")
    parser.add_argument("--min-gap", type=float, default=2.0, help="Minimum silence duration in seconds to flag/patch (default: 2.0)")
    parser.add_argument("--target-gap", type=float, default=0.55, help="Replacement pause inside paragraphs in seconds (default: 0.55)")
    parser.add_argument("--target-para-gap", type=float, default=0.70, help="Replacement pause at paragraph boundaries in seconds (default: 0.70)")
    parser.add_argument("--max-edge-silence", type=float, default=0.15, help="Max silence kept at very start/end of sermon (default: 0.15)")
    parser.add_argument("--apply", action="store_true", help="Modify MP3 and JSON files in place (without this flag, only scans)")
    parser.add_argument("--force", action="store_true", help="Re-process sermons already marked with gapsRepaired")
    parser.add_argument("--backup-dir", type=Path, help="Optional folder to copy original MP3/JSON before patching")
    parser.add_argument("--workers", type=int, default=max(1, min(8, os.cpu_count() or 4)), help="Parallel worker threads (default: up to 8)")
    parser.add_argument("--report", type=Path, help="Write full JSON scan/repair report to this path")
    args = parser.parse_args()

    ffmpeg = get_ffmpeg()
    if args.slugs:
        slugs = [s.removesuffix(".mp3").removesuffix(".json") for s in args.slugs]
    else:
        slugs = sorted(p.stem for p in args.audio_dir.glob("*.mp3"))

    if not slugs:
        print(f"No MP3 files found in {args.audio_dir}", file=sys.stderr)
        sys.exit(1)

    lib_dir = args.library_dir if args.library_dir.is_dir() else None
    mode = "REPAIR" if args.apply else "SCAN (dry-run)"
    print(f"[{mode}] Processing {len(slugs)} sermon(s) in {args.audio_dir} (min_gap={args.min_gap}s, workers={args.workers})", flush=True)

    t0 = time.time()
    results = []
    repaired = 0
    needs_repair = 0
    total_removed = 0.0
    silent_para_sermons = 0

    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        futures = {
            pool.submit(
                process_sermon,
                slug, args.audio_dir, lib_dir, ffmpeg,
                args.threshold_db, args.min_gap,
                args.target_gap, args.target_para_gap, args.max_edge_silence,
                args.apply, args.force, args.backup_dir,
            ): slug
            for slug in slugs
        }
        done = 0
        for fut in as_completed(futures):
            done += 1
            slug = futures[fut]
            try:
                res = fut.result()
            except Exception as exc:
                res = {"slug": slug, "status": "error", "error": str(exc)}
                print(f"  [ERROR] {slug}: {exc}", file=sys.stderr, flush=True)
            results.append(res)
            st = res.get("status")
            if st == "repaired":
                repaired += 1
                total_removed += res.get("secondsRemoved", 0.0)
                print(
                    f"  [FIXED] {slug}: {res['gapsFixed']} gap(s), -{res['secondsRemoved']:.1f}s "
                    f"(max was {res['maxGap']:.1f}s)",
                    flush=True,
                )
            elif st == "needs_repair":
                needs_repair += 1
            if res.get("silentParagraphs"):
                silent_para_sermons += 1
            if len(slugs) > 20 and done % 100 == 0:
                print(f"  ... {done}/{len(slugs)} ({time.time() - t0:.1f}s)", flush=True)

    elapsed = time.time() - t0
    results.sort(key=lambda r: r.get("maxGap", 0.0), reverse=True)

    print(f"\nDone in {elapsed:.1f}s ({len(slugs)} sermons):")
    if args.apply:
        print(f"  Repaired: {repaired} sermons | Total dead air removed: {total_removed / 60:.1f} min ({total_removed:.1f}s)")
    else:
        total_gaps = sum(r.get("gapCount", 0) for r in results)
        print(f"  Sermons with gaps >= {args.min_gap}s: {needs_repair}/{len(slugs)} ({total_gaps} total gaps)")
    print(f"  Sermons with >=1 completely silent paragraph (may need segment re-render): {silent_para_sermons}")

    top = [r for r in results if r.get("maxGap", 0) >= args.min_gap][:15]
    if top:
        print("\nTop affected sermons:")
        for r in top:
            sp = f" | SILENT_PARA={len(r['silentParagraphs'])}" if r.get("silentParagraphs") else ""
            print(f"  {r['slug']:45s} | gaps={r['gapCount']:2d} | max={r['maxGap']:5.1f}s | sum={r['totalGapSeconds']:5.1f}s{sp}")

    if args.report:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps(results, indent=2), encoding="utf-8")
        print(f"\nReport written to {args.report}")


if __name__ == "__main__":
    main()
