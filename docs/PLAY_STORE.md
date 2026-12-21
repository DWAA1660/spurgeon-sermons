# Getting Spurgeon’s Sermons into Google Play beta testing

This takes the Android app from this repository to a **closed test** (Google Play’s beta track) on your existing Play Console account. Store copy and graphics are in [`store/`](../store).

## 0. Deploy the new server first

The app talks to `https://spurgeon.faithcentral.app`. It needs the new `server.mjs` (bearer-token sign-in for the app, incremental sync, and recording durations in `/api/audio-index`). Push this branch and restart the site before testers install the app. Check it:

```powershell
Invoke-RestMethod https://spurgeon.faithcentral.app/api/audio-index | Select-Object -ExpandProperty audio | Get-Member -MemberType NoteProperty | Measure-Object
```

The count should be about 3,564. If the call returns only `complete` and `previews`, the old server is still running.

To point the app at another server, set `SPURGEON_API_ORIGIN` before `npm run build`.

## 1. Create your upload key (once, keep it forever)

Play App Signing holds the real app-signing key. You sign uploads with your own **upload key**. Run this in the `android` folder and choose your own passwords when asked:

```powershell
cd android
& "C:\Program Files\Eclipse Adoptium\jdk-21.0.13.9-hotspot\bin\keytool.exe" -genkeypair -v -keystore spurgeon-upload.jks -alias upload -keyalg RSA -keysize 4096 -validity 10000
```

Then create `android/keystore.properties`. It is git-ignored and must never be committed:

```properties
storeFile=spurgeon-upload.jks
storePassword=YOUR_STORE_PASSWORD
keyAlias=upload
keyPassword=YOUR_KEY_PASSWORD
```

Back up `spurgeon-upload.jks` and the passwords somewhere safe, such as a password manager. If you lose them, Google can reset the upload key, but it takes a support request.

## 2. Build the release bundle

Your `JAVA_HOME` points at an old JDK folder that no longer exists, so set it for the session:

```powershell
$env:JAVA_HOME = "C:\Program Files\Eclipse Adoptium\jdk-21.0.13.9-hotspot"
npm run build
npx cap sync android
cd android
.\gradlew.bat bundleRelease
```

The upload file is `android/app/build/outputs/bundle/release/app-release.aab`.

For each new upload, raise `versionCode` (and usually `versionName`) in `android/app/build.gradle`. Play rejects a version code it has already seen.

## 3. Create the app in Play Console

1. **Create app.** Name: *Spurgeon’s Sermons*. Default language: English (United States). App. Free. Accept the declarations.
2. On the **Dashboard**, complete *Set up your app*:
   - **Privacy policy:** `https://spurgeon.faithcentral.app/privacy`
   - **App access:** All functionality is available without an account, because sign-in is optional and only adds sync. To make review smoother, create a reviewer account on the live site and enter its email and password under “All or some functionality is restricted”.
   - **Ads:** No ads.
   - **Content rating:** Category *Reference, News, or Educational*. Answer “No” to violence, sexuality, language, controlled substances, gambling and user-to-user communication. Notes are private, so there is no user interaction. The expected rating is Everyone / PEGI 3.
   - **Target audience:** 13 and over. Including under-13s puts the app under the Families policy, which isn’t needed.
   - **News app:** No.
   - **Data safety:** See section 4.
   - **Government apps, financial features, health:** No.
   - **Foreground service permissions:** The app declares `FOREGROUND_SERVICE_MEDIA_PLAYBACK` so a sermon keeps playing with the screen off and shows lock-screen controls. Choose **Media playback** and describe it as: “Plays sermon audio started by the user, in the background, with media controls in the notification and on the lock screen.” Attach a link to a short screen recording (an unlisted YouTube video is fine): open a sermon, tap Play, lock the phone or go home, and show audio continuing with the media notification.
   - **Account deletion:** `https://spurgeon.faithcentral.app/delete-account`. Deletion is also available in the app under Account, then Delete my account.
3. **Store settings:** Category *Books & Reference*. Add a contact email.
4. **Main store listing:** Paste from [`store/listing.md`](../store/listing.md) and upload:
   - App icon: `store/play-icon-512.png`
   - Feature graphic: `store/feature-graphic-1024x500.png`
   - Phone screenshots: everything in `store/screenshots/`. Play accepts 2 to 8.

## 4. Data safety answers

- **Does your app collect or share user data?** Yes, it collects data. Nothing is shared.
- **Encrypted in transit?** Yes (HTTPS).
- **Can users request deletion?** Yes, in the app and at the account deletion URL.
- **Data types collected** (all *optional*, only when the user creates an account; used for **App functionality** and **Account management**; not shared; not used for ads or analytics):
  - Personal info → **Email address**
  - App activity → **App interactions** (listening positions, finished, saved and queued sermons, daily listening totals)
  - App activity → **Other user-generated content** (private notes)
- Passwords are stored only as salted scrypt hashes. Searches are not stored with accounts.

## 5. Start the closed test (beta)

1. **Testing → Closed testing → Create track** (or use the default *Closed testing – Alpha* track).
2. **Testers:** Add an email list or a Google Group with your testers’ Google accounts.
3. **Countries/regions:** Select the countries your testers are in.
4. **Create new release:** Accept **Play App Signing** the first time. Upload `app-release.aab`. Release name `1.0.0 (1)`. Release notes, for example: “First beta: every sermon, progress sync, queue, sleep timer, offline downloads.”
5. **Review release → Start rollout to Closed testing**, then **Send for review** under Publishing overview. A first review usually takes a few days.
6. After approval, copy the **opt-in link** from the track’s *Testers* tab and send it to testers. They open it, accept, then install from the Play Store.

### If your developer account is a personal account created after 13 November 2023

Google requires a closed test with **at least 12 testers opted in continuously for 14 days** before you can apply for production access ([Google Play help](https://support.google.com/googleplay/android-developer/answer/14151465)). Start the closed test early and ask testers to stay opted in. The 14-day clock does not affect the beta itself.

## 6. Before each beta update

- `npm test` passes.
- Raise `versionCode`.
- `npm run build`, `npx cap sync android`, `gradlew bundleRelease`.
- Smoke test on a phone: sign in, play a sermon, lock the screen and confirm lock-screen controls work, change speed, set a sleep timer, download a sermon and play it in airplane mode, sign out.
