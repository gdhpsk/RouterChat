# Releasing RouterChat

RouterChat uses `tauri-plugin-updater` for signed in-app updates on Windows. Development and unsigned local builds intentionally ship with placeholder updater config (`REPLACE_WITH_UPDATER_PUBLIC_KEY` / `REPLACE_OWNER`) and `bundle.createUpdaterArtifacts` disabled so local builds work without a signing key.

> **Important:** Never change `identifier` (`dev.routerchat.desktop`) or `app.windows[*].useHttpsScheme` in `src-tauri/tauri.conf.json`. Changing either alters the WebView2 origin (`http://tauri.localhost`) and orphans users' existing IndexedDB history.

## 1. Generate updater signing keys (one-time)

Generate an Ed25519 signing keypair with the Tauri CLI:

```powershell
npm run tauri signer generate -- -w "$HOME\.tauri\routerchat.key"
```

- Store the private key (`routerchat.key`) and its password securely (e.g. in your password manager and GitHub Actions repository secrets as `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`). **Never commit the private key to git.**
- Copy the printed public key (or the contents of `routerchat.key.pub`).

## 2. Configure `src-tauri/tauri.conf.json`

1. Set `plugins.updater.pubkey` to the public key string generated in step 1.
2. Update `plugins.updater.endpoints` with your GitHub repository owner:
   ```json
   "plugins": {
     "updater": {
       "pubkey": "<YOUR_BASE64_PUBLIC_KEY>",
       "endpoints": [
         "https://github.com/<OWNER>/RouterChat/releases/latest/download/latest.json"
       ],
       "windows": {
         "installMode": "passive"
       }
     }
   }
   ```
3. Enable signed updater artifacts under `bundle`:
   ```json
   "bundle": {
     "active": true,
     "createUpdaterArtifacts": true,
     "targets": ["nsis", "msi"],
     "icon": [
       "icons/32x32.png",
       "icons/128x128.png",
       "icons/128x128@2x.png",
       "icons/icon.icns",
       "icons/icon.ico"
     ]
   }
   ```

## 3. Bump version numbers

Keep versions in sync across:
- `package.json` (`version`)
- `src-tauri/Cargo.toml` (`[package].version`)
- `src-tauri/tauri.conf.json` (`version`)

Run `cargo check --manifest-path src-tauri/Cargo.toml` once to update `src-tauri/Cargo.lock`.

## 4. Build signed release installers

Export the signing key environment variables in your build shell (or CI workflow) and run the Tauri release build:

```powershell
$env:TAURI_SIGNING_PRIVATE_KEY = Get-Content -Raw "$HOME\.tauri\routerchat.key"
$env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = "<your-key-password>"
npm run tauri build
```

Tauri outputs the installers and detached `.sig` signatures under `src-tauri/target/release/bundle/`:
- `nsis/RouterChat_<version>_x64-setup.exe`
- `nsis/RouterChat_<version>_x64-setup.exe.sig`
- `msi/RouterChat_<version>_x64_en-US.msi`
- `msi/RouterChat_<version>_x64_en-US.msi.sig`

## 5. Publish a GitHub Release with `latest.json`

1. Create a GitHub Release tagged `v<version>` (e.g. `v1.0.0`).
2. Upload the installer(s) (e.g. `RouterChat_<version>_x64-setup.exe`).
3. Create and upload `latest.json` alongside the release assets. The `signature` field must contain the exact text of the matching `.sig` file, and `url` must point to the uploaded installer asset:

```json
{
  "version": "1.0.0",
  "notes": "Summary of changes in this release.",
  "pub_date": "2026-01-01T00:00:00Z",
  "platforms": {
    "windows-x86_64": {
      "signature": "<CONTENTS_OF_RouterChat_1.0.0_x64-setup.exe.sig>",
      "url": "https://github.com/<OWNER>/RouterChat/releases/download/v1.0.0/RouterChat_1.0.0_x64-setup.exe"
    }
  }
}
```

If you automate releases with `tauri-apps/tauri-action` on GitHub Actions, it generates and uploads `latest.json` automatically when `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` are set.

## 6. Verify the update flow

1. Install the previous release build (configured with the real `pubkey` and `endpoints`).
2. Open RouterChat and trigger **Check for updates** (or start with update checks enabled).
3. Confirm the update banner appears with the new version and release notes, and that **Restart to update** flushes persistence, downloads and verifies the signature, runs the passive NSIS installer, and relaunches the updated version.
