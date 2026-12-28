# Translations

Every sermon is translated from a cleaned English edition into the languages in `languages.mjs` by contributors' GPUs. Text comes first; recordings in other languages can be added to the same layout later.

## How it fits together

| Part | What it does |
| --- | --- |
| `text-clean.mjs`, `text-repairs.json` | Turn an imported transcript into the clean English edition: lost dashes, scanning errors, page footers, spacing, quotation marks, Roman chapter numbers, and a role for each block. The imported files are never changed, because recordings are tied to their exact bytes. |
| `languages.mjs` | The languages, their priority (`wave`), and the checks a translation must pass. |
| `translation-queue.mjs` | Shares out sermons, checks and stores results, and holds new contributors' work for approval. |
| `colab/translator.py`, `colab/spurgeon-translator.ipynb` | The GPU worker and its notebook. |
| `colab/translate.ps1`, `translate.sh`, `translate.py` | The one-line commands for Windows and Linux computers without a GPU. The site serves them at `/translate.ps1` and so on. |
| `colab/launcher.py`, `worker-files.mjs` | Keep the translation and narration workers up to date. |
| `public/i18n.js`, `public/i18n/source.json` | The interface in other languages. `source.json` lists its English strings; the queue translates them before the sermons in each language, and again when the list changes. |
| `scripts/export-texts.mjs`, `scripts/publish_texts.py` | Build and upload the S3 collection. |

Published editions are files: `public/library/texts/<language>/<sermon>.json`. Back up that folder. The queue rebuilds its index from it when the server starts.

## Contributing a GPU

Signed-in people open **Translations** on the site, download the notebook and copy their worker code. The notebook installs vLLM in its own environment and picks a model by GPU memory: Qwen3-14B-AWQ from 14 GB, Qwen3.8-27B-FP8 from 38 GB. If the model does not start, the worker prints the cause and tries safer settings, then the unquantized or the smaller model. `plan` in `colab/translator.py` lists these in order, and the full logs are `spurgeon-translation/vllm-<gpu>-<attempt>.log`.

With your own model server, download `launcher.py` from this repository's `colab` folder into an empty folder and run:

```
python3 launcher.py https://spurgeon.faithcentral.app translation --endpoint http://127.0.0.1:8000/v1 --model Qwen/Qwen3-14B-AWQ --vllm --jobs 4 --requests 24 --languages spa,por
```

Add `--limit 1` for a trial of one sermon.

Each account has one worker code. It does not expire, and **Show my worker code** gives the same commands every time, for any number of computers (up to 500 sermons at once in all; above that a worker waits for its turn). The site stores it readably for that, so treat `data/account.sqlite` and its backups as secret. **Replace my code**, or changing the password, stops every worker of the account and makes a new code. Codes from before December 22, 2026 no longer expire either.

### Windows and Linux computers without a GPU

**Show my worker code** also gives a command for Windows and one for Linux. Each downloads what it needs into `spurgeon-translation` in the person's home folder, a private Python included if the computer has none, and works until Ctrl+C. Deleting that folder removes everything. The model runs in llama.cpp:

| Free memory | Model | Download |
| --- | --- | --- |
| 22 GB | Qwen4-35B-A3B, 4-bit | 32 GB |
| 8 GB | Gemma 4 12B, 4-bit | 7 GB |

`CPU_MODELS` and `LLAMA_BUILDS` in `colab/translator.py` pin the files with their checksums. The Linux build needs glibc 2.35 (Ubuntu 22.04, Debian 12) or later. A processor works on one sermon at a time, at low priority, and takes far longer than a GPU. Add `-Languages spa,por` or `-Folder D:\` on Windows, `languages=spa,por` or `folder=/mnt/big` on Linux.

### Unattended computers

For an administrator of the site, the same page shows the commands under **Background workers**. They contain the administrator's ordinary worker code.

Run the Windows command as SYSTEM, for example from a remote management tool. It works from `cmd` and PowerShell alike, asks nothing, and exits with status 1 if it fails. It installs the scheduled task **Spurgeon Translation** in `C:\ProgramData\spurgeon-translation`, which starts with the computer, checks every hour that it is still running, and does not run on battery. As root, the Linux command installs the systemd service `spurgeon-translation` in `/var/lib/spurgeon-translation`.

- The worker itself runs as `LOCAL SERVICE` (Linux: its own user), not as SYSTEM, and can write only in its `work` folder. It takes its code from the site, so whoever controls the site controls what it runs.
- When too little memory is free it tries again every hour. It does not keep the computer awake.
- The log is `work/worker.log`. Running the command again with a new code updates the installation. `-Remove` (Linux: `remove`) deletes it all.
- Each computer downloads the model once. Start with one or two before a whole building.

### Without an account

`-Anonymous` (Linux: `anonymous`) replaces the worker code, for a person or for unattended computers. Such a computer makes up its own identity, which only keeps its leases apart. Because anyone can do this:

- Its translations always wait for an administrator, who finds them on the Translations page under **Computers without an account**. **Publish these** publishes what is waiting and nothing later.
- Together these computers hold at most 40 sermons, and 1,000 may wait for review; then they pause. The numbers are `maxAnonymous` in `translation-queue.mjs`.
- They do not translate the interface, and their failures do not set a sermon aside for the others.

### Gemma on Google's free servers

The site can translate by itself with Gemma 4 26B through the free tier of the Gemini API. Create a key at https://aistudio.google.com/apikey in a project without billing, add `GEMINI_API_KEY=...` to the site's `.env` and restart the site. Python 3 must be installed on the server. `gemma.mjs` runs the same worker as everyone else, as a computer without an account, so its work waits for review, under **Gemma on this site** on the Translations page. Its messages start with `Gemma:` in the site's log.

- It stays under the reported limits (30 requests and 16,000 tokens a minute), and waits when Google asks it to or the day's allowance is used up.
- Google's free servers are often too busy (503). The worker says so at most every five minutes and keeps trying, and this never counts against a sermon.
- It works on 3 sermons with 12 requests at once. `--jobs 1` and `--requests 8`, for example, change that when `launcher.py` or `translator.py` is started directly. One sermon is about eight requests, so fewer sermons at once hold fewer of the account's 500 places.
- When the site has no sermon for a worker, the worker shows the site's reason, such as the account's limit or no free sermon in the chosen languages.
- `SPURGEON_GEMMA=0` turns it off without removing the key.

Volunteers can do the same on any computer. **Show my worker code** and **Help without an account** both show commands with `-Gemma` (Linux: `gemma`). The person creates their own free key and pastes it when the command asks. It is not stored and goes only to Google; the site never sees it. Setting `GEMINI_API_KEY` on that computer skips the question. It works in an open window until Ctrl+C, beside a processor worker if there is one, and not as a background task.

Each person needs their own key, because Google's limits apply to a project. More people help only as far as Google's free servers have room.

### Colab limits

Google's [Colab FAQ](https://research.google.com/colaboratory/faq.html) lists running distributed computing workers among the activities it restricts on free runtimes, so a free session may be stopped. Paid compute units, Kaggle and your own GPU are the dependable choices.

## Fixing workers while they run

Change `colab/translator.py`, `colab/worker.py`, `scripts/narrate.py` or `colab/launcher.py` and deploy the site. Nothing else is needed:

- A worker sends its version with every claim. The site gives no more sermons to an old version, so each GPU finishes its current sermon and then changes over. While it is idle it asks every 30 seconds.
- The worker code stays in memory, and a loaded translation model stays on the GPU unless the model itself changes. The narration worker loads its model again, which takes about a minute, and drops audio left by the old version.
- Package versions are listed in `launcher.py`. Changing them there installs them on every worker.
- A file that does not parse is refused. If a new version stops with an error before it completes a sermon, that GPU goes back to the last version that worked and waits for the next one. A worker that keeps failing checks for a fix every two minutes instead of ending.
- Only the short loop in the notebooks cannot be changed this way. Notebooks saved before the launcher existed start using it the next time they run.

Whoever can deploy the site can run code on contributors' machines; protect that access.

## Sermons that were set aside

A model gets five tries at a paragraph, and is told why the last one was refused. The last three tries take a long paragraph a few sentences at a time and keep what passed. Words of another alphabet, and English ones such as "every", from its earlier answers are named to it, and vLLM is told not to write them. If such letters are still there in the last three tries, the worker cuts out the word, asks for that word alone, and has the sentence proofread; `NAMES` in `translator.py` lists Bible names that models often misspell. Letters of another alphabet are always refused, except Chinese characters in brackets in Korean and what the English contains itself.

After three failures a sermon is set aside in that language. A sermon that failed before is handed out after the others in its language, also after **Try them again**. A worker stops after six sermons in a row in which nothing passed the checks, or 24 in which only some paragraphs failed. `/api/translation/admin/status` lists these under `failed`, with the reason and, in `rejected`, the paragraph and the text that was refused, which shows whether the model or the check was wrong. The checks are written twice, in `languages.mjs` and `colab/translator.py`; change both. After a fix is deployed, press **Try them again** on the Translations page.

The scan cut some sentences in two ("…so little of" / "it!"). The worker translates such a scrap with its sentence and divides the result again, so paragraph ids stay the same.

## Repairing published sermons

When the checks in `languages.mjs` change, the site compares every published translation with them once, in the background after it starts. Paragraphs that are refused now go into `translation_repair` and are handed out before new sermons, only to administrators and approved contributors. The sermon stays online, and only those paragraphs are replaced, once the new text passes. After three failures a repair is set aside like a sermon, and the old text stays. `repairs` in `/api/translation/admin/status` shows how many are left in each language.

Romanian sermon translations receive a second editing pass against the English, with guidance on Romanian grammar, biblical names, theological vocabulary and natural phrasing. Older machine-translated Romanian editions with matching English source hashes are queued for a complete revision, starting with *A New Song for New Hearts*. They stay available until the revised sermon passes the checks. The edition records its Romanian revision so it is not regenerated again after a restart.

A repair of more than 12 paragraphs is a revision of a whole sermon. At most 12 of those are handed out at once while new sermons are waiting, so they do not hold up the other languages; with nothing new left they may take every worker. Small repairs still go first. Workers that do not announce the current Romanian revision get no Romanian repairs. Romanian proofreading keeps every paragraph that passes, and a sermon fails only when more than half the text of one part could not be proofread.

## Approving contributors

Anyone with an account can send translations, so work from a new contributor waits. An administrator opens **Translations**, reads samples beside the English, and approves or discards. Approval publishes what is waiting and everything that person sends later. Administrators are the accounts in the `narration_admin` table.

## Leaderboard

The Translations page shows everyone how many published translations each account made. `GET /api/translation/leaderboard` gives only the first one or two letters of an address, never the address or the account number. Computers without an account are counted together.

## Publishing to S3

Store the key in an AWS profile (`aws configure --profile helloao`, or `~/.aws/credentials`). Never put it in this repository.

```
node scripts/export-texts.mjs
python3 scripts/publish_texts.py --dry-run
python3 scripts/publish_texts.py --profile helloao --link
```

Run it where the published editions are, which is the production server. `SPURGEON_PUBLIC_DIR` points the export at another `public` folder. Uploading needs `pip install boto3`. Everything goes under `api/c/spurgeon-sermons/languages/`; the existing English files stay as they are, and `--link` adds one `languages` field to the collection's `index.json`.

```
languages/index.json
languages/spa/index.json
languages/spa/volume-01/index.json
languages/spa/volume-01/the-immutability-of-god/transcript.json
languages/spa/volume-01/the-immutability-of-god/<reader>.mp3     later
languages/spa/volume-01/the-immutability-of-god/<reader>.json    later
```
