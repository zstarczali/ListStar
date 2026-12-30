ListStar Installation Guide
===========================

Download the file for your system from the ListStar page, or from
Artifacts of a successful "Build installers" run on GitHub Actions.

Windows      Run the NSIS .exe (x64 or arm64). The installer is not signed:
             SmartScreen may ask, choose "More info" > "Run anyway".
macOS        Open the .dmg and drag ListStar into Applications. If macOS says
             that the app is damaged or cannot be verified, run in Terminal:
               xattr -dr com.apple.quarantine /Applications/ListStar.app
Linux        .deb:  sudo apt install ./ListStar_..._amd64.deb
             .rpm:  sudo dnf install ./ListStar-...x86_64.rpm
             AppImage: make it executable and start it (needs FUSE 2).

Android 7 or later
------------------
Open the .apk on the phone and allow installing from this source. A new
version is installed over the old one; a file named "_test.apk" has a
throw-away key, so remove it before installing another build.
Place alerts need Google Play services.

iOS 15 or later
---------------
The .ipa is not signed. iOS runs only signed apps, so sign it with your
own Apple ID (Sideloadly or AltStore; a free account has to repeat it
every 7 days) or with an Apple Developer certificate.

Alerts in the shop
------------------
1. Open the shopping list and tap the pin.
2. New place > "I am here" in the shop, or paste a Google Maps link.
3. Allow notifications and the location. On Android choose "Allow all the
   time", otherwise the phone cannot alert while ListStar is closed.

Where the lists and settings are
--------------------------------
The lists are Markdown files in Documents/ListStar (changeable on a
desktop). On a phone they are in the app's own storage and are removed
with the app, so set up a sync. Sync runs while ListStar is open.
Tokens are stored unencrypted in settings.json in the app configuration
folder.

License: MIT. Copyright (c) 2026 Zsolt Tarczali. See LICENSE.
