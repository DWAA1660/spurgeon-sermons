"""Optimized multi-worker GPU launcher for Google Colab (CUDA MPS + thread pinning + auto-restart + 30s dashboard)."""

import collections
import os
import re
import shutil
import socket
import subprocess
import sys
import time
import urllib.request

import torch

try:
    import psutil
except ImportError:
    psutil = None


def main():
    token = os.environ.get("SPURGEON_WORKER_TOKEN", "").strip()
    if not token:
        raise SystemExit("SPURGEON_WORKER_TOKEN is required.")
    server = os.environ.get("SPURGEON_SERVER", "https://spurgeon.faithcentral.app").rstrip("/")
    repo_dir = os.environ.get("SPURGEON_REPO_DIR", "/content/spurgeon-sermons")
    library_dir = os.environ.get("SPURGEON_LIBRARY_DIR", "/content/library")
    ref_path = os.environ.get("SPURGEON_REFERENCE", "/content/narrator-reference.wav")
    work_root = os.environ.get("SPURGEON_WORK_ROOT", "/content")
    mps_dir = "/tmp/nvidia-mps"
    hf_cache = os.environ.get("HF_HOME", "/tmp/hf_cache")
    use_shard = os.environ.get("SPURGEON_USE_SHARD", "0") == "1"

    if not torch.cuda.is_available():
        raise RuntimeError("No CUDA GPU detected. Go to Runtime -> Change runtime type -> GPU.")

    props = torch.cuda.get_device_properties(0)
    vram_gb = props.total_memory / (1024 ** 3)
    gpu_name = props.name
    cpu_count = os.cpu_count() or 12
    sys_ram_gb = (psutil.virtual_memory().total / (1024 ** 3)) if psutil else 0.0

    # Auto-scale workers to VRAM (~6.5 GiB peak per long-running worker under CUDA MPS)
    if vram_gb >= 90:
        workers, batch_size = 13, 6
    elif vram_gb >= 70:
        workers, batch_size = 11, 6
    elif vram_gb >= 35:
        workers, batch_size = 5, 4
    elif vram_gb >= 20:
        workers, batch_size = 3, 4
    else:
        workers, batch_size = 2, 2

    if os.environ.get("SPURGEON_WORKERS"):
        workers = max(1, int(os.environ["SPURGEON_WORKERS"]))

    host_id = socket.gethostname()[-4:]
    gpu_slug = (
        "a100-80g" if ("A100" in gpu_name.upper() and vram_gb >= 70)
        else "a100-40g" if "A100" in gpu_name.upper()
        else "h100" if "H100" in gpu_name.upper()
        else "l4" if "L4" in gpu_name.upper()
        else "t4" if "T4" in gpu_name.upper()
        else "g4" if vram_gb >= 90
        else "gpu"
    )
    custom_prefix = os.environ.get("SPURGEON_WORKER_PREFIX", "").strip()
    if custom_prefix:
        worker_prefix = f"{custom_prefix}-{gpu_slug}-{host_id}"
    else:
        worker_prefix = f"COLAB-{gpu_slug.upper()}-{host_id}"

    threads_per_worker = max(1, min(2, cpu_count // workers))

    os.makedirs(library_dir, exist_ok=True)
    os.makedirs(work_root, exist_ok=True)
    os.makedirs(hf_cache, exist_ok=True)
    os.makedirs(mps_dir, exist_ok=True)

    # 1. Start NVIDIA CUDA MPS daemon so workers share GPU SMs concurrently
    mps_env = os.environ.copy()
    mps_env["CUDA_MPS_PIPE_DIRECTORY"] = mps_dir
    mps_env["CUDA_MPS_LOG_DIRECTORY"] = mps_dir
    try:
        res = subprocess.run(["nvidia-cuda-mps-control", "-d"], env=mps_env, check=False, capture_output=True)
        mps_active = res.returncode == 0
        print(
            "CUDA MPS daemon active -> concurrent multi-worker SM execution enabled"
            if mps_active
            else "CUDA MPS not started -> using standard multi-process CUDA",
            flush=True,
        )
    except Exception as exc:
        mps_active = False
        print(f"CUDA MPS unavailable ({exc}) -> using standard multi-process CUDA", flush=True)

    # 2. Pre-fetch shared catalog + narrator reference WAV once
    for path, dest in [
        ("/library/catalog.json", os.path.join(library_dir, "catalog.json")),
        ("/api/worker/reference.wav", ref_path),
    ]:
        if not os.path.exists(dest):
            req = urllib.request.Request(server + path, headers={"Authorization": f"Bearer {token}"})
            with urllib.request.urlopen(req, timeout=60) as r, open(dest, "wb") as f:
                f.write(r.read())

    # 3. Pre-cache Qwen3-TTS weights once so workers don't contend on startup
    os.environ["HF_HOME"] = hf_cache
    try:
        from huggingface_hub import snapshot_download
        print("Pre-caching Qwen/Qwen3-TTS-12Hz-1.7B-Base weights...", flush=True)
        snapshot_download(repo_id="Qwen/Qwen3-TTS-12Hz-1.7B-Base", cache_dir=hf_cache, quiet=True)
    except Exception:
        pass

    # 4. Worker environment (CUDA MPS + TF32 + CPU thread pinning; no expandable_segments so CUDA Graphs work)
    env = os.environ.copy()
    if mps_active:
        env["CUDA_MPS_PIPE_DIRECTORY"] = mps_dir
        env["CUDA_MPS_LOG_DIRECTORY"] = mps_dir
    env["SPURGEON_WORKER_TOKEN"] = token
    env["PYTHONUNBUFFERED"] = "1"
    env["HF_HOME"] = hf_cache
    env.pop("PYTORCH_CUDA_ALLOC_CONF", None)
    env["NVIDIA_TF32_OVERRIDE"] = "1"
    env["CUDA_DEVICE_MAX_CONNECTIONS"] = "1"
    env["OMP_NUM_THREADS"] = str(threads_per_worker)
    env["MKL_NUM_THREADS"] = str(threads_per_worker)
    env["OPENBLAS_NUM_THREADS"] = str(threads_per_worker)
    env["NUMEXPR_NUM_THREADS"] = str(threads_per_worker)
    env["TOKENIZERS_PARALLELISM"] = "false"

    ram_note = f" | {sys_ram_gb:.1f} GiB RAM" if sys_ram_gb else ""
    print(
        f"Detected {gpu_name} ({vram_gb:.1f} GiB VRAM{ram_note} | {cpu_count} vCPUs)\n"
        f"-> Launching {workers} parallel workers (batch_size={batch_size}, threads/worker={threads_per_worker})\n"
        f"-> Prefix: {worker_prefix}-[1..{workers}] (existing checkpoints in {work_root}/work-* preserved)",
        flush=True,
    )

    def spawn_worker(i: int, append: bool = False):
        wdir = os.path.join(work_root, f"work-{i}")
        os.makedirs(wdir, exist_ok=True)
        log_path = os.path.join(work_root, f"worker-{i}.log")
        log_f = open(log_path, "a" if append else "w", buffering=1)
        cmd = [
            sys.executable, "-u", os.path.join(repo_dir, "scripts", "narrate.py"),
            "--all", "--stream-drafts", "--clean-work",
            "--batch-size", str(batch_size),
            "--server", server,
            "--library-dir", library_dir,
            "--reference", ref_path,
            "--work-dir", wdir,
            "--worker-name", f"{worker_prefix}-{i}",
        ]
        if use_shard:
            cmd.extend(["--shard", f"{i}/{workers}"])
        else:
            cmd.append("--shuffle")
        return subprocess.Popen(cmd, env=env, stdout=log_f, stderr=subprocess.STDOUT), log_f, log_path

    def query_gpu():
        try:
            out = subprocess.check_output(
                [
                    "nvidia-smi",
                    "--query-gpu=utilization.gpu,utilization.memory,memory.used,memory.total,temperature.gpu,power.draw",
                    "--format=csv,noheader,nounits",
                ],
                text=True,
                timeout=5,
            ).strip()
            ug, um, mu, mt, tp, pw = [x.strip() for x in out.split(",")]
            return int(ug), int(um), float(mu), float(mt), int(tp), float(pw)
        except Exception:
            return None

    state = {}
    for i in range(1, workers + 1):
        proc, log_f, log_path = spawn_worker(i)
        state[i] = {
            "proc": proc,
            "log_f": log_f,
            "reader": open(log_path, "r", errors="replace"),
            "partial": "",
            "restarts": 0,
            "segments": 0,
            "published": 0,
            "skipped": 0,
            "retries": 0,
            "errors": 0,
            "cur_seg": 0,
            "tot_seg": 0,
        }
        if i < workers:
            time.sleep(2.0)

    if psutil:
        psutil.cpu_percent(interval=None)

    seg_prog_re = re.compile(r"segment\s+(\d+)[–-](\d+)\s+of\s+(\d+)", re.IGNORECASE)
    real_err_re = re.compile(
        r"(traceback|cuda error|outofmemoryerror|runtimeerror|connectionerror|httperror|upload failed)",
        re.IGNORECASE,
    )
    print_keywords = (
        "Published",
        "Already",
        "Loading",
        "faster-qwen3-tts",
        "unavailable",
        "needs retry",
        "Error",
        "Traceback",
        "OutOfMemory",
    )

    seg_window = collections.deque()
    peak_vram = 0.0
    stats_interval = 30
    t0 = last_stat = time.time()

    def print_stats(final: bool = False):
        nonlocal peak_vram
        now = time.time()
        elapsed = max(1.0, now - t0)
        mins = elapsed / 60.0

        cutoff = now - 300.0
        while seg_window and seg_window[0][0] < cutoff:
            seg_window.popleft()
        w_mins = min(mins, 5.0)

        tot_seg = sum(s["segments"] for s in state.values())
        tot_pub = sum(s["published"] for s in state.values())
        tot_skip = sum(s["skipped"] for s in state.values())
        tot_ret = sum(s["retries"] for s in state.values())
        tot_err = sum(s["errors"] for s in state.values())
        tot_rst = sum(s["restarts"] for s in state.values())
        alive_n = sum(1 for s in state.values() if s["proc"].poll() is None)

        seg_per_min_5m = sum(c for _, c in seg_window) / w_mins if w_mins > 0 else 0.0
        active_tots = [s["tot_seg"] for s in state.values() if s["tot_seg"] > 0]
        avg_segs = (sum(active_tots) / len(active_tots)) if active_tots else 115.0
        est_sermons_hr = (seg_per_min_5m * 60.0) / avg_segs
        actual_sermons_hr = (tot_pub / elapsed) * 3600.0

        free_gb = shutil.disk_usage(work_root).free / (1024 ** 3)
        if psutil:
            cpu_pct = psutil.cpu_percent(interval=None)
            vm = psutil.virtual_memory()
            host_str = f"CPU {cpu_pct:>4.0f}% | RAM {(vm.total - vm.available) / 1024**3:.1f}/{vm.total / 1024**3:.0f}G | disk free {free_gb:.0f}G | Alive {alive_n}/{workers}"
        else:
            host_str = f"disk free {free_gb:.0f}G | Alive {alive_n}/{workers}"

        gpu = query_gpu()
        if gpu:
            ug, um, mu, mt, tp, pw = gpu
            peak_vram = max(peak_vram, mu)
            gpu_str = f"GPU {ug:>3}% | MemBW {um:>2}% | VRAM {mu/1024:.1f}/{mt/1024:.1f}G (peak {peak_vram/1024:.1f}G) | {tp}C | {pw:.0f}W"
        else:
            gpu_str = "GPU stats N/A"

        prog = " | ".join(f"W{i}:{s['cur_seg']}/{s['tot_seg']}({s['published']}p)" for i, s in state.items())
        tag = "FINAL SUMMARY" if final else f"{gpu_slug.upper()} LIVE @ {int(elapsed//3600):02d}h:{int((elapsed%3600)//60):02d}m:{int(elapsed%60):02d}s"
        print(
            f"\n==================== {tag} ====================\n"
            f"HW     : {gpu_str}\n"
            f"HOST   : {host_str}\n"
            f"SPEED  : {seg_per_min_5m:.1f} segs/min (5m) -> ~{est_sermons_hr:.1f} sermons/hr pace | Total Segs: {tot_seg} ({tot_seg/mins:.1f}/min avg)\n"
            f"UPLOAD : {tot_pub} Published ({actual_sermons_hr:.1f}/hr confirmed) | Skipped: {tot_skip} | Retries: {tot_ret} | Errors: {tot_err} | Restarts: {tot_rst}\n"
            f"ACTIVE : {prog}\n"
            f"==================================================================",
            flush=True,
        )

    try:
        while True:
            alive = 0
            now = time.time()
            for i, st in state.items():
                chunk = st["reader"].read()
                if chunk:
                    lines = (st["partial"] + chunk).splitlines(keepends=True)
                    st["partial"] = "" if (lines and lines[-1].endswith("\n")) else (lines.pop() if lines else "")
                    for raw in lines:
                        line = raw.rstrip()
                        low = line.lower()
                        m = seg_prog_re.search(line)
                        if m:
                            s_start, s_end, s_tot = int(m.group(1)), int(m.group(2)), int(m.group(3))
                            inc = max(1, s_end - s_start + 1)
                            st["segments"] += inc
                            st["cur_seg"], st["tot_seg"] = s_end, s_tot
                            seg_window.append((now, inc))
                        if "published to " in low:
                            st["published"] += 1
                        if "already" in low:
                            st["skipped"] += 1
                        if "needs retry" in low or "unavailable" in low:
                            st["retries"] += 1
                        if real_err_re.search(line):
                            st["errors"] += 1
                        if any(k in line for k in print_keywords) and "Loading weights" not in line:
                            print(f"[W{i}] {line}", flush=True)

                rc = st["proc"].poll()
                if rc is None:
                    alive += 1
                elif rc != 0 and st["restarts"] < 5:
                    st["restarts"] += 1
                    st["log_f"].close()
                    print(f"[W{i}] Exited ({rc}), auto-restarting ({st['restarts']}/5)...", flush=True)
                    time.sleep(2)
                    st["proc"], st["log_f"], _ = spawn_worker(i, append=True)
                    alive += 1

            if time.time() - last_stat >= stats_interval:
                last_stat = time.time()
                print_stats(final=False)

            if alive == 0:
                break
            time.sleep(2)
    except KeyboardInterrupt:
        print("\nStopping workers gracefully...", flush=True)
    finally:
        print_stats(final=True)
        for st in state.values():
            if st["proc"].poll() is None:
                st["proc"].terminate()
        time.sleep(3)
        for st in state.values():
            if st["proc"].poll() is None:
                st["proc"].kill()
            st["log_f"].close()
            st["reader"].close()
        if mps_active:
            subprocess.run(["nvidia-cuda-mps-control"], input="quit\n", text=True, env=mps_env, capture_output=True)


if __name__ == "__main__":
    main()
