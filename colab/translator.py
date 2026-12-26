"""Translate Spurgeon's sermons on a contributor's GPU or processor.

Claims sermons from the site's translation queue, translates them with a local model through an
OpenAI-compatible server, checks the result and sends it back. Uses only the standard library.

launcher.py starts it, once per GPU, and keeps it up to date. It runs vLLM on its GPU, llama.cpp on the
processor with --cpu (translate.py starts that), or uses a model server that is already running:
    python launcher.py https://spurgeon.faithcentral.app translation --endpoint http://127.0.0.1:11434/v1 --model qwen3:14b
The worker code from the Account page is read from standard input.
"""

import argparse
import hashlib
import http.client
import json
import os
import platform
import random
import re
import shutil
import signal
import subprocess
import sys
import tarfile
import threading
import time
import unicodedata
import urllib.error
import urllib.request
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

UPDATE, GIVE_UP = 75, 77  # Exit statuses that launcher.py understands.
VERSION = os.environ.get("SPURGEON_VERSION")

CHUNK = 2200  # English characters per request: long enough for context, short enough to stay accurate.
PIECE = 2400  # Longer paragraphs are divided at sentence ends.
ROMANIAN_REVISION = 1

ROMANIAN_STYLE = """Romanian editorial requirements:
- Write idiomatic standard Romanian with ă, â, î, ș, ț (comma below), correct gender, number, case, articles, clitics and verb agreement. Read the result as spoken Romanian, avoiding English syntax and literal calques.
- Use Romanian Protestant biblical vocabulary: Domnul, Doamne when addressing God, har, îndreptățire, ispășire, legământ, mântuire, Duhul Sfânt, credincios. Judea/Judaea is Iudeea (e.g. toată Iudeea), distinct from Judah (Iuda). Inflect biblical names according to context.
- Preserve the meaning of Scripture, including person, number, negation and theological distinctions. "You were angry with me" means "Te-ai mâniat pe mine"; "You comfort me" means "mă mângâi"; "O Lord" when addressing God is "Doamne". Use the appropriate person and number elsewhere.
- Use natural Romanian quotation marks „…”, and preserve the sermon’s rhetorical force. A title such as "A New Song for New Hearts" is "O cântare nouă pentru inimi noi"."""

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
FOREIGN = {script: tuple({name for other in SCRIPTS.values() for name in other} - set(SCRIPTS.get(script, ()))) for script in ("Latin", *SCRIPTS)}
DENSE = {"Han", "Japanese", "Hangul"}
UNSPACED = {"cmn", "jpn", "tha", "lao", "khm", "mya"}
ENGLISH = re.compile(r"\b(?:the|and|that|which|with|this|you|are|was|have|his|from)\b", re.I)
LEFT = re.compile(r"\b(?:every|because|would|could|should|they|which|their|these|those|very)\b")  # In no other language here: one is enough.
OWN_WORDS = {"deu": "was", "nld": "was", "afr": "was", "ron": "are", "dan": "have", "nob": "have"}  # Also words of that language.
# What to tell the model about its last answer, by the reason that problem() gave.
HINTS = {
    "biblical-name": "Judea is the biblical region Iudeea. Use its appropriate Romanian grammatical form, never județ for the place",
    "biblical-address": "when speaking to God, O Lord is Doamne; use the proper Romanian vocative",
    "script": "it was not written in {english} throughout. Write every word in {english} and in its own alphabet; do not leave English sentences or letters of other languages in it",
    "untranslated": "English was left in it. Translate every sentence into {english}; do not copy the English",
    "length": "it did not match the text after the marker. Translate exactly that text, all of it, and nothing that comes before or after it",
    "repetition": "it repeated itself without end. Say everything once, as in the English",
    "notes": "it contained an explanation. Write only the translation itself, without notes about words",
    "markup": "it contained markers or tags inside the translation",
    "placeholder": "a placeholder in braces was missing or changed",
}
# Names that models misspell with letters of another alphabet, as the usual Bible of the language writes them.
NAMES = {"rus": {"Ebenezer": "Авен-Езер"}, "cmn": {"Shuhite": "书亚人", "Abishai": "亚比筛"}}
MARKUP = re.compile(r"[\x00-\x08\x0b-\x1f\x7f\ufffd]|<<|>>|</?[a-z][^>]*>|```", re.I)
REPEAT = re.compile(r"(.{12,90}?)\1{3,}", re.S)
MARKER = re.compile(r"<<\s*([a-z]+[0-9]*(?:~[0-9]+)?)\s*>>")


def refrain(english):
    """How often the English says the same thing in a row, whatever the punctuation."""
    words = re.sub(r"[\W_]+", " ", english.lower()).strip()
    return max([1, *((len(run[0]) + 1) / (len(run[1]) + 1) for run in re.finditer(r"\b(\w[\w ]{0,60}?)(?: \1){2,}\b", words))])


def stuck(english, translated):
    runs = [len(run[0]) / len(run[1]) for run in REPEAT.finditer(translated)]
    return bool(runs) and not REPEAT.search(english) and max(runs) > 2 * refrain(english)


def without_names(english, translated):
    """Leaves out words that the English writes with a capital, because names may stay in Latin letters."""
    names = {word.lower() for word in re.findall(r"[A-Za-z]+", english) if word != word.lower()}
    text = re.sub(r"\b(?:https?://|www\.)[A-Za-z0-9_./-]+", "", translated, flags=re.I)
    return re.sub(r"[A-Za-z]+", lambda word: "" if word[0].lower() in names else word[0], text)


def strays(script, english, translated):
    """The words of another alphabet that slipped in. Latin letters are looked at separately, because names use them."""
    if script == "Hangul":  # Korean explains words with Chinese characters in brackets.
        translated = re.sub(r"[(（\[][\u3400-\u9fff\uf900-\ufaff]+[)）\]]", "", translated)
    if re.search(r"\b(?:Greek|Hebrew)\b", english):  # Spurgeon explains words of the Bible.
        translated = re.sub(r"[\u0370-\u03ff\u1f00-\u1fff\u0590-\u05ff]{2,}", "", translated)
    letters = {char for char in set(translated) - set(english) if char > "\u024f" and char.isalpha() and unicodedata.name(char, "").startswith(FOREIGN[script])}
    return re.findall(f"[{''.join(sorted(letters))}]+", translated) if letters else []


def with_gaps(script, english, translated):
    """The translation with ___ for every word that has letters of another alphabet in it ("Е벤езер").

    Some models write those letters again and again, whatever they are told."""
    runs = {char for word in strays(script, english, translated) for char in word}
    if not runs:
        return None
    # Vowel signs are no letters, but belong to them. Without spaces between words, only the letters themselves are cut out.
    part = (lambda char: char in runs or unicodedata.category(char)[0] == "M") if script in DENSE or script in ("Thai", "Lao", "Khmer", "Myanmar") else (
        lambda char: char.isalpha() or unicodedata.category(char)[0] == "M" or char in "-’'")
    out, at = [], 0
    while at < len(translated):
        end = at
        while end < len(translated) and part(translated[end]):
            end += 1
        if end > at:
            word = translated[at:end]
            out.append("___" if runs & set(word) else word)
            at = end
        else:
            out.append(translated[at])
            at += 1
    return "".join(out)


def copied_words(code, english, translated):
    """The English words left in a translation. A title in capitals inside a sentence may stay as it is."""
    title = bool(re.search(r"[a-z]", english))
    return [word for word in ENGLISH.findall(translated) if word.lower() != OWN_WORDS.get(code) and not (title and word.isupper() and word in english)]


def problem(language, english, translated):
    """The same checks as segmentProblem in languages.mjs."""
    if not translated or not translated.strip():
        return "empty"
    if MARKUP.search(translated):
        return "markup"
    if sorted(re.findall(r"\{[a-z]+\}", english)) != sorted(re.findall(r"\{[a-z]+\}", translated)):
        return "placeholder"
    if language.get("code") == "ron":
        if re.search(r"\b(?:Judaea|Judea)\b", english, re.I) and re.search(r"\bjude[țţ]u?(?:lui|l)?\b", translated, re.I) and not re.search(r"\b(?:count(?:y|ies)|districts?)\b", english, re.I):
            return "biblical-name"
        if re.search(r"\bO Lord\b", english, re.I) and re.search(r"\bDomnule\b", translated, re.I):
            return "biblical-address"
    if "=" in translated and "=" not in english:
        return "notes"
    size, script = len(english), language["script"]
    if strays(script, english, translated):
        return "script"
    if size > 200:
        ratio = len(translated) / size
        if ratio < (0.15 if script in DENSE else 0.45) or ratio > 3:
            return "length"
    elif len(translated) > 6 * size + 60 or size > 60 and len(translated) < (0.12 if script in DENSE else 0.4) * size:
        return "length"
    if stuck(english, translated):
        return "repetition"
    if size > 60:
        if script != "Latin":
            native = sum(char.isalpha() and unicodedata.name(char, "").startswith(SCRIPTS[script]) for char in translated)
            if native < 0.65 * sum(char.isalpha() for char in without_names(english, translated)) or native < 0.11 * size:
                return "script"
        else:
            words = re.findall(r"[^\W\d_]+", translated)
            if len(words) > 8 and len(copied_words(language.get("code"), english, translated)) / len(words) > 0.11:
                return "untranslated"
            if any(re.search(rf"\b{word}\b", english) for word in LEFT.findall(translated)):
                return "untranslated"
    return None


def runaway(text, most):
    """Whether a model that is still writing has got stuck: it repeats itself, or wrote more than the checks accept."""
    return len(text) > most or (len(text) > 300 and text.count(text[-60:]) >= 5)


def split_long(text, most=PIECE):
    pieces, current = [], ""
    for sentence in re.split(r"(?<=[.!?;][”’)\]])\s+|(?<=[.!?;])\s+", text):
        if current and len(current) + len(sentence) > most:
            pieces.append(current)
            current = sentence
        else:
            current = f"{current} {sentence}".strip()
    return [*pieces, current] if current else pieces


def join_scraps(segments):
    """Puts a scrap that the scan cut off its sentence ("…so little of" / "it!") back for translating.

    Alone it means nothing, and models write the whole sentence again. Returns the segments and {scrap: the one it went to}."""
    joined, scraps = [], {}
    for segment in segments:
        text = segment["text"]
        # A capital may also begin a line of a hymn, so then only a word or three that end the sentence count ("…trust in" / "Him.”").
        if (joined and len(text) <= 40 and re.match(r"p\d+$", joined[-1]["id"])
                and (re.match(r"[a-z]", text) and re.search(r"[\w,’-]$", joined[-1]["text"])
                     or re.fullmatch(r"[A-Z][\w’-]*(?: [\w’-]+){0,2}[”’]*[.!?][”’]*", text) and re.search(r"[A-Za-z]$", joined[-1]["text"]))):
            scraps[segment["id"]] = joined[-1]["id"]
            before = joined[-1]["text"]
            joined[-1] = {**joined[-1], "text": before + ("" if before.endswith("-") else " ") + text}
        else:
            joined.append(segment)
    return joined, scraps


def cut_scrap(text, english, spaced):
    """Divides a translation again, so that its end stands in the paragraph of the scrap."""
    words = [match.start() for match in re.finditer(r"\S+" if spaced else r"\w", text) if re.search(r"\w", match[0])]
    count = min(len(english.split()) * (1 if spaced else 2), len(words) - 1)
    if count < 1:
        raise ValueError("a sentence could not be divided")
    return text[:words[-count]].rstrip(), text[words[-count]:]


def make_chunks(segments, most=CHUNK):
    """Groups consecutive segments; a long paragraph becomes parts p12~1, p12~2, …"""
    parts = []
    for segment in segments:
        text = segment["text"]
        pieces = split_long(text) if len(text) > PIECE * 1.3 else [text]
        parts += [(segment["id"] if len(pieces) == 1 else f"{segment['id']}~{n + 1}", piece) for n, piece in enumerate(pieces)]
    chunks, size = [[]], 0
    for part in parts:
        if chunks[-1] and (size + len(part[1]) > most or len(chunks[-1]) >= 24):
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


def outdated(origin, code):
    """Whether the site has a newer version of this worker than the one that is running."""
    request = urllib.request.Request(f"{origin.rstrip('/')}/api/translation/worker", headers={
        "Authorization": f"Bearer {code}", "User-Agent": "spurgeon-translator/1"})
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return bool(VERSION) and json.load(response)["version"] != VERSION
    except (OSError, ValueError, KeyError):
        return False


class Refused(Exception):
    def __init__(self, status, message):
        super().__init__(f"{message} ({status})")
        self.status = status


class Model:
    chunk = CHUNK

    def __init__(self, endpoint, name, label, vllm, watch=False):
        self.endpoint, self.name, self.label, self.vllm = endpoint.rstrip("/"), name, label, vllm
        self.watch = watch  # Read along, and stop a model that is stuck. On a processor that saves many minutes.

    def tokens(self, words):
        """The numbers that vLLM gives to these words, or none when it does not say."""
        found = set()
        # Inside a sentence a Latin word has another number, with its space.
        for word in [form for word in words for form in ([word, f" {word}"] if word.isascii() else [word])]:
            request = urllib.request.Request(f"{self.endpoint.removesuffix('/v1')}/tokenize", headers={"Content-Type": "application/json"},
                                             data=json.dumps({"model": self.name, "prompt": word, "add_special_tokens": False}).encode())
            try:
                with urllib.request.urlopen(request, timeout=60) as response:
                    found.update(json.load(response)["tokens"])
            except (OSError, ValueError, KeyError, TypeError):
                pass
        return sorted(found)

    def ask(self, system, user, temperature, limit, most=0, banned=()):
        """`banned` are words of another language that the model wrote before and must not write again."""
        if banned and self.vllm and (tokens := self.tokens(banned)):
            try:
                # The penalty on repeated words is left out, because it pushes the model toward words of other languages.
                return self.send(system, user, temperature, limit, most, {"logit_bias": {str(token): -100 for token in tokens}, "repetition_penalty": 1.0})
            except urllib.error.HTTPError as error:
                if error.code >= 500:
                    raise  # Otherwise this server does not know the setting.
        return self.send(system, user, temperature, limit, most, {})

    def send(self, system, user, temperature, limit, most, extra):
        payload = {"model": self.name, "temperature": temperature, "top_p": 0.8, "max_tokens": limit,
                   "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}]}
        if self.vllm:
            payload.update(top_k=20, repetition_penalty=1.03, chat_template_kwargs={"enable_thinking": False})
        else:
            payload["reasoning_effort"] = "none"
        payload.update(extra)
        if self.watch:
            payload["stream"] = True
        request = urllib.request.Request(f"{self.endpoint}/chat/completions", data=json.dumps(payload).encode(),
                                         headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(request, timeout=1800) as response:
            output = self.follow(response, most) if self.watch else json.load(response)["choices"][0]["message"]["content"] or ""
        return re.sub(r"^.*?</think>", "", output, flags=re.S)

    def follow(self, response, most):
        output = ""
        for line in response:
            if not line.startswith(b"data:"):
                continue
            data = line[5:].strip()
            if data == b"[DONE]":
                return output
            event = json.loads(data)
            if "error" in event:
                raise ConnectionError(f"The model server failed: {event['error']}")
            for choice in event.get("choices", []):
                output += choice.get("delta", {}).get("content") or ""
            if runaway(output, most):
                print(f"  The model got stuck after {len(output)} characters. Trying that text again.", flush=True)
                # Closing the connection stops the model. The segments before the one it was stuck in are kept.
                return output[:max(output.rfind("<<"), 0)]
        raise ConnectionError("The model server closed the connection")


class Gemma:
    """Gemma 4 on Google's servers, through the free tier of the Gemini API. The key comes from GEMINI_API_KEY."""
    chunk = 4800  # Larger parts than elsewhere: more context, and fewer of the day's requests.
    minute = (28, 15000)  # Requests and tokens a minute, a little under the 30 and 16,000 reported for the free tier.

    def __init__(self, key, name="gemma-4-26b-a4b-it", endpoint="https://generativelanguage.googleapis.com/v1beta"):
        self.key, self.url, self.label = key, f"{endpoint.rstrip('/')}/models/{name}", f"google/{name}"
        self.recent, self.until, self.lock = [], 0, threading.Lock()
        self.answered = self.busy = self.told = 0

    def call(self, suffix="", payload=None, timeout=240):
        request = urllib.request.Request(self.url + suffix, data=json.dumps(payload).encode() if payload else None,
                                         headers={"x-goog-api-key": self.key, "Content-Type": "application/json"})
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return json.load(response)

    def check(self):
        """Why Google does not accept the key or the model, or None."""
        try:
            self.call(timeout=60)
        except urllib.error.HTTPError as error:
            if error.code in (400, 401, 403, 404):
                return self.detail(error)[0]
        except OSError:
            pass  # Not reachable now; the requests try again.
        return None

    @staticmethod
    def detail(error):
        """The message of an error, how many seconds to wait, and whether the day's allowance is used up."""
        text = error.read().decode("utf-8", "replace")
        try:
            message = json.loads(text)["error"]["message"]
        except (ValueError, KeyError, TypeError):
            message = text
        delay = re.search(r'"retryDelay":\s*"([\d.]+)s"', text)
        return f"{message[:300]} ({error.code})", float(delay[1]) if delay else 0, bool(re.search(r"PerDay|quota_exceeded", text))

    def wait(self, tokens):
        """Waits until another request fits in the last minute's allowance."""
        while True:
            with self.lock:
                now = time.time()
                self.recent = [(at, size) for at, size in self.recent if now - at < 60]
                room = len(self.recent) < self.minute[0] and (not self.recent or sum(size for _, size in self.recent) + tokens <= self.minute[1])
                if now >= self.until and room:
                    self.recent.append((now, tokens))
                    return
                pause = max(self.until - now, 0 if room else self.recent[0][0] + 60 - now, 0.05)
            time.sleep(min(pause, 30))

    def ask(self, system, user, temperature, limit, most=0, banned=()):
        payload = {"systemInstruction": {"parts": [{"text": system}]}, "contents": [{"role": "user", "parts": [{"text": user}]}],
                   "generationConfig": {"temperature": temperature, "topP": 0.8, "maxOutputTokens": limit, "thinkingConfig": {"thinkingLevel": "minimal"}}}
        failures, until = 0, 0
        while True:
            self.wait((len(system) + len(user)) // 3)  # English has about four characters to a token.
            try:
                reply = self.call(":generateContent", payload)
                break
            except urllib.error.HTTPError as error:
                message, delay, day = self.detail(error)
                if error.code == 429:
                    # The day's allowance comes back at midnight in California. Until then it asks every half hour.
                    with self.lock:
                        if self.until < time.time():
                            self.until = time.time() + (1800 if day else delay + 1 if delay else 20)
                            print("The free allowance for today is used up. Waiting for the next day." if day else
                                  f"Google asked to slow down. Waiting {self.until - time.time():.0f} seconds.", flush=True)
                    continue
                if error.code in (400, 401, 403, 404):
                    raise ConnectionError(f"Google did not accept the request: {message}") from None  # Not the sermon's fault.
            except (OSError, http.client.HTTPException) as error:
                message = str(error)
            # The free servers are often too busy for a while (503), so it keeps trying for an hour.
            failures, until = failures + 1, until or time.time() + 3600
            if time.time() > until:
                raise ConnectionError(f"Google did not answer for an hour: {message}")
            with self.lock:
                self.busy += 1
                if time.time() - self.told >= 300:  # Many requests wait at once, and one message is enough for all.
                    self.told = time.time()
                    print(f"Waiting for Google, not for the site: {message}. Trying again. So far {self.answered} requests were answered and {self.busy} had to be repeated.", flush=True)
            time.sleep(min(60, 4 * 1.5 ** failures) * random.uniform(0.6, 1.2))
        with self.lock:
            self.answered += 1
        parts = ((reply.get("candidates") or [{}])[0].get("content") or {}).get("parts") or []
        return "".join(part.get("text", "") for part in parts if not part.get("thought"))


def parse(output, wanted):
    pieces = MARKER.split(output)
    found = {}
    for name, text in zip(pieces[1::2], pieces[2::2]):
        if name in wanted and name not in found:
            found[name] = text.strip()
    return found


def known_names(language, english):
    """What to tell the model about the names in this text that it is likely to misspell."""
    names = [f"{word} is {own}" for word, own in NAMES.get(language.get("code"), {}).items() if word in english]
    return f"\n\nNames in {language['bible']}: {'; '.join(names)}." if names else ""


def fill_gaps(model, language, english, answer):
    """Asks for only the words that had letters of another alphabet in them, and puts them into the answer.

    Asked for several spellings, a model finds the right letters where it otherwise slips every time. Returns None if that fails."""
    text = with_gaps(language["script"], english, answer)
    # The gaps must be the only fault: a text mostly in another language cannot be mended.
    if not text or text.count("___") > 3 or problem(language, english, text):
        return None
    system, names = f"You are a translator of Christian literature into {language['english']}.", known_names(language, english)
    while "___" in text:
        left, right = text.split("___", 1)
        shown = text.replace("___", "\0", 1).replace("___", "…").replace("\0", "___")
        user = (f"English: {english}\n{language['english']}: {shown}\n\nA word was lost at ___. Reply with five different ways to write the missing {language['english']} text, "
                f"best first, one to a line, in the {language['english']} alphabet only and with nothing else.{names}")
        output = model.ask(system, user, 0.3, 200)
        for line in output.splitlines():
            word = re.sub(r"^\s*(?:\d+[.)]|[-*•])\s+", "", line).strip(" \t\"“”«»„.,;")
            if word and len(word) <= 40 and not re.search(r"[_<>]", word) and any(map(str.isalpha, word)) and not strays(language["script"], english, word):
                if language["script"] == "Latin" or not re.search(r"[A-Za-z]", word):
                    # Some answers repeat the text beside the gap.
                    word = word[max((n for n in range(1, len(word)) if left.endswith(word[:n])), default=0):] if language.get("code") in UNSPACED else word
                    text = left + word + right
                    break
        else:
            return None
    # The word was chosen by itself, so the sentence may not agree with it.
    user = (f"English: {english}\n{language['english']}: {text}\n\nProofread this translation. Correct wrong grammar, doubled or needless words and misspelt names, and change nothing else. "
            f"Reply with only the complete corrected {language['english']} text.{names}")
    fixed = model.ask(system, user, 0.2, min(3000, 200 + len(text) * 2)).strip()
    return fixed if not problem(language, english, fixed) and 0.7 < len(fixed) / len(text) < 1.3 else None


def translate_chunk(model, language, title, chunk, before, cancelled):
    interface = chunk[0][0].startswith("s") and chunk[0][0][1:].isdigit()
    system = (INTERFACE if interface else SYSTEM).format(**language)
    romanian = language.get("code") == "ron" and not interface
    if romanian:
        system += "\n\n" + ROMANIAN_STYLE
    joiner = "" if language.get("code") in UNSPACED else " "
    result, last, rejected = {}, "no output", None
    refused, banned = {}, {}  # By segment: why its last answer was refused, and words of another language in its answers.

    def ask(group, context, attempt):
        """Asks for these segments and returns the answers that pass the checks."""
        nonlocal last, rejected
        text = "\n".join(f"<<{name}>>\n{english}" for name, english in group)
        size = sum(len(english) for _, english in group)
        intro = "" if interface else f"Sermon: {title}\n"
        if context and not interface and attempt < 3:  # Some models translate this instead, so the last tries go without.
            intro += f"The preceding English, for context only (do not translate it): …{context[-300:]}\n"
        user = f"{intro}\nTranslate into {language['english']}:\n\n{text}"
        user += known_names(language, text)
        hints = [f"Your last translation was refused because {hint}." for hint in dict.fromkeys(HINTS[refused[name]] for name, _ in group if refused.get(name) in HINTS)]
        words = list(dict.fromkeys(word for name, _ in group for word in banned.get(name, [])))[:12]
        if words:
            hints.append(f"Words that are not {{english}} slipped into an earlier translation: {', '.join(words)}. Use {{english}} words there, and write only the translation, without notes.")
        if hints:
            user += "\n\n" + "\n".join(hints).format(**language)
        # The most that problem() accepts, with room for the markers.
        most = 200 + sum(30 + max(3 * len(english), 6 * min(len(english), 200) + 60) for _, english in group)
        output = model.ask(system, user, 0.2 + 0.15 * attempt, min(6000, 200 + 24 * len(group) + size * 2), most, **({"banned": words} if words else {}))
        answers = parse(output, {name for name, _ in group})
        if len(group) == 1 and not answers and "<<" not in output:
            answers = {group[0][0]: output.strip()}  # The model dropped the only marker.
        good = {}
        for name, english in group:
            answer = answers.get(name)
            reason = problem(language, english, answer)
            if reason == "script" and attempt >= 2:
                mended = fill_gaps(model, language, english, answer)
                if mended:
                    answer, reason = mended, None
            refused[name] = reason
            if reason:
                last = f"{name}: {reason}"
                rejected = {"id": name, "text": (answer or output)[:4000]}
                if reason == "script":  # A whole answer in another language is no list of words to avoid.
                    banned.setdefault(name, []).extend(word for word in strays(language["script"], english, answer) if len(word) <= 12)
                elif reason == "untranslated":
                    banned.setdefault(name, []).extend(LEFT.findall(answer))
            else:
                good[name] = answer
        return good

    pieces = {}  # By segment: its sentences in small groups, and the translations of those that passed.
    for attempt in range(5):
        if cancelled.is_set():
            raise RuntimeError("cancelled")
        waiting = [(name, text) for name, text in chunk if name not in result]
        if not waiting:
            break
        if attempt < 2:
            result.update(ask(waiting, before, attempt))
            continue
        # After two tries, whatever is left goes one segment at a time, and a long one a few sentences at a time.
        # A model slips at the same place of a long paragraph again and again, and what passed is kept.
        for name, english in waiting:
            parts, done = pieces.setdefault(name, ([english] if interface else split_long(english, 400), {}))
            for index, part in enumerate(parts):
                if index not in done:
                    good = ask([(name, part)], " ".join(parts[:index]) or before, attempt)
                    if good:
                        done[index] = good[name]
            if len(done) == len(parts):
                whole = joiner.join(done[index] for index in range(len(parts)))
                reason = problem(language, english, whole)
                if reason:
                    last, rejected = f"{name}: {reason}", {"id": name, "text": whole[:4000]}
                    done.clear()
                else:
                    result[name] = whole
    missing = [name for name, _ in chunk if name not in result]
    if missing:
        error = ValueError(f"{len(missing)} segments failed the checks; last {last}")
        error.rejected, error.partly = rejected, bool(result)
        raise error
    if romanian:
        # Compare the draft against its English source, including errors that length and script checks cannot see.
        review = ("You are a native Romanian editor of Protestant Christian literature. Compare each draft with its English source. "
                  "Correct every mistranslation, omitted meaning, biblical name, grammatical error and unnatural expression. "
                  "Keep the full meaning and voice of the English. Return every marker such as <<p12>>, each followed by only the corrected Romanian text. "
                  "Never repeat the English or write labels.\n\n"
                  + ROMANIAN_STYLE)
        proofread = {}
        for attempt in range(3):
            waiting = [(name, english) for name, english in chunk if name not in proofread]
            # What is left after two tries goes one paragraph at a time. What passed is kept.
            for group in ([[pair] for pair in waiting] if attempt == 2 else [waiting] if waiting else []):
                if cancelled.is_set():
                    raise RuntimeError("cancelled")
                # The English stands apart: with a pair under each marker, Gemma answered with the pair, English and all.
                pairs = ("English source:\n\n" + "\n\n".join(f"[{name}] {english}" for name, english in group)
                         + "\n\nRomanian draft to correct:\n\n" + "\n\n".join(f"<<{name}>>\n{result[name]}" for name, _ in group))
                size = sum(len(result[name]) for name, _ in group)
                output = model.ask(review, f"Sermon: {title}\n\n{pairs}", 0.2 + 0.15 * attempt, min(6000, 200 + 24 * len(group) + size * 2), 200 + 30 * len(group) + size * 3)
                corrected = {name: re.split(r"\bRomanian(?: draft)?(?: to correct)?:\s*", text)[-1].strip() for name, text in parse(output, {name for name, _ in group}).items()}
                proofread.update((name, corrected[name]) for name, english in group if not problem(language, english, corrected.get(name)))
        # A draft passed all the checks too, so a paragraph or two that could not be proofread do not cost the whole sermon.
        if sum(len(english) for name, english in chunk if name in proofread) * 2 < sum(len(english) for _, english in chunk):
            error = ValueError("Romanian proofreading did not return a complete valid translation")
            error.partly = True
            raise error
        result.update(proofread)
    return result


class Worker:
    def __init__(self, site, model, languages, jobs, requests, limit):
        self.site, self.model, self.languages, self.jobs = site, model, languages, jobs
        self.pool = ThreadPoolExecutor(requests)
        self.slow = requests == 1  # A sermon takes long enough to report on its parts.
        self.leases, self.lock = {}, threading.Lock()
        self.stopping = threading.Event()
        self.left = limit
        self.done = self.failures = self.status = 0
        self.started = time.time()
        self.reason, self.told = None, 0

    def waiting(self, reason):
        """Says why the site has no sermon for this worker: once, and again every ten minutes while it lasts."""
        with self.lock:
            if reason != self.reason or time.time() - self.told >= 600:
                self.reason, self.told = reason, time.time()
                print(f"Waiting for the site: {reason} Asking again every 30 seconds.", flush=True)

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
                self.stop(GIVE_UP, "The worker code is no longer valid. Get the current one from the website.")
                held = set()
            except OSError:
                continue
            for lease, cancelled in leases.items():
                if lease not in held:
                    cancelled.set()

    def translate(self, job, language, cancelled):
        segments, scraps = join_scraps(job["segments"])
        chunks = make_chunks(segments, self.model.chunk)
        tails = [""] + [chunk[-1][1] for chunk in chunks]
        futures = [self.pool.submit(translate_chunk, self.model, language, job["title"], chunk, tails[index], cancelled)
                   for index, chunk in enumerate(chunks)]
        parts, failure = {}, None
        if self.slow:
            print(f"{language['english']}: {job['title']} · {len(futures)} parts", flush=True)
        for number, future in enumerate(futures, 1):
            try:
                parts.update(future.result())
                if self.slow:
                    print(f"  part {number} of {len(futures)} · {time.strftime('%H:%M')}", flush=True)
            except Exception as error:  # Let the other requests finish or stop before giving the job back.
                failure = failure or error
                cancelled.set()
        if failure:
            failure.partly = bool(parts) or getattr(failure, "partly", False)
            raise failure
        joiner = "" if language["code"] in UNSPACED else " "
        result = {}
        for name, text in parts.items():
            result.setdefault(name.split("~")[0], []).append((int(name.partition("~")[2] or 0), text))
        result = {name: joiner.join(text for _, text in sorted(pieces)) for name, pieces in result.items()}
        english = {segment["id"]: segment["text"] for segment in job["segments"]}
        for scrap, home in reversed(scraps.items()):
            result[home], result[scrap] = cut_scrap(result[home], english[scrap], bool(joiner))
        return result

    def loop(self):
        while not self.stopping.is_set():
            with self.lock:
                if self.left == 0:
                    return
                self.left -= 1
            try:
                reply = self.site.post("claim", {"limit": 1, "version": VERSION, "romanianRevision": ROMANIAN_REVISION, **({"languages": self.languages} if self.languages else {})})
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
                self.waiting(reply.get("reason") or "It has no sermon for this worker now.")
                self.stopping.wait(30)
                continue
            job, language = reply["jobs"][0], reply["language"]
            cancelled = threading.Event()
            with self.lock:
                self.leases[job["lease"]] = cancelled
                self.reason = None
            path = f"jobs/{job['lang']}/{job['slug']}"
            began = time.time()
            try:
                segments = self.translate(job, language, cancelled)
                state = self.site.post(f"{path}/complete", {"lease": job["lease"], "model": self.model.label, "segments": segments,
                                                           **({"romanianRevision": ROMANIAN_REVISION} if job["lang"] == "ron" and job["slug"] != "site-interface" else {})})["state"]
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
                    # A model that translates most of a sermon works. A few difficult sermons in a row must not stop it.
                    # A repair is only the paragraph that was difficult before.
                    self.failures += 0.25 if isinstance(error, ValueError) and (getattr(error, "partly", False) or job.get("repair")) else 1
                    failures = self.failures
                # A model failure counts against the sermon. A lost connection, a stopped worker or a site in trouble (5xx) does not.
                try:
                    self.site.post(f"{path}/release", {"lease": job["lease"], **({"reason": str(error), "rejected": getattr(error, "rejected", None)} if isinstance(error, ValueError) or isinstance(error, Refused) and error.status < 500 else {})})
                except (Refused, OSError):
                    pass
                if failures >= 6:
                    self.stop(1, "Stopping after too many unsuccessful sermons in a row. Check the messages above.")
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


SAFE = {"VLLM_USE_DEEP_GEMM": "0"}  # DeepGEMM has failed on some GPUs with FP8 models.
# vLLM 0.35 has no FlashAttention built for the Blackwell cards with SM 12 (https://github.com/vllm-project/vllm/issues/67177).
# The driver has to compile it, and drivers older than CUDA 13.2, such as Colab's, refuse. Triton does without it.
TRITON = ["--attention-backend", "TRITON_ATTN"]
BLACKWELL = re.compile(r"Blackwell|RTX 50\d\d|GB10", re.I)


def plan(name, memory):
    """Sermons at once, requests at once and the ways to start a model on this GPU with this many GiB.

    Each way is a model, its vLLM options and extra environment. The next one is tried when one fails.
    """
    usual = TRITON if BLACKWELL.search(name) else []
    # The T4 has no bfloat16.
    small = [("Qwen/Qwen3-14B-AWQ", ["--dtype", "half", "--enable-prefix-caching", "--gpu-memory-utilization", "0.92", *usual], {}),
             ("Qwen/Qwen3-14B-AWQ", ["--dtype", "half", "--enforce-eager", "--gpu-memory-utilization", "0.85", *TRITON], SAFE)]
    if memory >= 38:
        # As in https://recipes.vllm.ai/Qwen/Qwen3.8-27B. Prefix caching would not help: this model
        # caches in blocks longer than the instructions that the requests share.
        text = ["--language-model-only", "--gpu-memory-utilization", "0.90", *usual]
        careful = ["--language-model-only", "--gpu-memory-utilization", "0.85", "--enforce-eager", "--no-enable-prefix-caching", *TRITON]
        ways = [("Qwen/Qwen3.8-27B-FP8", text, {}), ("Qwen/Qwen3.8-27B-FP8", careful, SAFE)]
        if memory >= 80:
            ways.append(("Qwen/Qwen3.8-27B", careful, SAFE))  # The same model without FP8.
        return 6, 32, ways + small
    if memory >= 22:
        return 5, 32, small
    if memory >= 14:
        return 3, 12, small
    print("This GPU has less than 14 GB of memory, which is too little for the translation model.", flush=True)
    raise SystemExit(GIVE_UP)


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


def running(pid):
    """Whether this is a model server that has not ended. The number may belong to another program by now."""
    if os.name == "nt":
        return "llama-server" in program(pid)
    try:
        command = Path(f"/proc/{pid}/cmdline").read_text()  # Empty for a process that has ended.
    except OSError:
        return False
    return "vllm" in command or "llama-server" in command


FAULT = re.compile(r"^(?:[\w.]*(?:Error|Exception|Interrupt)\b(?::|$)|Fatal Python error|Segmentation fault|Killed\b|terminate called)")
PREFIX = re.compile(r"^(?:\([^)]*pid=\d+\)\s*)?(?:(?:ERROR|CRITICAL) [\d-]+ [\d:.]+ \[[^\]]*\]\s?)?")


def explain(log):
    """The part of a model server's log that says why it failed. vLLM's last lines only repeat that it did."""
    try:
        lines = [PREFIX.sub("", line.rstrip()) for line in Path(log).read_text(errors="replace").splitlines()]
    except OSError:
        return "The model server left no log."
    faults = [number for number, line in enumerate(lines) if FAULT.match(line.strip()) and "See root cause above" not in line]
    if not faults:
        return "\n".join(lines[-60:])
    first = faults[0]
    shown = lines[max(0, first - 24):first + 6]
    others = dict.fromkeys(lines[number].strip() for number in faults[1:] if lines[number].strip() not in shown)
    return "\n".join([*shown, *list(others)[:5]])


def end(pid):
    """Stop a server and wait until it has gone."""
    if running(pid):
        os.kill(pid, signal.SIGTERM)
    for _ in range(60):
        if not running(pid):
            return
        time.sleep(1)


def settle(index, before):
    """Wait until the GPU has the memory of a stopped server back."""
    for _ in range(30):
        if used(index) <= before + 1024:
            return
        time.sleep(2)


def used(index):
    try:
        return int(subprocess.run(["nvidia-smi", f"--id={index}", "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
                                  capture_output=True, text=True, check=True).stdout)
    except (OSError, ValueError, subprocess.CalledProcessError):
        return 0


def ready(port, alive):
    """Wait for a server to load its model. False means that it ended or took more than half an hour."""
    for _ in range(360):
        if not alive():
            return False
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=5):
                return True
        except OSError:
            time.sleep(5)
    return False


def serve(python, index, outdated=lambda: False):
    """Start vLLM, or use the server an earlier version of this worker left running.

    outdated tells whether the site has a newer worker, which is worth more than another attempt.
    """
    name, memory = next((name, memory) for number, name, memory in gpus() if number == index)
    jobs, requests, ways = plan(name, memory)
    port = 8100 + index
    commands = [[python, "-m", "vllm.entrypoints.openai.api_server", "--model", model, "--host", "127.0.0.1", "--port", str(port),
                 "--max-model-len", "8192", "--max-num-seqs", str(requests), *options] for model, options, _ in ways]
    record = Path(f"server-{index}.json")
    try:
        known = json.loads(record.read_text())
    except (OSError, ValueError):
        known = {"pid": 0}
    connect = lambda way: (Model(f"http://127.0.0.1:{port}/v1", ways[way][0], ways[way][0], True), jobs, requests)
    order = list(range(len(ways)))
    if known.get("commands") == commands:
        way = known["way"]
        if running(known["pid"]) and ready(port, lambda: running(known["pid"])):
            print(f"GPU {index}: ready.", flush=True)
            return connect(way)
        order = order[way:] + order[:way]  # Begin with the one that worked before.
    end(known["pid"])
    # Colab's own Python settings must not reach vLLM's environment.
    clean = {key: value for key, value in os.environ.items() if key not in ("PYTHONPATH", "PYTHONHOME", "MPLBACKEND", "OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS")}
    before = used(index)
    for turn, way in enumerate(order):
        if turn and outdated():
            print("The site has a newer version of the worker. Changing to it.", flush=True)
            raise SystemExit(UPDATE)
        model, _, extra = ways[way]
        log = f"vllm-{index}-{way + 1}.log"
        print(f"GPU {index} ({name}, {memory:.0f} GB): loading {model}{f', attempt {turn + 1} of {len(order)}' if turn else ''}. "
              "The first time downloads the model and takes several minutes.", flush=True)
        with open(log, "w") as output:
            process = subprocess.Popen(commands[way], stdout=output, stderr=subprocess.STDOUT, env={**clean, **extra, "CUDA_VISIBLE_DEVICES": str(index)})
        record.write_text(json.dumps({"pid": process.pid, "way": way, "commands": commands}))
        if ready(port, lambda: process.poll() is None):
            print(f"GPU {index}: ready.", flush=True)
            return connect(way)
        status = process.poll()
        if status is None:
            process.terminate()
            try:
                process.wait(60)
            except subprocess.TimeoutExpired:
                process.kill()
        record.unlink(missing_ok=True)
        print(f"\n── {model} did not start on GPU {index} ({'no answer for 30 minutes' if status is None else f'exit status {status}'}). The cause: ──\n"
              f"{explain(log)}\n── Full log: {Path(log).resolve()} ──\n", flush=True)
        settle(index, before)
    raise SystemExit(f"No model started on GPU {index}. The causes are above.")


LLAMA = "b13368"  # The llama.cpp build of the stable release v1.2.0, with the checksums from its release page.
LLAMA_BUILDS = {
    ("Windows", "x64"): ("win-cpu-x64.zip", 27446602, "6ddc1b22f4d41c191097cb1474e6ccc64d76f006c2b178cb04c61e64cddc103f"),
    ("Windows", "arm64"): ("win-cpu-arm64.zip", 15285060, "657c75770f99e64ad1be8714244af0889e68fa77cb12fc080867e497286c7598"),
    ("Linux", "x64"): ("ubuntu-x64.tar.gz", 24501903, "20bc773e5520fd593df1cd7f51d9845f4b7e565296fbda940db739727358ba83"),
    ("Linux", "arm64"): ("ubuntu-arm64.tar.gz", 19904357, "d8d87879ea308f4f3e6bfcd2ed2b913e39da20d1da890958607be6aa51494580"),
}
# The best model first: its name, the free memory it needs in GiB, and its files with their size and SHA-256.
# Only 3 of Qwen4's 35 billion parameters work on each word, which suits a processor. Its second file is a
# table that llama.cpp reads from the disk as needed, so it does not count towards the memory.
CPU_MODELS = [
    ("unsloth/Qwen4-35B-A3B-GGUF:UD-IQ4_XS", 21.5, "https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF/resolve/3260a77d6f04ad2a5b227b1915b6a1d148140fad/UD-IQ4_XS/", [
        ("Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf", 20516282464, "9ac1d6d207656af457571f7acd06896f0af1a71c40cd14ea1c99d2c1d2bd1832"),
        ("Qwen4-35B-A3B-UD-IQ4_XS-00002-of-00002.gguf", 11520258240, "419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4")]),
    ("unsloth/gemma-4-12B-it-qat-GGUF:UD-Q4_K_XL", 8, "https://huggingface.co/unsloth/gemma-4-12B-it-qat-GGUF/resolve/980b060c40a8539ac159e0501a3e0f66a6365af3/", [
        ("gemma-4-12B-it-qat-UD-Q4_K_XL.gguf", 6716356800, "90fd44e29e0d7cffeb0fd00dc73cfdab9ed0b0e95306ecf7821ea634c940c370")]),
]
CPU_PORT = 8099


def free_memory():
    """Memory that programs could still use, in GiB."""
    if os.name == "nt":
        import ctypes

        class Status(ctypes.Structure):
            _fields_ = [("length", ctypes.c_ulong), ("load", ctypes.c_ulong), *((name, ctypes.c_ulonglong) for name in (
                "total", "free", "total_page", "free_page", "total_virtual", "free_virtual", "free_extended"))]
        status = Status(length=ctypes.sizeof(Status))
        ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status))
        return status.free / 2**30
    return int(re.search(r"MemAvailable:\s+(\d+)", Path("/proc/meminfo").read_text())[1]) / 2**20


def fetch(url, path, size, digest):
    """Download a file, going on where an interrupted download stopped, and check it."""
    if path.exists():
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    part, failures, shown = path.with_name(path.name + ".part"), 0, time.time()
    print(f"Downloading {path.name} ({size / 1e9:.1f} GB).", flush=True)
    while True:
        have = part.stat().st_size if part.exists() else 0
        if have == size:
            print(f"Checking {path.name}.", flush=True)
            check = hashlib.sha256()
            with open(part, "rb") as content:
                while block := content.read(1 << 22):
                    check.update(block)
            if check.hexdigest() == digest:
                part.replace(path)
                return
            reason = "it arrived damaged"
        else:
            reason = "the connection ended"
        if have >= size:
            part.unlink()
            have = 0
        began = have
        if have or reason != "the connection ended":
            print(f"Downloading {path.name} from {100 * have // size}% on.", flush=True)
        try:
            request = urllib.request.Request(url, headers={"User-Agent": "spurgeon-translator/1", **({"Range": f"bytes={have}-"} if have else {})})
            with urllib.request.urlopen(request, timeout=60) as response:
                if have and response.status != 206:
                    have = 0
                with open(part, "ab" if have else "wb") as output:
                    while block := response.read(1 << 20):
                        output.write(block)
                        have += len(block)
                        if time.time() - shown > 30:
                            shown = time.time()
                            print(f"  {100 * have // size}% of {size / 1e9:.1f} GB", flush=True)
        except (OSError, http.client.HTTPException) as error:
            reason = str(error)
        if have == size:
            continue
        failures = 0 if have > began else failures + 1
        if failures == 8:
            raise SystemExit(f"{path.name} could not be downloaded: {reason}")
        print(f"The download stopped ({reason}). Trying again.", flush=True)
        time.sleep(min(60, 5 * 2 ** failures))


def llama():
    """The llama.cpp server for this computer, downloaded the first time."""
    machine = {"amd64": "x64", "x86_64": "x64", "arm64": "arm64", "aarch64": "arm64"}.get(platform.machine().lower())
    build = LLAMA_BUILDS.get((platform.system(), machine))
    if not build:
        print("Translating on the processor needs 64-bit Windows or Linux.", flush=True)
        raise SystemExit(GIVE_UP)
    name, size, digest = build
    folder = Path(f"llama-{LLAMA}").resolve()
    if not folder.exists():
        archive, unpacked = Path(f"llama-{LLAMA}-{name}"), Path(f"llama-{LLAMA}.new")
        fetch(f"https://github.com/ggml-org/llama.cpp/releases/download/{LLAMA}/llama-{LLAMA}-bin-{name}", archive, size, digest)
        shutil.rmtree(unpacked, ignore_errors=True)
        if name.endswith(".zip"):
            with zipfile.ZipFile(archive) as content:
                content.extractall(unpacked)
        else:
            with tarfile.open(archive) as content:
                content.extractall(unpacked, **({"filter": "data"} if hasattr(tarfile, "data_filter") else {}))
        unpacked.rename(folder)
        archive.unlink()
    return str(next(path for path in folder.rglob("llama-server*") if path.name in ("llama-server", "llama-server.exe")))


def serve_cpu(outdated=lambda: False):
    """Start llama.cpp on the processor, or use the server an earlier version of this worker left running."""
    connect = lambda name: (Model(f"http://127.0.0.1:{CPU_PORT}/v1", name, name, True, watch=True), 1, 1)
    models = Path("models")

    def command(server, files):
        # One request at a time: more would share the same memory bandwidth, and Qwen4 has failed with several.
        return [server, "--model", str(models / files[0][0]), "--host", "127.0.0.1", "--port", str(CPU_PORT), "--ctx-size", "8192", "--parallel", "1",
                "--lazy-mode", "auto", "--reasoning", "off", "--repeat-penalty", "1.03", "--prio", "-1", "--no-ui", "--offline"]
    server, record = llama(), Path("server-cpu.json")
    try:
        known = json.loads(record.read_text())
    except (OSError, ValueError):
        known = {"pid": 0}
    if running(known["pid"]):
        name = next((name for name, _, _, files in CPU_MODELS if known.get("command") == command(server, files)), None)
        if name and ready(CPU_PORT, lambda: running(known["pid"])):
            print("The model is ready.", flush=True)
            return connect(name)
        end(known["pid"])
    memory = free_memory()
    space = lambda files: sum(size for file, size, _ in files if not (models / file).exists()) + 2e9
    fitting = [model for model in CPU_MODELS if model[1] <= memory and space(model[3]) <= shutil.disk_usage(".").free]
    if not fitting:
        name, needed, _, files = CPU_MODELS[-1]
        print(f"The smallest model needs {needed} GB of free memory and {space(files) / 1e9:.0f} GB on the disk. This computer has {memory:.1f} GB "
              f"and {shutil.disk_usage('.').free / 1e9:.0f} GB free. Close other programs, or set SPURGEON_FOLDER to a folder on another disk, and start again.", flush=True)
        raise SystemExit(GIVE_UP)
    if fitting[0] is not CPU_MODELS[0]:
        print(f"{memory:.0f} GB of memory is free. The better model needs {CPU_MODELS[0][1]:.0f} GB and {space(CPU_MODELS[0][3]) / 1e9:.0f} GB on the disk.", flush=True)
    clean = {key: value for key, value in os.environ.items() if key not in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS")}
    for turn, (name, _, source, files) in enumerate(fitting):
        if turn and outdated():
            print("The site has a newer version of the worker. Changing to it.", flush=True)
            raise SystemExit(UPDATE)
        for file, size, digest in files:
            fetch(source + file, models / file, size, digest)
        print(f"Loading {name}. This can take a few minutes.", flush=True)
        log, line = "llama-cpu.log", command(server, files)
        with open(log, "w") as output:
            process = subprocess.Popen(line, stdout=output, stderr=subprocess.STDOUT, env=clean)
        record.write_text(json.dumps({"pid": process.pid, "command": line}))
        if ready(CPU_PORT, lambda: process.poll() is None):
            print("The model is ready. The computer may feel slower while it works.", flush=True)
            return connect(name)
        status = process.poll()
        if status is None:
            process.kill()
        record.unlink(missing_ok=True)
        if status == 0xC0000135:  # Windows did not find a DLL.
            print("Windows is missing the Microsoft Visual C++ Redistributable. Install it from https://aka.ms/vc14/vc_redist.x64.exe and start again.", flush=True)
            raise SystemExit(GIVE_UP)
        print(f"\n── {name} did not start ({'no answer for 30 minutes' if status is None else f'exit status {status}'}). The cause: ──\n"
              f"{explain(log)}\n── Full log: {Path(log).resolve()} ──\n", flush=True)
    raise SystemExit("No model started on this computer. The causes are above.")


def positive(value):
    number = int(value)
    if number < 1:
        raise argparse.ArgumentTypeError("must be 1 or more")
    return number


def main():
    parser = argparse.ArgumentParser(description="Translate Spurgeon's sermons on this computer.")
    parser.add_argument("site")
    parser.add_argument("--gpu", type=int, default=0)
    parser.add_argument("--cpu", action="store_true", help="use the processor instead of a GPU")
    parser.add_argument("--gemini", action="store_true", help="use Gemma 4 on Google's servers, with the free key in GEMINI_API_KEY")
    parser.add_argument("--languages", default="", help="ISO 639-3 codes separated by commas; empty means wherever help is needed")
    parser.add_argument("--endpoint", help="an OpenAI-compatible server that is already running")
    parser.add_argument("--model", help="model name on that server, or another hosted Gemma with --gemini")
    parser.add_argument("--vllm", action="store_true", help="the server at --endpoint is vLLM")
    parser.add_argument("--jobs", type=positive, help="sermons at once with --endpoint (1) or --gemini (3)")
    parser.add_argument("--requests", type=positive, help="requests at once with --endpoint (2) or --gemini (12)")
    parser.add_argument("--limit", type=int, default=-1, help="stop after this many sermons")
    parser.add_argument("--python", default=sys.executable, help="Python that has vLLM installed")
    options = parser.parse_args()
    code = sys.stdin.readline().strip()
    if not re.fullmatch(r"(?:nw|an)_[a-f0-9]{64}", code):
        print("Get a worker code from your signed-in account.", flush=True)
        raise SystemExit(GIVE_UP)
    if options.gemini:
        key = os.environ.get("GEMINI_API_KEY", "").strip()
        model = Gemma(key, **{name: value for name, value in {"name": options.model, "endpoint": options.endpoint}.items() if value})
        reason = model.check() if key else "GEMINI_API_KEY is not set"
        if reason:
            print(f"Gemma cannot be used: {reason}. A free key comes from https://aistudio.google.com/apikey", flush=True)
            raise SystemExit(GIVE_UP)
        jobs, requests = options.jobs or 3, options.requests or 12  # An answer takes a while, so several are needed to use the allowance.
        print(f"Translating with {model.label} on Google's free servers: {jobs} sermons and {requests} requests at once.", flush=True)
    elif options.endpoint:
        model, jobs, requests = Model(options.endpoint, options.model, options.model, options.vllm), options.jobs or 1, options.requests or 2
    elif options.cpu:
        model, jobs, requests = serve_cpu(lambda: outdated(options.site, code))
    else:
        model, jobs, requests = serve(options.python, options.gpu, lambda: outdated(options.site, code))
    languages = [value.strip() for value in options.languages.split(",") if value.strip()]
    worker = Worker(Site(options.site, code), model, languages, jobs, requests, options.limit)
    status = worker.run()
    print(f"Finished {worker.done} sermons{' and changing to a new version' if status == UPDATE else ''}.", flush=True)
    raise SystemExit(status)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        os._exit(130)  # Without waiting for the requests in progress.
