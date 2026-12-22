# Translations

Every sermon is translated from a cleaned English edition into the languages in `languages.mjs` by contributors' GPUs. Text comes first; recordings in other languages can be added to the same layout later.

## How it fits together

| Part | What it does |
| --- | --- |
| `text-clean.mjs`, `text-repairs.json` | Turn an imported transcript into the clean English edition: lost dashes, scanning errors, page footers, spacing, quotation marks, Roman chapter numbers, and a role for each block. The imported files are never changed, because recordings are tied to their exact bytes. |
| `languages.mjs` | The languages, their priority (`wave`), and the checks a translation must pass. |
| `translation-queue.mjs` | Shares out sermons, checks and stores results, and holds new contributors' work for approval. |
| `colab/translator.py`, `colab/spurgeon-translator.ipynb` | The GPU worker and its notebook. |
| `colab/launcher.py`, `worker-files.mjs` | Keep the translation and narration workers up to date. |
| `public/i18n.js`, `public/i18n/source.json` | The interface in other languages. `source.json` lists its English strings; the queue translates them before the sermons in each language, and again when the list changes. |
| `scripts/export-texts.mjs`, `scripts/publish_texts.py` | Build and upload the S3 collection. |

Published editions are files: `public/library/texts/<language>/<sermon>.json`. Back up that folder. The queue rebuilds its index from it when the server starts.

## Contributing a GPU

Signed-in people open **Translations** on the site, download the notebook and generate a worker code. The notebook installs vLLM in its own environment and picks a model by GPU memory: Qwen3-14B-AWQ from 14 GB, Qwen3.8-27B-FP8 from 38 GB. If the model does not start, the worker prints the cause and tries safer settings, then the unquantized or the smaller model. `plan` in `colab/translator.py` lists these in order, and the full logs are `spurgeon-translation/vllm-<gpu>-<attempt>.log`.

With your own model server, download `launcher.py` from this repository's `colab` folder into an empty folder and run:

```
python3 launcher.py https://spurgeon.faithcentral.app translation --endpoint http://127.0.0.1:8000/v1 --model Qwen/Qwen3-14B-AWQ --vllm --jobs 4 --requests 24 --languages spa,por
```

Add `--limit 1` for a trial of one sermon.

Google's [Colab FAQ](https://research.google.com/colaboratory/faq.html) lists running distributed computing workers among the activities it restricts on free runtimes, so a free session may be stopped. Paid compute units, Kaggle and your own GPU are the dependable choices.

## Fixing workers while they run

Change `colab/translator.py`, `colab/worker.py`, `scripts/narrate.py` or `colab/launcher.py` and deploy the site. Nothing else is needed:

- A worker sends its version with every claim. The site gives no more sermons to an old version, so each GPU finishes its current sermon and then changes over. While it is idle it asks every 30 seconds.
- The worker code stays in memory, and a loaded translation model stays on the GPU unless the model itself changes. The narration worker loads its model again, which takes about a minute, and drops audio left by the old version.
- Package versions are listed in `launcher.py`. Changing them there installs them on every worker.
- A file that does not parse is refused. If a new version stops with an error before it completes a sermon, that GPU goes back to the last version that worked and waits for the next one. A worker that keeps failing checks for a fix every two minutes instead of ending.
- Only the short loop in the notebooks cannot be changed this way. Notebooks saved before the launcher existed start using it the next time they run.

A worker code lasts 48 hours, so a contributor still needs a new one after that. Whoever can deploy the site can run code on contributors' machines; protect that access.

## Approving contributors

Anyone with an account can send translations, so work from a new contributor waits. An administrator opens **Translations**, reads samples beside the English, and approves or discards. Approval publishes what is waiting and everything that person sends later. Administrators are the accounts in the `narration_admin` table.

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
