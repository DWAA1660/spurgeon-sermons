"""Keep a contributor's GPU worker running and up to date.

The notebook starts this file. It installs what the worker needs, downloads the current worker from
the site and runs one per GPU. When the site publishes a new version, each worker finishes its
sermon, leaves with status UPDATE and is started again from the new files. The worker code stays in
memory, so nobody has to enter it again. A new version that fails before it completes a sermon is
replaced by the last one that worked until the next version appears.

    python launcher.py https://spurgeon.faithcentral.app translation [--gpus 0,1] [worker options]

With --cpu one worker runs on the processor, on Windows or Linux. translate.py starts it that way.

Uses only the standard library. The worker code is read from standard input.
"""

import argparse
import hashlib
import json
import os
import re
import signal
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

UPDATE = 75  # A newer version is available.
GIVE_UP = 77  # Trying again cannot help: the code has expired or the GPU is too small.
POLL = float(os.environ.get("SPURGEON_POLL", 120))  # Seconds between checks while a worker is down.
RETRY = 30 * 60  # Seconds before a failed worker is tried again without a new version.
HOME = Path(__file__).resolve().parent
NARRATION = ["qwen-tts==0.1.1", "soundfile==0.14.0", "imageio-ffmpeg==0.8.2"]


class Refused(Exception):
    pass


def say(text):
    print(text, flush=True)


class Release:
    """The newest version of the worker's files, shared by the GPUs."""

    def __init__(self, site, kind, code):
        self.base, self.code = f"{site}/api/{kind}", code
        self.version = self.folder = self.entry = None
        self.relaunch = False
        self.lock = threading.Lock()

    def get(self, name):
        request = urllib.request.Request(f"{self.base}/{name}", headers={
            "Authorization": f"Bearer {self.code}", "User-Agent": "spurgeon-worker/2"})
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                return response.read()
        except urllib.error.HTTPError as error:
            if error.code == 401:
                raise Refused("The worker code has expired or was revoked. Get a new one from your account.") from None
            raise

    def refresh(self):
        """Fetch a newer version if there is one. False means the site could not be read; try later."""
        with self.lock:
            try:
                manifest = json.loads(self.get("worker"))
                version = manifest["version"]
                if version == self.version:
                    return True
                files = {}
                for name, digest in manifest["files"].items():
                    if not re.fullmatch(r"[a-z_]+\.py", name):
                        raise ValueError(f"unexpected file {name}")
                    files[name] = self.get(name)
                    if hashlib.sha256(files[name]).hexdigest() != digest:
                        raise ValueError(f"{name} changed while it was downloaded")
            except (OSError, ValueError, KeyError) as error:
                say(f"Could not read the worker files from the site: {error}")
                return False
            try:
                for name, content in files.items():
                    compile(content, name, "exec")
            except (SyntaxError, ValueError) as error:
                if self.folder is None:
                    raise SystemExit(f"The site's worker files are damaged: {error}") from None
                say(f"Version {version[:8]} is damaged ({error}). Staying with the current one.")
                self.version = version
                return True
            folder = HOME / "versions" / version[:16]
            folder.mkdir(parents=True, exist_ok=True)
            for name, content in files.items():
                (folder / name).write_bytes(content)
            if self.version:
                say(f"Updating the worker to version {version[:8]}.")
            launcher = Path(__file__).resolve()
            if files["launcher.py"] != launcher.read_bytes():
                launcher.write_bytes(files["launcher.py"])
                self.relaunch = True
            self.version, self.folder, self.entry = version, folder, manifest["entry"]
            return True


class Supervisor:
    """Runs the worker of one GPU, again and again."""

    def __init__(self, release, site, gpu, options):
        self.release, self.site, self.gpu, self.options = release, site, gpu, options
        self.name = "Worker" if gpu is None else f"GPU {gpu}"
        self.proof = HOME / f"proof-{gpu}"
        self.process = None
        self.status = 1

    def start(self, folder):
        self.proof.unlink(missing_ok=True)
        environment = {**os.environ, "SPURGEON_VERSION": self.release.version, "SPURGEON_PROOF": str(self.proof),
                       "OMP_NUM_THREADS": "2", "OPENBLAS_NUM_THREADS": "1", "USE_TF": "0"}
        command = [sys.executable, "-u", str(folder / self.release.entry), self.site, *self.options]
        if self.gpu is not None:
            environment.update(CUDA_DEVICE_ORDER="PCI_BUS_ID", CUDA_VISIBLE_DEVICES=str(self.gpu))
            command += ["--gpu", str(self.gpu)]
        self.process = subprocess.Popen(command, stdin=subprocess.PIPE, text=True, cwd=HOME, env=environment)
        try:
            self.process.stdin.write(self.release.code + "\n")
            self.process.stdin.close()
        except OSError:
            pass  # It ended at once; its status says why.
        return self.process.wait()

    def wait_for_fix(self):
        say(f"{self.name}: waiting for a fix from the site. It will be tried again by itself.")
        version, until = self.release.version, time.time() + RETRY
        while time.time() < until and self.release.version == version:
            time.sleep(POLL)
            self.release.refresh()

    def run(self):
        good = None
        folder = self.release.folder
        try:
            while not self.release.relaunch:
                version = self.release.version
                self.status = self.start(folder)
                if self.proof.exists():
                    good = folder
                if self.status in (0, GIVE_UP):
                    return
                if self.status == UPDATE:
                    while not self.release.refresh():
                        time.sleep(min(POLL, 30))
                    folder = self.release.folder
                    continue
                self.release.refresh()
                if self.release.version == version:
                    if good and folder != good:
                        say(f"{self.name}: version {version[:8]} did not work here. Going back to the last one that did.")
                        folder = good
                        continue
                    self.wait_for_fix()
                folder = self.release.folder
        except Refused as error:
            say(f"{self.name}: {error}")
            self.status = GIVE_UP


def program(pid):
    """The file of a running Windows program, or nothing."""
    import ctypes
    from ctypes import wintypes
    kernel = ctypes.WinDLL("kernel32")
    kernel.OpenProcess.restype = wintypes.HANDLE
    process = wintypes.HANDLE(kernel.OpenProcess(0x1000, False, pid))
    if not process:
        return ""
    status, name, size = wintypes.DWORD(), ctypes.create_unicode_buffer(1024), wintypes.DWORD(1024)
    kernel.GetExitCodeProcess(process, ctypes.byref(status))
    found = status.value == 259 and kernel.QueryFullProcessImageNameW(process, 0, name, ctypes.byref(size))
    kernel.CloseHandle(process)
    return name.value if found else ""


def serving(pid):
    """Whether this process is a model server. The number may belong to another program by now."""
    if os.name == "nt":
        return "llama-server" in program(pid)
    command = Path(f"/proc/{pid}/cmdline")
    return command.exists() and re.search(b"vllm|llama-server", command.read_bytes()) is not None


def stop_servers():
    """End the model servers, which outlive a worker so that an update need not load the model again."""
    for record in HOME.glob("server-*.json"):
        try:
            pid = json.loads(record.read_text())["pid"]
            if serving(pid):
                os.kill(pid, signal.SIGTERM)
        except (OSError, ValueError, KeyError):
            pass
        record.unlink(missing_ok=True)


def install(name, wanted, action):
    marker = HOME / f"installed-{name}"
    if marker.exists() and marker.read_text() == wanted:
        return
    marker.unlink(missing_ok=True)
    stop_servers()
    action()
    marker.write_text(wanted)


def run(*command):
    subprocess.run(command, check=True)


def prepare(kind):
    """Install the worker's packages. Returns the options that tell it where they are."""
    if kind == "narration":
        def packages():
            say("Installing the narration packages. The first time takes several minutes.")
            run(sys.executable, "-m", "pip", "install", "-q", "--no-input", "--disable-pip-version-check", *NARRATION)
        install(kind, " ".join(NARRATION), packages)
        return []
    driver = subprocess.run(["nvidia-smi", "--query-gpu=driver_version", "--format=csv,noheader"], capture_output=True, text=True, check=True).stdout
    # vLLM 0.33 and later need a driver for CUDA 13.
    packages = (["vllm==0.35.0", "--torch-backend=auto"] if int(driver.split(".")[0]) >= 580 else
                ["vllm==0.32.0", "--extra-index-url", "https://wheels.vllm.ai/0.32.0/cu129", "--torch-backend=cu129"])
    python = HOME / "env" / "bin" / "python"

    def environment():
        say("Installing vLLM. The first time takes a few minutes.")
        run(sys.executable, "-m", "pip", "install", "-q", "uv")
        run(sys.executable, "-m", "uv", "venv", "--clear", "--python", "3.12", str(HOME / "env"))
        run(sys.executable, "-m", "uv", "pip", "install", "--python", str(python), *packages)
    install(kind, " ".join(packages), environment)
    return ["--python", str(python)]


def main():
    parser = argparse.ArgumentParser(description="Keep a sermon worker running and up to date.")
    parser.add_argument("site")
    parser.add_argument("kind", choices=["translation", "narration"])
    parser.add_argument("--gpus", help="numbers of the GPUs to use, separated by commas; all when left out")
    parser.add_argument("--no-install", action="store_true", help="the packages are already installed")
    options, extra = parser.parse_known_args()
    code = sys.stdin.readline().strip()
    if not re.fullmatch(r"(?:nw|an)_[a-f0-9]{64}", code):
        say("Get a worker code from your signed-in account.")
        raise SystemExit(GIVE_UP)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    site = options.site.rstrip("/")
    release = Release(site, options.kind, code)
    supervisors, again = [], False
    try:
        try:
            if not release.refresh():
                raise SystemExit(1)
        except Refused as error:
            say(str(error))
            raise SystemExit(GIVE_UP) from None
        if release.relaunch:
            again = True
            raise SystemExit(UPDATE)
        if {"--endpoint", "--cpu", "--gemini"} & set(extra):
            gpus = [None]
        else:
            if not options.no_install:
                extra += prepare(options.kind)
            listed = options.gpus or os.environ.get("SPURGEON_GPUS") or subprocess.run(["nvidia-smi", "--query-gpu=index", "--format=csv,noheader"],
                                                    capture_output=True, text=True, check=True).stdout
            gpus = [int(index) for index in re.findall(r"\d+", listed)]
        supervisors = [Supervisor(release, site, gpu, extra) for gpu in gpus]
        threads = [threading.Thread(target=supervisor.run, daemon=True) for supervisor in supervisors]
        for index, thread in enumerate(threads):
            time.sleep(3 if index else 0)
            thread.start()
        for thread in threads:
            while thread.is_alive():
                thread.join(1)
        if release.relaunch:
            again = True
            raise SystemExit(UPDATE)
        raise SystemExit(max(supervisor.status for supervisor in supervisors))
    finally:
        for supervisor in supervisors:
            if supervisor.process and supervisor.process.poll() is None:
                supervisor.process.terminate()
        if not again:
            stop_servers()


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(130)
