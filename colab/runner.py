"""Optimized multi-worker, multi-GPU launcher for Google Colab and Kaggle
(CUDA MPS + thread pinning + auto-restart + 30s dashboard).

Each GPU loads the same Qwen3-TTS model independently; workers are pinned
to a specific GPU via CUDA_VISIBLE_DEVICES.
"""

import collections
import os
import re
import shutil
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

import torch

try:
    import psutil
except ImportError:
    psutil = None


def _workers_for_vram(vram_gb: float):
    """Scale concurrent workers + batch size to a single GPU's VRAM.

    ~6.5 GiB peak per long-running worker under CUDA MPS.
    """
    if vram_gb >= 90:
        return 13, 6
    if vram_gb >= 70:
        return 11, 6
    if vram_gb >= 35:
        return 5, 4
    if vram_gb >= 20:
        return 3, 4
    return 2, 2


def _slug_for_gpu(name: str, vram_gb: float) -> str:
    up = name.upper()
    if "A100" in up and vram_gb >= 70:
        return "a100-80g"
    if "A100" in up:
        return "a100-40g"
    if "H200" in up:
        return "h200"
    if "H100" in up:
        return "h100"
    if "L40S" in up:
        return "l40s"
    if "L4" in up:
        return "l4"
    if "T4" in up:
        return "t4"
    if "V100" in up:
        return "v100"
    if vram_gb >= 90:
        return "g4"
    if vram_gb >= 70:
        return "g70"
    if vram_gb >= 35:
        return "g40"
    if vram_gb >= 20:
        return "g24"
    return "gpu"


def main():
    token = os.environ.get("SPURGEON_WORKER_TOKEN", "").strip()
    if not token:
        raise SystemExit("SPURGEON_WORKER_TOKEN is required.")
    default_base = "/kaggle/working" if os.path.isdir("/kaggle/working") else "/content"
    server = os.environ.get("SPURGEON_SERVER", "https://spurgeon.faithcentral.app").rstrip("/")
    repo_dir = os.environ.get("SPURGEON_REPO_DIR", str(Path(__file__).resolve().parent.parent))
    library_dir = os.environ.get("SPURGEON_LIBRARY_DIR", os.path.join(default_base, "library"))
    ref_path = os.environ.get("SPURGEON_REFERENCE", os.path.join(default_base, "narrator-reference.wav"))
    work_root = os.environ.get("SPURGEON_WORK_ROOT", default_base)
    mps_dir = "/tmp/nvidia-mps"
    hf_cache = os.environ.get("HF_HOME", "/tmp/hf_cache")
    use_shard = os.environ.get("SPURGEON_USE_SHARD", "0") == "1"
    single_batch = os.environ.get("SPURGEON_SINGLE_BATCH", "0") == "1"
    backend = os.environ.get("SPURGEON_BACKEND", "standard" if single_batch else "auto").strip() or "auto"
    batch_override = int(os.environ["SPURGEON_BATCH_SIZE"]) if os.environ.get("SPURGEON_BATCH_SIZE") else None
    custom_prefix = os.environ.get("SPURGEON_WORKER_PREFIX", "").strip()
    # Repair-first slots per GPU: they fix paragraphs queued by the admin (garbled headings,
    # truncations), and render new sermons in small batches whenever that queue is empty.
    # Default: half of each GPU's slots, at least one. SPURGEON_PATCH_WORKERS=0 turns it off.
    patch_override = os.environ.get("SPURGEON_PATCH_WORKERS", "").strip()
    narrate_batch = max(1, int(os.environ.get("SPURGEON_NARRATE_BATCH", "2")))

    if not torch.cuda.is_available():
        raise RuntimeError("No CUDA GPU detected. Go to Runtime -> Change runtime type -> GPU.")

    # ---- 1. Enumerate ALL GPUs and build a per-GPU plan -------------------
    n_gpus = torch.cuda.device_count()
    gpu_infos = []
    for gi in range(n_gpus):
        props = torch.cuda.get_device_properties(gi)
        vram_gb = props.total_memory / (1024 ** 3)
        name = props.name
        if single_batch:
            w = 1
            bs = 32 if vram_gb >= 90 else 24 if vram_gb >= 70 else 16 if vram_gb >= 35 else 8 if vram_gb >= 20 else 4
        else:
            w, bs = _workers_for_vram(vram_gb)
        if batch_override is not None:
            bs = max(1, min(64, batch_override))
        gpu_infos.append(
            {
                "index": gi,
                "name": name,
                "vram_gb": vram_gb,
                "workers": w,
                "batch_size": bs,
                "slug": _slug_for_gpu(name, vram_gb),
            }
        )

    # Optional override: SPURGEON_WORKERS = total across ALL GPUs
    if os.environ.get("SPURGEON_WORKERS"):
        total_override = max(1, int(os.environ["SPURGEON_WORKERS"]))
        base, rem = divmod(total_override, n_gpus)
        for gi, g in enumerate(gpu_infos):
            g["workers"] = max(1, base + (1 if gi < rem else 0))

    # Optional override: SPURGEON_WORKERS_PER_GPU = workers per GPU
    if os.environ.get("SPURGEON_WORKERS_PER_GPU"):
        per_gpu = max(1, int(os.environ["SPURGEON_WORKERS_PER_GPU"]))
        for g in gpu_infos:
            g["workers"] = per_gpu

    cpu_count = os.cpu_count() or 12
    sys_ram_gb = (psutil.virtual_memory().total / (1024 ** 3)) if psutil else 0.0
    host_id = socket.gethostname()[-4:]

    # ---- 2. Build a global worker plan (worker -> gpu, name, bs) ----------
    worker_plan = []
    total_workers = sum(g["workers"] for g in gpu_infos)
    for g in gpu_infos:
        for local_idx in range(1, g["workers"] + 1):
            if custom_prefix:
                base_prefix = f"{custom_prefix}-{g['slug']}-{host_id}"
            else:
                base_prefix = f"COLAB-{g['slug'].upper()}-{host_id}"
            if n_gpus > 1:
                worker_name = f"{base_prefix}-g{g['index']}-{local_idx}"
            else:
                worker_name = f"{base_prefix}-{local_idx}"
            patch_slots = (
                min(g["workers"], max(0, int(patch_override)))
                if patch_override
                else max(1, (g["workers"] + 1) // 2)
            )
            worker_plan.append(
                {
                    "global_idx": len(worker_plan) + 1,
                    "local_idx": local_idx,
                    "gpu_index": g["index"],
                    "gpu_slug": g["slug"],
                    "batch_size": g["batch_size"],
                    "worker_name": worker_name,
                    "repair_first": local_idx <= patch_slots,
                }
            )

    threads_per_worker = max(1, min(2, cpu_count // total_workers))

    os.makedirs(library_dir, exist_ok=True)
    os.makedirs(work_root, exist_ok=True)
    os.makedirs(hf_cache, exist_ok=True)
    os.makedirs(mps_dir, exist_ok=True)

    # ---- 3. MPS daemon (one server serving all GPUs) ----------------------
    mps_env = os.environ.copy()
    mps_env["CUDA_MPS_PIPE_DIRECTORY"] = mps_dir
    mps_env["CUDA_MPS_LOG_DIRECTORY"] = mps_dir
    try:
        res = subprocess.run(["nvidia-cuda-mps-control", "-d"], env=mps_env,
                             check=False, capture_output=True)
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

    # ---- 4. Pre-fetch shared catalog + reference WAV once -----------------
    for path, dest in [
        ("/library/catalog.json", os.path.join(library_dir, "catalog.json")),
        ("/api/worker/reference.wav", ref_path),
    ]:
        if not os.path.exists(dest):
            req = urllib.request.Request(server + path,
                                         headers={"Authorization": f"Bearer {token}"})
            with urllib.request.urlopen(req, timeout=60) as r, open(dest, "wb") as f:
                f.write(r.read())

    # ---- 5. Pre-cache model weights once (all GPUs read same HF cache) ----
    os.environ["HF_HOME"] = hf_cache
    try:
        from huggingface_hub import snapshot_download
        print("Pre-caching Qwen/Qwen3-TTS-12Hz-1.7B-Base weights...", flush=True)
        snapshot_download(repo_id="Qwen/Qwen3-TTS-12Hz-1.7B-Base",
                          cache_dir=hf_cache, quiet=True)
    except Exception:
        pass

    # ---- 6. Base worker env (per-worker GPU is set at spawn time) ---------
    base_env = os.environ.copy()
    if mps_active:
        base_env["CUDA_MPS_PIPE_DIRECTORY"] = mps_dir
        base_env["CUDA_MPS_LOG_DIRECTORY"] = mps_dir
    base_env["SPURGEON_WORKER_TOKEN"] = token
    base_env["PYTHONUNBUFFERED"] = "1"
    base_env["HF_HOME"] = hf_cache
    base_env.pop("PYTORCH_CUDA_ALLOC_CONF", None)
    base_env["NVIDIA_TF32_OVERRIDE"] = "1"
    base_env["CUDA_DEVICE_MAX_CONNECTIONS"] = "1"
    base_env["OMP_NUM_THREADS"] = str(threads_per_worker)
    base_env["MKL_NUM_THREADS"] = str(threads_per_worker)
    base_env["OPENBLAS_NUM_THREADS"] = str(threads_per_worker)
    base_env["NUMEXPR_NUM_THREADS"] = str(threads_per_worker)
    base_env["TOKENIZERS_PARALLELISM"] = "false"

    gpu_desc = "\n              ".join(
        f"GPU{g['index']}: {g['name']} ({g['vram_gb']:.1f}G) -> "
        f"{g['workers']}w x bs={g['batch_size']} [{g['slug']}]"
        for g in gpu_infos
    )
    ram_note = f" | {sys_ram_gb:.1f} GiB RAM" if sys_ram_gb else ""
    print(
        f"Detected {n_gpus} GPU(s):\n              {gpu_desc}\n"
        f"CPU: {cpu_count} vCPUs{ram_note} -> {total_workers} total workers "
        f"(threads/worker={threads_per_worker})\n"
        f"Model Qwen3-TTS-12Hz-1.7B-Base will be loaded once per GPU (pinned via CUDA_VISIBLE_DEVICES)",
        flush=True,
    )

    def spawn_worker(worker_info, append: bool = False, phase: str = "narrate"):
        i = worker_info["global_idx"]
        wdir = os.path.join(work_root, f"work-{i}")
        os.makedirs(wdir, exist_ok=True)
        log_path = os.path.join(work_root, f"worker-{i}.log")
        log_f = open(log_path, "a" if append else "w", buffering=1)
        env = base_env.copy()
        # Pin this worker's model to a specific GPU (loaded independently per GPU)
        env["CUDA_VISIBLE_DEVICES"] = str(worker_info["gpu_index"])
        if phase == "patch":
            pdir = os.path.join(work_root, f"patch-work-{i}")
            os.makedirs(pdir, exist_ok=True)
            ref_copy = os.path.join(pdir, "narrator-reference.wav")
            if not os.path.exists(ref_copy) and os.path.exists(ref_path):
                shutil.copyfile(ref_path, ref_copy)
            cmd = [
                sys.executable, "-u", os.path.join(repo_dir, "scripts", "patch_paragraphs.py"),
                "--server", server,
                "--work-dir", pdir,
                "--worker-name", worker_info["worker_name"],
                "--backend", backend,
                "--poll-seconds", "15",
                "--exit-when-idle", "120",
            ]
            return subprocess.Popen(cmd, env=env, stdout=log_f,
                                    stderr=subprocess.STDOUT), log_f, log_path
        cmd = [
            sys.executable, "-u", os.path.join(repo_dir, "scripts", "narrate.py"),
            "--all", "--stream-drafts", "--clean-work",
            "--backend", backend,
            "--batch-size", str(worker_info["batch_size"]),
            "--server", server,
            "--library-dir", library_dir,
            "--reference", ref_path,
            "--work-dir", wdir,
            "--worker-name", worker_info["worker_name"],
        ]
        if use_shard:
            cmd.extend(["--shard", f"{i}/{total_workers}"])
        else:
            cmd.append("--shuffle")
        if worker_info.get("repair_first"):
            cmd.extend(["--limit", str(narrate_batch)])
        return subprocess.Popen(cmd, env=env, stdout=log_f,
                                stderr=subprocess.STDOUT), log_f, log_path

    def query_gpus():
        try:
            out = subprocess.check_output(
                [
                    "nvidia-smi",
                    "--query-gpu=index,utilization.gpu,utilization.memory,"
                    "memory.used,memory.total,temperature.gpu,power.draw",
                    "--format=csv,noheader,nounits",
                ],
                text=True,
                timeout=5,
            ).strip()
            gpus = []
            for line in out.splitlines():
                parts = [x.strip() for x in line.split(",")]
                if len(parts) < 7:
                    continue
                gpus.append(
                    {
                        "index": int(parts[0]),
                        "util_gpu": int(parts[1]),
                        "util_mem": int(parts[2]),
                        "mem_used": float(parts[3]),
                        "mem_total": float(parts[4]),
                        "temp": int(parts[5]),
                        "power": float(parts[6]),
                    }
                )
            return gpus or None
        except Exception:
            return None

    state = {}
    for idx, wi in enumerate(worker_plan):
        phase = "patch" if wi["repair_first"] else "narrate"
        proc, log_f, log_path = spawn_worker(wi, phase=phase)
        state[wi["global_idx"]] = {
            "phase": phase,
            "phase_started": time.time(),
            "respawn_at": None,
            "patched": 0,
            "repairing": "",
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
            "gpu_index": wi["gpu_index"],
            "worker_info": wi,
        }
        if idx < len(worker_plan) - 1:
            time.sleep(2.0)

    if psutil:
        psutil.cpu_percent(interval=None)

    seg_prog_re = re.compile(r"segment\s+(\d+)[–-](\d+)\s+of\s+(\d+)", re.IGNORECASE)
    real_err_re = re.compile(
        r"(traceback|cuda error|outofmemoryerror|runtimeerror|"
        r"connectionerror|httperror|upload failed)",
        re.IGNORECASE,
    )
    clip_prog_re = re.compile(r"^\s*(\S+?):(\S+) clip (\d+)/(\d+) attempt (\d+): (accepted|.*retry)")
    patching_re = re.compile(r"Patching (\S+) \(([^)]*)\)")
    print_keywords = (
        "Published", "Loading", "faster-qwen3-tts",
        "unavailable", "needs retry", "Error", "Traceback", "OutOfMemory",
        "Patching ", "Uploaded patched", "ERROR", "Patch queue empty",
        "No paragraph patches", "cannot take paragraph repairs",
    )

    seg_window = collections.deque()
    peak_vram_per_gpu = {}
    stats_interval = 30
    t0 = last_stat = time.time()

    def print_stats(final: bool = False):
        nonlocal peak_vram_per_gpu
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
        tot_patch = sum(s["patched"] for s in state.values())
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
            host_str = (
                f"CPU {cpu_pct:>4.0f}% | RAM {(vm.total - vm.available) / 1024**3:.1f}"
                f"/{vm.total / 1024**3:.0f}G | disk free {free_gb:.0f}G | "
                f"Alive {alive_n}/{total_workers}"
            )
        else:
            host_str = f"disk free {free_gb:.0f}G | Alive {alive_n}/{total_workers}"

        gpus = query_gpus()
        if gpus:
            lines = []
            for g in gpus:
                gi = g["index"]
                peak_vram_per_gpu[gi] = max(peak_vram_per_gpu.get(gi, 0.0), g["mem_used"])
                lines.append(
                    f"GPU{gi} {g['util_gpu']:>3}% | MemBW {g['util_mem']:>2}% | "
                    f"VRAM {g['mem_used']/1024:.1f}/{g['mem_total']/1024:.1f}G "
                    f"(peak {peak_vram_per_gpu[gi]/1024:.1f}G) | {g['temp']}C | {g['power']:.0f}W"
                )
            gpu_str = "\n       : ".join(lines)
        else:
            gpu_str = "GPU stats N/A"

        prog = " | ".join(
            f"W{i}[G{s['gpu_index']}]:"
            + (f"repair {s['repairing'] or 'waiting'}" if s["phase"] == "patch" else f"{s['cur_seg']}/{s['tot_seg']}")
            + f"({s['published']}p/{s['patched']}r)"
            for i, s in state.items()
        )
        tag = (
            "FINAL SUMMARY"
            if final
            else f"{n_gpus}xGPU LIVE @ {int(elapsed//3600):02d}h:"
                 f"{int((elapsed%3600)//60):02d}m:{int(elapsed%60):02d}s"
        )
        print(
            f"\n==================== {tag} ====================\n"
            f"HW     : {gpu_str}\n"
            f"HOST   : {host_str}\n"
            f"SPEED  : {seg_per_min_5m:.1f} segs/min (5m) -> ~{est_sermons_hr:.1f} sermons/hr "
            f"pace | Total Segs: {tot_seg} ({tot_seg/mins:.1f}/min avg)\n"
            f"UPLOAD : {tot_pub} Published ({actual_sermons_hr:.1f}/hr confirmed) | "
            f"Skipped: {tot_skip} | Retries: {tot_ret} | Errors: {tot_err} | Restarts: {tot_rst}\n"
            f"REPAIR : {tot_patch} sermons repaired | "
            f"{sum(1 for s in state.values() if s['phase'] == 'patch')} slot(s) repairing now\n"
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
                    st["partial"] = (
                        "" if (lines and lines[-1].endswith("\n"))
                        else (lines.pop() if lines else "")
                    )
                    for raw in lines:
                        line = raw.rstrip()
                        low = line.lower()
                        m = seg_prog_re.search(line)
                        if m:
                            s_start, s_end, s_tot = (
                                int(m.group(1)), int(m.group(2)), int(m.group(3))
                            )
                            inc = max(1, s_end - s_start + 1)
                            st["segments"] += inc
                            st["cur_seg"], st["tot_seg"] = s_end, s_tot
                            seg_window.append((now, inc))
                        if "published to " in low:
                            st["published"] += 1
                        if "uploaded patched " in low:
                            st["patched"] += 1
                            st["repairing"] = ""
                        pm = patching_re.search(line)
                        if pm:
                            st["repairing"] = pm.group(1)[:28]
                        cm = clip_prog_re.search(line)
                        if cm:
                            st["repairing"] = (f"{cm.group(1)[:28]} {cm.group(2)} clip {cm.group(3)}/{cm.group(4)}"
                                               + ("" if cm.group(6) == "accepted" else f" take {int(cm.group(5)) + 1}"))
                        if "already" in low:
                            st["skipped"] += 1
                        if "needs retry" in low or "unavailable" in low:
                            st["retries"] += 1
                        if real_err_re.search(line):
                            st["errors"] += 1
                        if any(k in line for k in print_keywords) and "Loading weights" not in line:
                            print(f"[W{i}|G{st['gpu_index']}] {line}", flush=True)

                rc = st["proc"].poll()
                if rc is None:
                    alive += 1
                elif st["worker_info"].get("repair_first") and (rc == 0 or st["restarts"] < 5):
                    # Repair-first slots alternate: repair queue -> a few new sermons -> repeat.
                    alive += 1
                    if st["respawn_at"] is None:
                        if rc != 0:
                            st["restarts"] += 1
                            print(f"[W{i}|G{st['gpu_index']}] {st['phase']} exited ({rc}); "
                                  f"switching phase ({st['restarts']}/5 errors)", flush=True)
                        quick = now - st["phase_started"] < 60
                        st["respawn_at"] = now + (30 if quick else 2)
                    elif now >= st["respawn_at"]:
                        st["log_f"].close()
                        st["phase"] = "narrate" if st["phase"] == "patch" else "patch"
                        st["proc"], st["log_f"], _ = spawn_worker(
                            st["worker_info"], append=True, phase=st["phase"])
                        st["phase_started"] = time.time()
                        st["respawn_at"] = None
                elif rc != 0 and st["restarts"] < 5:
                    st["restarts"] += 1
                    st["log_f"].close()
                    print(
                        f"[W{i}|G{st['gpu_index']}] Exited ({rc}), "
                        f"auto-restarting ({st['restarts']}/5)...",
                        flush=True,
                    )
                    time.sleep(2)
                    st["proc"], st["log_f"], _ = spawn_worker(st["worker_info"], append=True)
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
            subprocess.run(
                ["nvidia-cuda-mps-control"],
                input="quit\n", text=True, env=mps_env, capture_output=True,
            )


if __name__ == "__main__":
    main()
