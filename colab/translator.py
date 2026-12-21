"""Translate Spurgeon's sermons on a contributor's GPU.

Claims sermons from the site's translation queue, translates them with a local model through an
OpenAI-compatible server, checks the result and sends it back. Uses only the standard library.

launcher.py starts it, once per GPU, and keeps it up to date. It runs vLLM on its GPU, or uses a model
server that is already running (vLLM, Ollama, llama.cpp):
    python launcher.py https://spurgeon.faithcentral.app translation --endpoint http://127.0.0.1:11434/v1 --model qwen3:14b
The worker code from the Account page is read from standard input.
"""

import argparse
import json
import os
import re
import signal
import subprocess
import sys
import threading
import time
import unicodedata
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

UPDATE, GIVE_UP = 75, 77  # Exit statuses that launcher.py understands.
VERSION = os.environ.get("SPURGEON_VERSION")

CHUNK = 2200  # English characters per request: long enough for context, short enough to stay accurate.
PIECE = 2400  # Longer paragraphs are divided at sentence ends.

SYSTEM = """You are a master translator of Christian literature. You translate the sermons of Charles Haddon Spurgeon (London, 1834-1892) from English into {english} ({name}).

Understand before you translate:
- The English is Victorian and quotes the King James Bible. Read archaic words in their old sense: "prevent" = go before, "let" = hinder, "conversation" = conduct, "charity" = love, "suffer" = allow, "quick" = living, "want" = lack, "meet" = fitting, "bowels" = compassion, "peculiar people" = a people of one's own, "professor" = one who professes faith, "experimental" = known by experience, "divines" = theologians, "closet" = private room.
- Render idioms and figures of speech by their meaning, never word for word.
- Roman numerals that open a paragraph ("II.") number the sermon's divisions; keep the same number and a full stop at the start, as a Roman numeral. Roman numerals after a person's name number kings and popes. The pronoun "I" is not a numeral.

Write the translation:
- Produce complete, natural, reverent {english} in the voice of a warm preacher speaking to his hearers. Do not summarize, explain, soften, modernize the doctrine, or add anything.
- Scripture quotations should echo the wording {english} readers know from {bible}. Use the customary {english} names for Bible books and people, and keep every chapter and verse number as 3:16.
- Use the established {english} Protestant words for grace, justification, atonement, election, covenant, and so on, and use them consistently.
- Keep numbers, dates and sermon numbers. Keep "Spurgeon" and other surnames, written in the usual way for {english}. Translate headings, hymn lines (line by line, as verse where natural) and notes in brackets.
- Use the quotation marks normal in {english}.

Format: the text is divided by markers such as <<p12>>. Repeat every marker exactly, in the same order, each followed by the translation of its text and nothing else. Output only markers and {english} text."""

INTERFACE = """You localize the website and mobile app of a free library of Charles Spurgeon's sermons, where people listen and read, from English into {english} ({name}).

Each text after a marker is one label, button, message or sentence of the interface. Translate it the way good {english} apps would: short, clear and polite. "Up next" is a playlist of sermons, "Volume" is a book volume, "Save" bookmarks a sermon, "Finished" means listened to the end. Copy placeholders such as {{a}} and {{b}} exactly. Do not translate "Spurgeon", "Colab", "GPU" or "Qwen".

Format: the text is divided by markers such as <<s12>>. Repeat every marker exactly, in the same order, each followed by its translation and nothing else."""

SCRIPTS = {
    "Han": ("CJK",), "Japanese": ("CJK", "HIRAGANA", "KATAKANA"), "Hangul": ("HANGUL",), "Cyrillic": ("CYRILLIC",),
    "Devanagari": ("DEVANAGARI",), "Arabic": ("ARABIC",), "Bengali": ("BENGALI",), "Tamil": ("TAMIL",),
    "Telugu": ("TELUGU",), "Gujarati": ("GUJARATI",), "Gurmukhi": ("GURMUKHI",), "Malayalam": ("MALAYALAM",),
    "Kannada": ("KANNADA",), "Thai": ("THAI",), "Myanmar": ("MYANMAR",), "Greek": ("GREEK",), "Hebrew": ("HEBREW",),
    "Sinhala": ("SINHALA",), "Khmer": ("KHMER",), "Lao": ("LAO",), "Georgian": ("GEORGIAN",), "Armenian": ("ARMENIAN",),
}
DENSE = {"Han", "Japanese", "Hangul"}
UNSPACED = {"cmn", "jpn", "tha", "lao", "khm", "mya"}
ENGLISH = re.compile(r"\b(?:the|and|that|which|with|this|you|are|was|have|his|from)\b", re.I)
MARKUP = re.compile(r"[\x00-\x08\x0b-\x1f\x7f\ufffd]|<<|>>|</?[a-z][^>]*>|```", re.I)
REPEAT = re.compile(r"(.{12,90}?)\1{3,}", re.S)
MARKER = re.compile(r"<<\s*([a-z]+[0-9]*(?:~[0-9]+)?)\s*>>")


def problem(language, english, translated):
    """The same checks as segmentProblem in languages.mjs."""
    if not translated or not translated.strip():
        return "empty"
    if MARKUP.search(translated):
        return "markup"
    if sorted(re.findall(r"\{[a-z]+\}", english)) != sorted(re.findall(r"\{[a-z]+\}", translated)):
        return "placeholder"
    size, script = len(english), language["script"]
    if size > 200:
        ratio = len(translated) / size
        if ratio < (0.15 if script in DENSE else 0.45) or ratio > 3:
            return "length"
    elif len(translated) > 6 * size + 60:
        return "length"
    if REPEAT.search(translated) and not REPEAT.search(english):
        return "repetition"
    if size > 60:
        letters = [char for char in translated if char.isalpha()]
        if script != "Latin":
            native = sum(unicodedata.name(char, "").startswith(SCRIPTS[script]) for char in letters)
            if native < 0.65 * len(letters):
                return "script"
        else:
            words = re.findall(r"[^\W\d_]+", translated)
            if len(words) > 8 and len(ENGLISH.findall(translated)) / len(words) > 0.11:
                return "untranslated"
    return None


def split_long(text):
    pieces, current = [], ""
    for sentence in re.split(r"(?<=[.!?;][”’)\]])\s+|(?<=[.!?;])\s+", text):
        if current and len(current) + len(sentence) > PIECE:
            pieces.append(current)
            current = sentence
        else:
            current = f"{current} {sentence}".strip()
    return [*pieces, current] if current else pieces


def make_chunks(segments):
    """Groups consecutive segments; a long paragraph becomes parts p12~1, p12~2, …"""
    parts = []
    for segment in segments:
        text = segment["text"]
        pieces = split_long(text) if len(text) > PIECE * 1.3 else [text]
        parts += [(segment["id"] if len(pieces) == 1 else f"{segment['id']}~{n + 1}", piece) for n, piece in enumerate(pieces)]
    chunks, size = [[]], 0
    for part in parts:
        if chunks[-1] and (size + len(part[1]) > CHUNK or len(chunks[-1]) >= 24):
            chunks.append([])
            size = 0
        chunks[-1].append(part)
        size += len(part[1])
    return [chunk for chunk in chunks if chunk]


class Site:
    def __init__(self, origin, code):
        self.origin, self.code = origin.rstrip("/"), code

    def post(self, path, payload):
        body = json.dumps(payload, ensure_ascii=False).encode()
        for attempt in range(6):
            request = urllib.request.Request(f"{self.origin}/api/translation/{path}", data=body, method="POST", headers={
                "Authorization": f"Bearer {self.code}", "Content-Type": "application/json", "User-Agent": "spurgeon-translator/1"})
            try:
                with urllib.request.urlopen(request, timeout=120) as response:
                    return json.load(response)
            except urllib.error.HTTPError as error:
                if error.code < 500 and error.code != 429 or attempt == 5:
                    detail = error.read().decode("utf-8", "replace")[:400]
                    try:
                        detail = json.loads(detail)["error"]
                    except (ValueError, KeyError):
                        pass
                    raise Refused(error.code, detail) from None
            except (urllib.error.URLError, TimeoutError, ConnectionError):
                if attempt == 5:
                    raise
            time.sleep(min(60, 4 * 2 ** attempt))


class Refused(Exception):
    def __init__(self, status, message):
        super().__init__(f"{message} ({status})")
        self.status = status


class Model:
    def __init__(self, endpoint, name, label, vllm):
        self.endpoint, self.name, self.label, self.vllm = endpoint.rstrip("/"), name, label, vllm

    def ask(self, system, user, temperature, limit):
        payload = {"model": self.name, "temperature": temperature, "top_p": 0.8, "max_tokens": limit,
                   "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}]}
        if self.vllm:
            payload.update(top_k=20, repetition_penalty=1.03, chat_template_kwargs={"enable_thinking": False})
        else:
            payload["reasoning_effort"] = "none"
        request = urllib.request.Request(f"{self.endpoint}/chat/completions", data=json.dumps(payload).encode(),
                                         headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(request, timeout=1800) as response:
            choice = json.load(response)["choices"][0]
        return re.sub(r"^.*?</think>", "", choice["message"]["content"] or "", flags=re.S)


def parse(output, wanted):
    pieces = MARKER.split(output)
    found = {}
    for name, text in zip(pieces[1::2], pieces[2::2]):
        if name in wanted and name not in found:
            found[name] = text.strip()
    return found


def translate_chunk(model, language, title, chunk, before, cancelled):
    interface = chunk[0][0].startswith("s") and chunk[0][0][1:].isdigit()
    system = (INTERFACE if interface else SYSTEM).format(**language)
    result, last = {}, "no output"
    for attempt in range(5):
        if cancelled.is_set():
            raise RuntimeError("cancelled")
        waiting = [(name, text) for name, text in chunk if name not in result]
        if not waiting:
            break
        # After two tries, whatever is left goes one segment at a time.
        for group in ([waiting] if attempt < 2 else [[part] for part in waiting]):
            text = "\n".join(f"<<{name}>>\n{english}" for name, english in group)
            size = sum(len(english) for _, english in group)
            intro = "" if interface else f"Sermon: {title}\n"
            if before and not interface:
                intro += f"The preceding English, for context only (do not translate it): …{before[-300:]}\n"
            user = f"{intro}\nTranslate into {language['english']}:\n\n{text}"
            output = model.ask(system, user, 0.2 + 0.15 * attempt, min(6000, 200 + 24 * len(group) + size * 2))
            answers = parse(output, {name for name, _ in group})
            if len(group) == 1 and not answers and "<<" not in output:
                answers = {group[0][0]: output.strip()}  # The model dropped the only marker.
            for name, english in group:
                reason = problem(language, english, answers.get(name))
                if reason:
                    last = f"{name}: {reason}"
                else:
                    result[name] = answers[name]
    missing = [name for name, _ in chunk if name not in result]
    if missing:
        raise ValueError(f"{len(missing)} segments failed the checks; last {last}")
    return result


class Worker:
    def __init__(self, site, model, languages, jobs, requests, limit):
        self.site, self.model, self.languages, self.jobs = site, model, languages, jobs
        self.pool = ThreadPoolExecutor(requests)
        self.leases, self.lock = {}, threading.Lock()
        self.stopping = threading.Event()
        self.left = limit
        self.done = self.failures = self.status = 0
        self.started = time.time()

    def stop(self, status, message):
        with self.lock:
            if not self.stopping.is_set():
                print(message, flush=True)
                self.status = status
                self.stopping.set()

    def heartbeat(self):
        while not self.stopping.wait(120):
            with self.lock:
                leases = dict(self.leases)
            if not leases:
                continue
            try:
                held = set(self.site.post("heartbeat", {"leases": list(leases)})["held"])
            except Refused as error:
                if error.status != 401:
                    continue
                self.stop(GIVE_UP, "The worker code has expired or was revoked. Get a new one from your account.")
                held = set()
            except OSError:
                continue
            for lease, cancelled in leases.items():
                if lease not in held:
                    cancelled.set()

    def translate(self, job, language, cancelled):
        chunks = make_chunks(job["segments"])
        tails = [""] + [chunk[-1][1] for chunk in chunks]
        futures = [self.pool.submit(translate_chunk, self.model, language, job["title"], chunk, tails[index], cancelled)
                   for index, chunk in enumerate(chunks)]
        parts, failure = {}, None
        for future in futures:
            try:
                parts.update(future.result())
            except Exception as error:  # Let the other requests finish or stop before giving the job back.
                failure = failure or error
                cancelled.set()
        if failure:
            raise failure
        joiner = "" if language["code"] in UNSPACED else " "
        result = {}
        for name, text in parts.items():
            result.setdefault(name.split("~")[0], []).append((int(name.partition("~")[2] or 0), text))
        return {name: joiner.join(text for _, text in sorted(pieces)) for name, pieces in result.items()}

    def loop(self):
        while not self.stopping.is_set():
            with self.lock:
                if self.left == 0:
                    return
                self.left -= 1
            try:
                reply = self.site.post("claim", {"limit": 1, "version": VERSION, **({"languages": self.languages} if self.languages else {})})
            except Refused as error:
                self.stop(GIVE_UP if error.status == 401 else 1, f"Could not claim a sermon: {error}")
                return
            except OSError as error:
                with self.lock:
                    self.left += 1
                print(f"The site cannot be reached ({error}). Trying again in a minute.", flush=True)
                self.stopping.wait(60)
                continue
            if reply.get("update"):
                # The other sermons in progress are finished first; nothing new is claimed.
                self.status = UPDATE
                return
            if not reply["jobs"]:
                with self.lock:
                    self.left += 1
                if not reply["remaining"]:
                    print("Nothing is left to translate. Thank you!", flush=True)
                    return
                self.stopping.wait(30)
                continue
            job, language = reply["jobs"][0], reply["language"]
            cancelled = threading.Event()
            with self.lock:
                self.leases[job["lease"]] = cancelled
            path = f"jobs/{job['lang']}/{job['slug']}"
            began = time.time()
            try:
                segments = self.translate(job, language, cancelled)
                state = self.site.post(f"{path}/complete", {"lease": job["lease"], "model": self.model.label, "segments": segments})["state"]
                with self.lock:
                    self.done += 1
                    self.failures = 0
                    done = self.done
                if proof := os.environ.get("SPURGEON_PROOF"):
                    Path(proof).touch()
                pace = done / ((time.time() - self.started) / 3600)
                print(f"✓ {language['english']}: {job['title']} · {time.time() - began:.0f}s · {'published' if state == 'published' else 'sent for review'} · {done} done, {pace:.1f}/hour", flush=True)
            except Exception as error:
                print(f"✗ {language['english']}: {job['title']}: {error}", flush=True)
                with self.lock:
                    self.failures += 1
                    failures = self.failures
                # A model failure counts against the sermon. A lost connection or a stopped worker does not.
                try:
                    self.site.post(f"{path}/release", {"lease": job["lease"], **({"reason": str(error)} if isinstance(error, (ValueError, Refused)) else {})})
                except (Refused, OSError):
                    pass
                if failures >= 6:
                    self.stop(1, "Stopping after six unsuccessful sermons in a row. Check the messages above.")
                self.stopping.wait(10)
            finally:
                with self.lock:
                    self.leases.pop(job["lease"], None)

    def run(self):
        threading.Thread(target=self.heartbeat, daemon=True).start()
        threads = [threading.Thread(target=self.loop) for _ in range(self.jobs)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.stopping.set()
        self.pool.shutdown()
        return self.status


def gpus():
    output = subprocess.run(["nvidia-smi", "--query-gpu=index,name,memory.total", "--format=csv,noheader,nounits"],
                            capture_output=True, text=True, check=True).stdout
    return [(int(index), name.strip(), int(memory) / 1024) for index, name, memory in (line.split(",") for line in output.strip().splitlines())]


def plan(memory):
    """Model, sermons at once and requests at once for a GPU with this many GiB."""
    if memory >= 38:
        return "Qwen/Qwen3.8-27B-FP8", 6, 32
    if memory >= 22:
        return "Qwen/Qwen3-14B-AWQ", 5, 32
    if memory >= 14:
        return "Qwen/Qwen3-14B-AWQ", 3, 12
    print("This GPU has less than 14 GB of memory, which is too little for the translation model.", flush=True)
    raise SystemExit(GIVE_UP)


def running(pid):
    try:
        return "vllm" in Path(f"/proc/{pid}/cmdline").read_text()  # Empty for a process that has ended.
    except OSError:
        return False


def serve(python, index):
    """Start vLLM, or use the server an earlier version of this worker left running."""
    name, memory = next((name, memory) for number, name, memory in gpus() if number == index)
    model, jobs, requests = plan(memory)
    port = 8100 + index
    command = [python, "-m", "vllm.entrypoints.openai.api_server", "--model", model, "--host", "127.0.0.1", "--port", str(port),
               "--max-model-len", "8192", "--max-num-seqs", str(requests), "--gpu-memory-utilization", "0.92", "--enable-prefix-caching"]
    if "AWQ" in model:
        command += ["--dtype", "half"]  # The T4 has no bfloat16.
    else:
        command += ["--limit-mm-per-prompt", '{"image": 0, "video": 0}']
    record, process = Path(f"server-{index}.json"), None
    try:
        known = json.loads(record.read_text())
    except (OSError, ValueError):
        known = {"pid": 0, "command": None}
    pid = known["pid"]
    if running(pid) and known["command"] != command:
        os.kill(pid, signal.SIGTERM)
        for _ in range(60):
            if not running(pid):
                break
            time.sleep(1)
    if known["command"] != command or not running(pid):
        with open(f"vllm-{index}.log", "w") as log:
            process = subprocess.Popen(command, stdout=log, stderr=subprocess.STDOUT, env={**os.environ, "CUDA_VISIBLE_DEVICES": str(index)})
        pid = process.pid
        record.write_text(json.dumps({"pid": pid, "command": command}))
        print(f"GPU {index} ({name}, {memory:.0f} GB): loading {model}. The first time downloads the model and takes several minutes.", flush=True)
    for _ in range(360):
        if process.poll() is not None if process else not running(pid):
            break
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=5):
                print(f"GPU {index}: ready.", flush=True)
                return Model(f"http://127.0.0.1:{port}/v1", model, model, True), jobs, requests
        except OSError:
            time.sleep(5)
    if running(pid):
        os.kill(pid, signal.SIGTERM)
    record.unlink(missing_ok=True)
    print("".join(open(f"vllm-{index}.log", errors="replace").readlines()[-40:]))
    raise SystemExit(f"The model did not start on GPU {index}. The log above says why.")


def main():
    parser = argparse.ArgumentParser(description="Translate Spurgeon's sermons on this GPU.")
    parser.add_argument("site")
    parser.add_argument("--gpu", type=int, default=0)
    parser.add_argument("--languages", default="", help="ISO 639-3 codes separated by commas; empty means wherever help is needed")
    parser.add_argument("--endpoint", help="an OpenAI-compatible server that is already running")
    parser.add_argument("--model", help="model name on that server")
    parser.add_argument("--vllm", action="store_true", help="the server at --endpoint is vLLM")
    parser.add_argument("--jobs", type=int, default=1, help="sermons at once with --endpoint")
    parser.add_argument("--requests", type=int, default=2, help="requests at once with --endpoint")
    parser.add_argument("--limit", type=int, default=-1, help="stop after this many sermons")
    parser.add_argument("--python", default=sys.executable, help="Python that has vLLM installed")
    options = parser.parse_args()
    code = sys.stdin.readline().strip()
    if not re.fullmatch(r"nw_[a-f0-9]{64}", code):
        print("Get a worker code from your signed-in account.", flush=True)
        raise SystemExit(GIVE_UP)
    if options.endpoint:
        model, jobs, requests = Model(options.endpoint, options.model, options.model, options.vllm), options.jobs, options.requests
    else:
        model, jobs, requests = serve(options.python, options.gpu)
    languages = [value.strip() for value in options.languages.split(",") if value.strip()]
    worker = Worker(Site(options.site, code), model, languages, jobs, requests, options.limit)
    status = worker.run()
    print(f"Finished {worker.done} sermons{' and changing to a new version' if status == UPDATE else ''}.", flush=True)
    raise SystemExit(status)


if __name__ == "__main__":
    main()
