"""Translate Spurgeon's sermons on this computer's processor, or with Google's free Gemma service.

translate.ps1 (Windows) and translate.sh (Linux) download this file and start it. It fetches
launcher.py, which downloads the model and keeps the worker up to date, and starts it again when it
ends. The site serves all three with its own address in place of the marker below.

With --background it runs without a window or questions, as the task or service the scripts install.
It then reads the worker code from code.txt beside this file and writes to work/worker.log.

With --gemini Google's servers do the work. The person's own Google key comes from GEMINI_API_KEY or a
question. It is not stored, and goes only to Google.
"""

import argparse
import os
import re
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

SITE = "__SITE__"
UPDATE, GIVE_UP = 75, 77  # Exit statuses of launcher.py.
HERE = Path(__file__).resolve().parent


def ask():
    if os.name == "nt":  # getpass does not accept Ctrl+V in every Windows console.
        return input("Paste your worker code and press Enter: ")
    from getpass import getpass
    return getpass("Paste your worker code and press Enter (it stays hidden): ")


def ask_key():
    from getpass import getpass
    print("Get a free key at https://aistudio.google.com/apikey, in a project without billing. It stays on this computer and goes only to Google.", flush=True)
    return getpass("Paste your Google key and press Enter (it stays hidden): ")


def stay_awake():
    """Keep Windows from going to sleep while this runs. The screen may still turn off."""
    if os.name == "nt":
        import ctypes
        ctypes.windll.kernel32.SetThreadExecutionState(0x80000001)


def fetch(code, path):
    request = urllib.request.Request(f"{SITE}/api/translation/launcher.py", headers={
        "Authorization": f"Bearer {code}", "User-Agent": "spurgeon-worker/2"})
    with urllib.request.urlopen(request, timeout=60) as response:
        path.write_bytes(response.read())


def work(code, folder, languages, output, kind):
    """Run the launcher once and return its status."""
    command = [sys.executable, "-u", str(folder / "launcher.py"), SITE, "translation", kind, "--languages", languages]
    process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=output, stderr=subprocess.STDOUT if output else None,
                               text=True, cwd=folder, env={**os.environ, "PYTHONUTF8": "1"})
    try:
        process.stdin.write(code + "\n")
        process.stdin.close()
        return process.wait()
    except BaseException:
        try:
            process.wait(15)  # Ctrl+C reached it too, and it is stopping the model.
        except (subprocess.TimeoutExpired, KeyboardInterrupt):
            process.terminate()
        raise


def main():
    parser = argparse.ArgumentParser(description="Translate Spurgeon's sermons on this computer's processor.")
    parser.add_argument("--background", action="store_true", help="run as an installed task or service")
    parser.add_argument("--languages", default="", help="ISO 639-3 codes separated by commas; empty means wherever help is needed")
    parser.add_argument("--gemini", action="store_true", help="use Google's free Gemma service instead of the processor")
    options = parser.parse_args()
    if options.gemini and options.background:
        raise SystemExit("The Gemma worker does not run in the background, because it does not store the Google key.")
    folder, output = HERE / ("gemma" if options.gemini else "work"), None
    folder.mkdir(exist_ok=True)
    if options.background:
        log = folder / "worker.log"
        if log.exists() and log.stat().st_size > 5_000_000:
            log.replace(folder / "worker.old.log")
        sys.stdout = sys.stderr = output = open(log, "a", encoding="utf-8", buffering=1)
        print(f"\n{time.strftime('%Y-%m-%d %H:%M')} Starting.")
        code = (HERE / "code.txt").read_text().strip()
    else:
        code = (os.environ.pop("SPURGEON_CODE", "") or ask()).strip()
    if not re.fullmatch(r"(?:nw|an)_[a-f0-9]{64}", code):
        raise SystemExit("That is not a worker code. Generate one on the Translations page.")
    if options.gemini:
        key = os.environ.get("GEMINI_API_KEY", "").strip() or ask_key().strip()
        if len(key) < 20 or re.search(r"\s", key):
            raise SystemExit("That is not a Google key. Copy the whole key from https://aistudio.google.com/apikey and run the command again.")
        os.environ["GEMINI_API_KEY"] = key
    alone = socket.socket()
    try:
        # Held while this runs, so that two workers never share one processor or one Google key.
        alone.bind(("127.0.0.1", 8097 if options.gemini else 8098))
    except OSError:
        raise SystemExit("A translation worker is already running on this computer.") from None
    if not options.background:
        stay_awake()
        print(f"Working in {folder}. Press Ctrl+C to stop; a sermon that is only partly translated goes back to the queue.", flush=True)
    status = None
    while True:
        if status != UPDATE:  # An updated launcher is already in place.
            try:
                fetch(code, folder / "launcher.py")
            except urllib.error.HTTPError as error:
                if error.code == 401 and not options.background:
                    raise SystemExit("The worker code has expired or was replaced. Generate a new one on the Translations page.") from None
                print(f"The site did not accept this worker ({error}).", flush=True)
            except OSError as error:
                if status is None and not options.background:
                    raise SystemExit(f"The site cannot be reached: {error}") from None
                print(f"The site cannot be reached ({error}).", flush=True)
        status = work(code, folder, options.languages, output, "--gemini" if options.gemini else "--cpu") if (folder / "launcher.py").exists() else 1
        if status == UPDATE:
            continue
        if not options.background and status in (0, GIVE_UP):
            raise SystemExit(0 if status == 0 else 1)
        # In the background it goes on for as long as it is installed: memory may become free, or new work appear.
        minutes = {0: 360, GIVE_UP: 60}.get(status, 5)
        print(f"{time.strftime('%Y-%m-%d %H:%M')} Trying again in {minutes} minutes.", flush=True)
        time.sleep(60 * minutes)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\nStopped. Run the same command to go on.")
