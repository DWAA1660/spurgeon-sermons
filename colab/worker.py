"""Claim one sermon at a time on a GPU and submit it for review. launcher.py starts it and keeps it up to date."""

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path

import requests
import torch

import renderer

UPDATE, GIVE_UP = 75, 77  # Exit statuses that launcher.py understands.
VERSION = os.environ.get("SPURGEON_VERSION")


def call(site, code, method, path, *, job=None, payload=None, chunk=None, offset=None, total=None):
    headers = {"Authorization": f"Bearer {code}"}
    if job:
        headers["X-Narration-Lease"] = job["lease"]
    if chunk is not None:
        headers["Content-Type"] = "audio/mpeg"
        headers["X-Narration-Offset"] = str(offset)
        headers["X-Narration-Size"] = str(total)
    for attempt in range(4):
        try:
            response = requests.request(method, f"{site}/api/narration/{path}", headers=headers,
                                        json=payload, data=chunk, timeout=(15, 240))
            if response.status_code < 500 and response.status_code != 429:
                response.raise_for_status()
                return response
            if attempt == 3:
                response.raise_for_status()
        except (requests.ConnectionError, requests.Timeout):
            if attempt == 3:
                raise
        time.sleep(3 * (attempt + 1))


def run_gpu(site, code, root, index):
    device = "cuda:0"  # The launcher makes only this worker's GPU visible.
    worker = uuid.uuid4().hex
    # Audio left by another version is not reused, because a fix may be the reason for the new one.
    cache = root / f"gpu-{index}" / Path(__file__).resolve().parent.name
    for old in cache.parent.glob("*"):
        if old != cache:
            shutil.rmtree(old, ignore_errors=True)
    cache.mkdir(parents=True, exist_ok=True)
    total_memory = torch.cuda.get_device_properties(0).total_memory / 2**30
    batch = 24 if total_memory >= 35 else 12 if total_memory >= 14 else 4
    print(f"GPU {index}: {torch.cuda.get_device_name(0)}, batch {batch}", flush=True)
    narrator = prompt = reference_hash = None
    failures = 0
    skipped = set()

    while failures < 3:
        try:
            state = call(site, code, "POST", "claim", payload={"worker": worker, "skip": sorted(skipped)[-100:], "version": VERSION}).json()
        except requests.HTTPError as error:
            if error.response.status_code != 401:
                raise
            print("The worker code has expired or was revoked. Get a new one from your account.", flush=True)
            raise SystemExit(GIVE_UP) from None
        except (requests.ConnectionError, requests.Timeout):
            print(f"GPU {index}: The site cannot be reached. Trying again in a minute.", flush=True)
            time.sleep(60)
            continue
        if state.get("update"):
            raise SystemExit(UPDATE)
        job = state["job"]
        if job is None:
            if not state["remaining"]:
                if skipped:
                    print(f"GPU {index}: Could not render {len(skipped)} jobs in this run.", flush=True)
                print(f"GPU {index}: No recordings left to claim.", flush=True)
                return
            time.sleep(30)
            continue
        slug = job["slug"]
        if not re.fullmatch(r"[a-z0-9-]{1,180}", slug):
            raise ValueError("The queue returned an invalid sermon ID")
        endpoint = f"jobs/{slug}"
        stop_heartbeat = threading.Event()
        lease_lost = threading.Event()
        status = {"phase": "loading"}

        def progress(phase, done=None, total=None):
            nonlocal status
            status = {"phase": phase, "segmentsDone": done, "segmentsTotal": total}

        def heartbeat():
            while not stop_heartbeat.wait(45):
                try:
                    call(site, code, "POST", f"{endpoint}/heartbeat", job=job, payload=status)
                except requests.HTTPError as error:
                    if error.response.status_code in (401, 409):
                        lease_lost.set()
                        return
                except (requests.ConnectionError, requests.Timeout):
                    continue

        def check_lease():
            if lease_lost.is_set():
                raise RuntimeError("This worker no longer holds the job")

        thread = threading.Thread(target=heartbeat, daemon=True)
        thread.start()
        try:
            print(f"GPU {index}: Claimed {slug}", flush=True)
            if reference_hash != job["referenceHash"]:
                voice = cache / "narrator-reference.wav"
                voice.write_bytes(call(site, code, "GET", "reference").content)
                if renderer.file_hash(voice) != job["referenceHash"]:
                    raise ValueError("The narrator reference changed while claiming the job")
                if narrator is None:
                    print(f"GPU {index}: Loading Qwen. The first run may download model weights.", flush=True)
                    narrator = renderer.model(device)
                    print(f"GPU {index}: Qwen loaded.", flush=True)
                prompt = narrator.create_voice_clone_prompt(ref_audio=str(voice), ref_text=renderer.REFERENCE)
                reference_hash = job["referenceHash"]
            source = cache / f"{slug}.json"
            response = requests.get(f"{site}/library/sermons/{slug}.json", timeout=60)
            response.raise_for_status()
            source.write_bytes(response.content)
            if renderer.file_hash(source) != job["sourceHash"]:
                raise ValueError("The sermon text changed while claiming the job")
            manifest = renderer.assemble(narrator, prompt, source, cache, reference_hash, batch, check_lease, progress)
            check_lease()
            progress("uploading")
            audio_path = manifest.with_suffix(".mp3")
            total = audio_path.stat().st_size
            with audio_path.open("rb") as audio:
                while chunk := audio.read(8 * 1024 * 1024):
                    check_lease()
                    offset = audio.tell() - len(chunk)
                    call(site, code, "PUT", f"{endpoint}/audio", job=job, chunk=chunk, offset=offset, total=total)
            call(site, code, "POST", f"{endpoint}/complete", job=job, payload=json.loads(manifest.read_bytes()))
            print(f"GPU {index}: Submitted {slug} for review", flush=True)
            shutil.rmtree(cache / slug)
            failures = 0
            if proof := os.environ.get("SPURGEON_PROOF"):
                Path(proof).touch()
        except Exception as error:
            failures += 1
            skipped.add(slug)
            print(f"GPU {index}: {slug}: {error}", flush=True)
            stop_heartbeat.set()
            try:
                call(site, code, "POST", f"{endpoint}/release", job=job, payload={})
            except requests.RequestException:
                pass
            time.sleep(15)
        finally:
            stop_heartbeat.set()
            thread.join(timeout=1)
    raise SystemExit(f"GPU {index}: Stopped after three unsuccessful jobs. Check the output above.")


def start_launcher(site, code):
    """Notebooks saved before the launcher existed run this file directly. Hand over to the launcher."""
    launcher = Path.cwd() / "launcher.py"
    status = 1
    while status not in (0, GIVE_UP):
        if status != UPDATE:
            launcher.write_bytes(call(site, code, "GET", "launcher.py").content)
        status = subprocess.run([sys.executable, "-u", str(launcher), site, "narration"], input=f"{code}\n", text=True).returncode
        if status not in (0, UPDATE, GIVE_UP):
            print("The worker stopped unexpectedly. Trying again in five minutes.", flush=True)
            time.sleep(300)
    raise SystemExit(status)


def main():
    parser = argparse.ArgumentParser(description="Narrate Spurgeon's sermons on this GPU.")
    parser.add_argument("site")
    parser.add_argument("--gpu", type=int, default=0)
    options = parser.parse_args()
    site = options.site.rstrip("/")
    code = sys.stdin.readline().strip()
    if not re.fullmatch(r"nw_[a-f0-9]{64}", code):
        print("Get a worker code from your signed-in account.", flush=True)
        raise SystemExit(GIVE_UP)
    if not VERSION:
        start_launcher(site, code)
    if not torch.cuda.is_available():
        print("Select a GPU in Colab under Runtime → Change runtime type.", flush=True)
        raise SystemExit(GIVE_UP)
    run_gpu(site, code, Path.cwd() / "work", options.gpu)


if __name__ == "__main__":
    main()
