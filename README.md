# Spurgeon's Sermons

A standalone sermon library with a responsive website, an installable web app, and separate Android and iOS packages. The catalog follows the historical volumes. A timeline uses available preaching dates, and a reader offers source references, notes, progress, favorites, and offline saving.

## Run the website

Use Node 24 or later. From this directory:

```sh
npm ci
npm run import -- --catalog-only
npm run import -- --resume
```

The transcript import takes time. Run the website in another terminal while the import is running:

```sh
npm start
```

Open [the local website](http://127.0.0.1:4175). The server defaults to the loopback interface and stores accounts in this project's `data` directory. `npm test` runs the account isolation, merge, deletion, and idempotency checks against a temporary database. `npm run import -- --resume` skips already saved sermons, retries missing texts, and records any remaining failures in `public/library/import-report.json`.

Run `node scripts/validate-library.mjs` to check catalog coverage, transcript shape, and paragraph anchors. Run `npm run export:library` after importing the complete set to publish the offline EPUB ZIP. It includes all 63 numbered volumes and the supplemental collection. To apply a documented correction to an existing import, run `node scripts/editorial.mjs` and regenerate the EPUBs.

The catalog contains The Sermon Archive's indexed entries, including supplemental material, plus two alternate transcriptions for gaps in the archive. The 63 historical volume records are present. The numbered-issue ledger accounts for issue aliases, recovered texts, and documented proceedings and guest contributions. Its edition-by-edition and letter-suffix audit and transcription review are still open in the [development roadmap](ROADMAP.md). `node scripts/chronology.mjs` uses surviving heading text to distinguish published dates from preaching dates and retains the source catalog as date evidence where needed.

## Android and iOS

The `android` and `ios` directories are Capacitor native projects. A build bundles the catalog snapshot and a small set of imported sample sermons for the first offline launch. Other texts and cloud account sync are served by the website origin. Set `SPURGEON_API_ORIGIN` to that public HTTPS origin when building a connected mobile app.

Set `SPURGEON_BUNDLE_OFFLINE_LIBRARY=1` to bundle all locally acquired sermon texts. App builds can also include the initial narration preview when it has been rendered. Downloaded full recordings are stored on the device individually.

```sh
npm run build
npx cap sync
npx cap open android
```

Android uses an API 36 SDK and a compatible JDK. Build a debug APK with `gradlew assembleDebug` in `android` or use Android Studio. Open the iOS project with `npx cap open ios` on a Mac with Xcode. Store distribution requires mobile signing, end-to-end device testing, and a public service origin.

## Host the website

Deploy the included Dockerfile behind an HTTPS reverse proxy. Set `SPURGEON_ORIGIN` to the external HTTPS origin so the server issues secure cookies and checks the site origin. Persist `/app/data`, `/app/public/library`, `/app/public/audio`, and `/app/public/exports` between deployments. The container runs as an unprivileged user. Give it read/write access to these mounts. Keep a backup of the SQLite account database and audio masters. `GET /api/catalog-status` exposes the current transcript and MP3 counts.

For local development `HOST` and `PORT` may be overridden. Readers can export their activity and delete their account from the account dialog. Public launch still needs a hosting destination, backups, production account recovery, and real-device verification. The local preview and debug Android build are development releases.

## Produce an original narration

Use Python 3.12 in an app-specific environment. Install the appropriate PyTorch build for the rendering machine, followed by `pip install -r requirements-audio.txt`. The renderer defaults to CUDA when available. CPU mode works for auditions but takes substantially longer. Set `HF_HOME` if the model cache needs its own disk location.

```sh
python scripts/narrate.py --excerpt 2 preach-the-gospel
python scripts/narrate.py preach-the-gospel
python scripts/narrate.py --volume 1 --dry-run
python scripts/narrate.py --volume 1 --batch-size 4
```

`python scripts/narrate.py --all --stream-drafts` runs the complete Spurgeon narration queue in volume order. It resumes cached Qwen segments, skips current recordings already available, and adds each finished full sermon to the in-app player as a draft while it awaits editorial review. The queue retains its draft audio and stops with less than 12 GiB free to preserve room for the current render. The mobile debug package includes the two initial full recordings. A connected mobile build retrieves newly available recordings from the website as they finish.

The local Library page updates its narration status every 15 seconds. It counts complete playable recordings and shows the current sermon's saved segments. The remaining-time estimate uses recent segment timings and the word counts of sermons still in the queue.

### Distribute narration across render hosts

Give each host the same catalog snapshot in the same order and a copy of the existing `.work/narration/narrator-reference.wav`. Use the website's `public/audio` directory as the common publication destination through an existing authenticated file share. Share only the catalog, reference WAV, and audio output needed by workers. The account database stays on the website host.

```powershell
python scripts/narrate.py --all --shard 1/3 --stream-drafts --library-dir D:/Spurgeon/library --reference D:/Spurgeon/narrator-reference.wav --work-dir D:/Spurgeon/checkpoints --audio-dir '//render-share/spurgeon-audio'
```

Assign `1/3`, `2/3`, and `3/3` once each, and pause any unsharded render before starting these workers. Run with `--dry-run` to check each assignment. Keep the catalog and shard count fixed during the run so assignments stay stable. Each worker keeps its checkpoints on local disk and skips recordings already published from the same source and reference. Use the same command after a worker restarts. The website serves completed recordings and counts them in one progress bar as soon as they publish. The active-sermon and ETA details currently cover the local worker only.

The renderer designs a voice with Qwen3-TTS VoiceDesign 1.7B and uses that same synthetic reference with Qwen3-TTS Base 1.7B for the readings. It caches wave files per segment, records hashes and timing anchors, and assembles a normalized MP3 with source and narration credits. Run the same command to resume an interrupted render. Audition the preview before generating a whole volume. Review a completed draft against the generated script, including its pronunciation, paragraph breaks, and any skipped or repeated text.

`python scripts/review_audio.py path/to/sermon.json` transcribes the generated segments and reports likely text mismatches and technical defects. Read the report and listen to the flagged segments before approving a recording. Differences in punctuation and spoken numbers can generate false positives.

Use `--from-report previous.json --model distil-large-v3 --output second-review.json` for an independent pass over the flagged segments. `python scripts/narrate.py --repair path/to/sermon.json --segments 38 40` produces a separate draft using alternate short-phrase takes for the selected segments. It keeps the other takes and their source paragraph anchors. `--take 2` generates another deterministic attempt.

Approve a reviewed full sermon by passing the specific manifest file printed by the renderer:

```sh
python scripts/narrate.py --approve path/to/sermon.json
```

Publishing validates the source text and audio hashes and keeps excerpt previews out of the published library. App-produced recordings are credited as AI narration inspired by accounts of Spurgeon's preaching and dedicated under [CC0](https://creativecommons.org/publicdomain/zero/1.0/) to the extent applicable.

## Content sources

- Text and index data come from [The Sermon Archive](https://thesermonarchive.org/data/), which identifies the text as public domain and publishes its metadata under CC0. Individual sermon records preserve attribution and source links.
- The historical photograph on the library page comes from the National Library of Wales Portrait Archive. [Wikimedia Commons source and rights record](https://commons.wikimedia.org/wiki/File:Portrait_of_Rev_C._H._Spurgeon_(4671162)_(cropped).jpg)
- Narration uses the Apache 2.0-licensed [Qwen3-TTS model family](https://github.com/QwenLM/Qwen3-TTS). The narrator reference is synthetically generated for this project.
