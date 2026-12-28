# Spurgeon's Sermons

This project translates and narrates every published sermon of C. H. Spurgeon for the public domain.

A listening library for every published sermon of C. H. Spurgeon, with a responsive website, an installable web app and an Android app. Every sermon has a full narration and its transcript. Listeners can browse by volume, Scripture or year, search the full text, and follow along with the reading. They can also save sermons, mark them finished, keep timestamped notes, build an Up Next queue, set the speed and a sleep timer, and download sermons for offline listening. Progress is saved to the second. A free account syncs it across devices.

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

Open [the local website](http://127.0.0.1:4175). The server defaults to the loopback interface and stores accounts in this project's `data` directory. `npm test` runs the account, sync, password-change and deletion checks against a temporary database. `npm run import -- --resume` skips already saved sermons, retries missing texts, and records any remaining failures in `public/library/import-report.json`.

Run `node scripts/validate-library.mjs` to check catalog coverage, transcript shape, and paragraph anchors. Run `npm run export:library` after importing the complete set to publish the offline EPUB ZIP. It includes all 63 numbered volumes and the supplemental collection. To apply a documented correction to an existing import, run `node scripts/editorial.mjs` and regenerate the EPUBs.

The catalog contains The Sermon Archive's indexed entries, including supplemental material, plus two alternate transcriptions for gaps in the archive. The 63 historical volume records are present. The numbered-issue ledger accounts for issue aliases, recovered texts, and documented proceedings and guest contributions. Its edition-by-edition and letter-suffix audit and transcription review are still open in the [development roadmap](ROADMAP.md). `node scripts/chronology.mjs` uses surviving heading text to distinguish published dates from preaching dates and retains the source catalog as date evidence where needed.

## Android and iOS

The `android` and `ios` directories are Capacitor native projects. A build bundles the app shell and catalog. Sermon texts and audio stream from the website origin, which defaults to `https://spurgeon.faithcentral.app`; set `SPURGEON_API_ORIGIN` to use another. The app signs in with a bearer token rather than cookies. Lock-screen controls and background playback come from `@capgo/capacitor-media-session`. Set `SPURGEON_BUNDLE_OFFLINE_LIBRARY=1` to bundle every local sermon text.

```sh
npm run build
npx cap sync android
cd android && ./gradlew assembleDebug
```

Android targets API 36 and needs JDK 21. See [docs/PLAY_STORE.md](docs/PLAY_STORE.md) for release signing, `bundleRelease` and the Google Play closed test. The store copy and graphics are in [`store/`](store). Open the iOS project with `npx cap open ios` on a Mac with Xcode.

## Host the website

Deploy the included Dockerfile, or run `scripts/start.sh`, behind an HTTPS reverse proxy. Set `SPURGEON_ORIGIN` to the external HTTPS origin so the server issues secure cookies and checks the site origin. Set `SPURGEON_TRUST_PROXY=1` when the proxy sets `X-Forwarded-For`, so sign-in rate limits apply per listener. Persist `/app/data`, `/app/public/library`, `/app/public/audio` and `/app/public/exports` between deployments, and back up the SQLite account database and the audio.

`GET /api/catalog-status` reports the transcript and MP3 counts. `GET /api/audio-index` lists each recording's length for the apps. Passwords need at least 8 characters and are stored as scrypt hashes. Listeners can change their password, export their activity and delete their account from the Account page. The public privacy policy is at `/privacy` and the account-deletion instructions are at `/delete-account`.

## Contribute narration with Colab

On the website, sign in and open **Account → Contribute GPU time**. Download the notebook, open it in Colab, select a GPU, and run the code cell. Copy the worker code from your account and paste it into the hidden notebook prompt. The same code can be used in multiple Colab runtimes and does not expire. Revoke it from your account to release its current jobs. Running workers pick up changes to the worker scripts after their current sermon; see [Fixing workers while they run](docs/TRANSLATIONS.md#fixing-workers-while-they-run).

Each GPU claims one sermon, renews its lease while rendering with Qwen, and sends the recording and paragraph timings for review. An interrupted job becomes available when its lease expires. Contributor recordings are stored outside the public website until reviewed.

The web server uses the collection’s synthetic narrator WAV at `.work/narration/narrator-reference.wav`. Set `SPURGEON_NARRATION_REFERENCE` to its location when provisioning the site, including a read-only mount when running in Docker. Set `SPURGEON_ORIGIN` or `SPURGEON_NARRATION_ORIGIN` to the public HTTPS website URL so the notebook connects to the correct host.

On the host, `node scripts/review-narration.mjs list` shows pending submissions and their MP3 paths. After listening, run `node scripts/review-narration.mjs approve <slug>` to publish a reviewed recording or `node scripts/review-narration.mjs reject <slug>` to return the sermon to the queue.

The live narration monitor is at `/admin`. It shows worker heartbeats, rendering progress, upload bytes, and recordings awaiting review. A heartbeat is marked overdue after three minutes, and abandoned jobs return to the queue when their 12-minute lease expires. On the host, use `node scripts/review-narration.mjs grant-monitor <account-email>` to grant monitor access to an existing account, or `revoke-monitor <account-email>` to remove it.

## Languages

Sermon texts and the interface are translated by contributors’ GPUs and shown in the language a reader chooses. [docs/TRANSLATIONS.md](docs/TRANSLATIONS.md) covers contributing, approving contributors, and publishing the texts to S3.

## Podcast

`/podcast.xml` is an RSS feed of every recorded sermon for Spotify and other podcast directories, and `/podcast.csv` lists the same episodes for upload tools. Both follow the recordings on disk. Set `SPURGEON_PODCAST_EMAIL` to add the owner address that Spotify writes to when you claim the show. That address is public to anyone who opens the feed, so use one meant for that, and remove it after the show is claimed if you like. Episode ids and dates must stay as they are, or directories list every sermon twice.

## Content sources

- Text and index data come from [The Sermon Archive](https://thesermonarchive.org/data/), which identifies the text as public domain and publishes its metadata under CC0. Individual sermon records preserve attribution and source links.
- Narration was generated with the Apache 2.0-licensed [Qwen3-TTS model family](https://github.com/QwenLM/Qwen3-TTS). It is credited as AI narration inspired by accounts of Spurgeon's preaching and dedicated under [CC0](https://creativecommons.org/publicdomain/zero/1.0/) to the extent applicable.
