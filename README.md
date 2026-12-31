# Tally

Tally is a personal money tracker for Android. It works offline and saves entries in your browser on this device. Google Drive backup is optional.

## What's in this folder

| File | What it is |
|---|---|
| `index.html` | The app page |
| `css/app.css` | All styling, including the light and dark themes |
| `js/` | The app itself: storage, screens, charts and smart features |
| `sw.js` | Lets the app open instantly and work with no signal |
| `manifest.webmanifest`, `icons/` | Makes it installable with its own home-screen icon |

There is no build step. The files run exactly as they are.

## Put it online with GitHub Pages (about 10 minutes, free)

1. Create a free account at github.com if you don't have one.
2. Tap **New repository**. Give it any name (for example `money`). If you choose **Public**, anyone can read the files you upload.
3. On the new repository page, tap **uploading an existing file**. Review and upload only the app files listed above, keeping the `css`, `js` and `icons` folders. Then tap **Commit changes**.
4. Go to **Settings → Pages**. Under "Branch" choose `main` and `/ (root)`, then **Save**.
5. After a minute or two your app is live at `https://YOUR-USERNAME.github.io/REPO-NAME/`.

## Install it on your Android phone

1. Open that address in **Chrome** on your phone.
2. Tap the **⋮** menu, then **Add to Home screen** (it may say **Install app**).
3. Open it from the new icon. It runs full screen like a normal app and works offline.
4. Long-press the icon for shortcuts: **Add expense**, **Add income** and **Search**.

## Privacy

- **On this device** — Entries and local snapshots stay in browser storage for this site. GitHub Pages serves the app files. Opening the public address on another device does not give someone access to your records.
- **Optional Google Drive backup** — When enabled, Tally encrypts the backup on this device before uploading it to the app’s hidden folder in your Google Drive. Keep the recovery passphrase safe and separate from the backup.
- **Manual files** — Tally does not encrypt manual JSON backups or CSV exports. Anyone with a copy can read them. Save or share them only with trusted destinations. Use JSON for recovery. A CSV export is not a full backup.
- **Publishing** — Keep financial files, credentials and recovery details out of the repository. The `.gitignore` rules help with common untracked backup filenames. They cannot protect files already tracked, renamed to unrelated names, added by force or uploaded directly through GitHub.

## Keeping your data safe

- Each entry is saved to the phone before the app says "Saved".
- Once installed, the app asks Chrome to protect its storage so it isn't cleared automatically. The bottom of the **More** tab shows whether this is on.
- A snapshot is taken inside the app every day you use it, and the last 30 are kept (**More → Backup & restore**).
- **Save a backup file regularly.** Keep a recent manual JSON backup in a secure place you can access if you lose the phone. If you also use Drive backup, check the last successful upload in the app.
- **Don't clear Chrome's site data for the app's address.** That deletes the app's storage. Restore from a backup file if it ever happens.

## Updating the app later

Upload the changed files to the same repository, replacing the old ones. The app picks up the new version the next time it's opened twice. Your data isn't affected by updates.
