<p align="center">
  <img src="assets/icon.svg" alt="ListStar logo" width="200" height="200">
</p>

<h1 align="center">ListStar</h1>

<!-- badges:start -->
<p align="center">
  <a href="https://www.c64va.pro/liststar.html"><img src="https://img.shields.io/badge/website-c64va.pro-e05d44?style=flat" alt="Website"></a>
  <a href="https://github.com/zstarczali/ListStar/blob/main/package.json"><img src="https://img.shields.io/github/package-json/v/zstarczali/ListStar/main?label=version&color=4c1" alt="Version"></a>
  <a href="https://github.com/zstarczali/ListStar/actions/workflows/build.yml"><img src="https://img.shields.io/github/actions/workflow/status/zstarczali/ListStar/build.yml?branch=main&label=build" alt="Build"></a>
  <a href="https://github.com/zstarczali/ListStar/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="License: MIT"></a>
  <a href="https://www.c64va.pro/register/donate.php"><img src="https://img.shields.io/badge/donate-PayPal-00457C?logo=paypal&logoColor=white" alt="Donate"></a>
</p>
<p align="center">
  <a href="https://v2.tauri.app/"><img src="https://img.shields.io/badge/Tauri-2-24C8D8?logo=tauri&logoColor=white" alt="Tauri 2"></a>
  <a href="https://www.rust-lang.org/"><img src="https://img.shields.io/badge/Rust-backend-B7410E?logo=rust&logoColor=white" alt="Rust"></a>
  <a href="https://www.c64va.pro/liststar.html"><img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20Android%20%7C%20iOS-555" alt="Platforms"></a>
  <a href="https://github.com/zstarczali/ListStar/commits/main"><img src="https://img.shields.io/github/last-commit/zstarczali/ListStar/main" alt="Last commit"></a>
  <a href="https://github.com/zstarczali/ListStar/graphs/commit-activity"><img src="https://img.shields.io/github/commit-activity/m/zstarczali/ListStar" alt="Commit activity"></a>
  <a href="https://github.com/zstarczali/ListStar/issues"><img src="https://img.shields.io/github/issues/zstarczali/ListStar" alt="Issues"></a>
  <a href="https://github.com/zstarczali/ListStar/stargazers"><img src="https://img.shields.io/github/stars/zstarczali/ListStar?style=flat" alt="Stars"></a>
</p>
<p align="center">
  <a href="https://github.com/zstarczali/ListStar#readme"><img src="https://img.shields.io/badge/English-ddd" alt="English"></a>
  <a href="https://github.com/zstarczali/ListStar#readme"><img src="https://img.shields.io/badge/Magyar-ddd" alt="Magyar"></a>
  <a href="https://github.com/zstarczali/NoteStar"><img src="https://img.shields.io/badge/sibling-NoteStar-8a2be2" alt="NoteStar"></a>
  <a href="https://github.com/zstarczali/GitStar"><img src="https://img.shields.io/badge/sibling-GitStar-8a2be2" alt="GitStar"></a>
  <a href="https://github.com/zstarczali/FtpStar"><img src="https://img.shields.io/badge/sibling-FileStar-8a2be2" alt="FileStar"></a>
  <a href="https://github.com/zstarczali/DiffStar"><img src="https://img.shields.io/badge/sibling-DiffStar-8a2be2" alt="DiffStar"></a>
</p>
<!-- badges:end -->

ListStar keeps to-do lists in folders, in sync between your computers and your phone through **OneDrive, Dropbox, WebDAV or any synced folder**. On Android and iOS it also **tells you what to buy when you arrive at the shop**. **Tauri 2 and Rust**, a sibling of [NoteStar](https://github.com/zstarczali/NoteStar), [GitStar](https://github.com/zstarczali/GitStar), [FileStar](https://github.com/zstarczali/FtpStar) and [DiffStar](https://github.com/zstarczali/DiffStar), with the same themes, dialogs and sync.

Current version **0.1.1**. See [What's new](whatsnew.txt).

## Features

- **Folders and lists** in any structure, with stars and colours that sync.
- **Tasks** with subtasks, notes, due date, reminder, repeat and importance; sections inside a list; order by dragging, or by date, importance or name.
- **Quick typing** - `Milk tomorrow 17:30 !` sets the date, the reminder and the star. A pasted list becomes one task per line.
- **Views** over every list: Today, Planned, Important, Places, All open; search in tasks and notes.
- **Notifications (Android, iOS)** - at the time of a reminder, for tasks due that day, and **on arriving at a place**: link a list to one or more places (pin button), and the phone shows its open items when you get there. The system watches the clock and the position, so ListStar does not have to run.
- **Sync** - OneDrive (Microsoft Graph, your own App ID), Dropbox (your own App key), WebDAV, or any folder. A list changed on two devices is **merged task by task**, with the last synced version as common ancestor.
- **Plain files** - every list is a Markdown file; any editor can open it.
- Dark, light, neon, retro, modern themes; English and Hungarian.

## File format

```markdown
# Shopping

## Dairy
- [ ] Milk ⏫ 📅 2027-01-02
  the blue one
  - [ ] lactose free
- [ ] Bread 🔁 every week ⏰ 2027-01-02 17:30 📅 2027-01-02
- [x] Butter ✅ 2026-12-30
```

📅 due, ⏰ reminder, ⏫ 🔼 🔽 importance, 🔁 repeat (`every day`, `every weekday`, `every 2 weeks`…), ✅ finished - the marks of the Obsidian Tasks plugin, plus the reminder. Other text is kept as it is. Stars, colours and places are in hidden `.liststar-*.json` files next to the lists; **the coordinates of your places are synced with them** to the storage you chose.

## Running from source

Install stable Rust and Node.js (on Linux also the Tauri system packages with WebKitGTK 4.1).

```bash
npm install
npm run dev
```

Tests: `cd src-tauri && cargo test` and `node tests/tasks_test.mjs`.

### Android

JDK 17+, Android SDK (platform 36, build-tools, NDK), Rust targets `aarch64-linux-android` and `armv7-linux-androideabi`, and `JAVA_HOME`, `ANDROID_HOME`, `NDK_HOME`:

```bash
npm run android:apk
```

It is signed with the key in `src-tauri/gen/android/keystore.properties` (`storeFile`, `storePassword`, `keyAlias`, `keyPassword`; not committed), or with the debug key of the machine.

### iOS

Needs a Mac with Xcode and the Rust target `aarch64-apple-ios`:

```bash
npm run ios:init
npx tauri icon assets/icon.svg
npm run ios:ipa
```

The `.ipa` is unsigned. For TestFlight or the App Store set `bundle > iOS > developmentTeam` and follow the [Tauri guide](https://v2.tauri.app/distribute/sign/ios/).

### GitHub Actions

**Actions → Build installers → Run workflow** builds Windows, macOS, Linux and Android (iOS is switched off for now). The Android signing secrets are **ANDROID_KEYSTORE_BASE64** and **ANDROID_KEYSTORE_PASSWORD** (key alias `liststar`); without them a `_test.apk` is made. **Actions → Publish** uploads the files over FTPS (**FTP_PASSWORD** secret).

## Sync setup

**Settings → Sync → New sync target…**

- **OneDrive** - in the [Azure Portal](https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade) create an app registration (account types: include personal Microsoft accounts), set **Authentication → Allow public client flows = Yes**, add the delegated Microsoft Graph permissions `Files.ReadWrite`, `offline_access`, `User.Read`. Paste the **Application (client) ID**, click **Sign in** and enter the shown code. The App ID made for NoteStar works too; use another folder (default `/ListStar`).
- **Dropbox** - a *Scoped access* app in the [App Console](https://www.dropbox.com/developers/apps) with `files.metadata.read`, `files.content.read`, `files.content.write`, `account_info.read`; paste the **App key**.
- **WebDAV** - address, user and (app) password.
- **Folder** - desktop only: the folder of a cloud client, a network drive, a USB disk.

Tokens and passwords are stored unencrypted in `settings.json` in the app configuration folder. On a phone the lists are in the app's own storage and sync runs only while ListStar is open, so a change made on the computer reaches the notifications when the app is opened next.

## Limits of the notifications

- iOS watches at most 20 places per app; ListStar gives it the nearest ones. The nearest 44 timed reminders are scheduled.
- Android place alerts need Google Play services and the location permission "Allow all the time". They may come a minute or two after arriving. The same place does not alert twice within 30 minutes.
- Without the "Alarms & reminders" permission Android may show timed reminders some minutes late.

## Project structure

```text
src-tauri/src/
  tasks.rs      Markdown <-> tasks, three-way merge
  lists.rs      Lists folder: files and folders, recycle bin
  places.rs     Places and their lists (stars.rs, colors.rs: the same way)
  sync.rs       Sync engine; remote.rs, onedrive.rs, dropbox.rs, webdav.rs: the targets
src-tauri/plugins/reminders/
  android/      Alarms and geofences (Kotlin)
  ios/          Calendar and location notifications (Swift)
www/js/
  tasks.js      Dates, repeats, quick typing, plan of the notifications
  store.js      Lists in memory, saving
  view.js       Task list and task panel; sidebar.js: folders
  reminders.js  Permissions, places
  app.js        Shell, settings; sync.js: sync targets
```

## License

ListStar is free and open source under the MIT License, © 2026 Zsolt Tarczali. See [LICENSE](LICENSE). If it is useful to you, you can support its development with a small [donation](https://www.c64va.pro/register/donate.php).
