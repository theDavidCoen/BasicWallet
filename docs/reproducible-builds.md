# Reproducible Android APK builds (Basic Wallet)

Goal: anyone with this repo + the documented toolchain can rebuild the same
arm64-v8a release APK (byte-identical JS/native inputs; APK signature uses the
release keystore held offline).

## Identity

| Field | Value |
|-------|--------|
| Package | `app.basic.wallet` |
| First alpha | `0.1.0-alpha.1` (Android `versionCode` 1) |
| GitHub | https://github.com/theDavidCoen/BasicWallet (private) |
| Release PGP | `5351632CBBF23EF29F1815ACD270A7681AE508EA` (David Coen \<info@davidcoen.it\>) |

Verify release artifacts (arm64 APK tracked in `dist/`):

```bash
gpg --verify dist/basic-wallet-0.1.0-alpha.1-arm64-v8a.apk.sha256.asc \
             dist/basic-wallet-0.1.0-alpha.1-arm64-v8a.apk.sha256
sha256sum -c dist/basic-wallet-0.1.0-alpha.1-arm64-v8a.apk.sha256
```

Universal APKs (all ABIs) are optional: `BASIC_WALLET_ABI=universal ./scripts/build-release-apk.sh`.

## Toolchain (pin these)

| Tool | Version used for 0.1.0-alpha.1 |
|------|--------------------------------|
| OpenJDK | 17.x |
| Android SDK compile/target | 36 / 35 (see `app.json` expo-build-properties) |
| minSdk | 26 |
| Node | whatever `package-lock.json` was installed with (commit the lockfile) |
| Expo | ~57 (see `app/package.json`) |
| rustc | 1.85.0 (`native/rust/rust-toolchain.toml`) |
| cargo | matching the 1.85.0 toolchain |
| Android NDK | 27.1.12297006 (React Native 0.86 / Expo 57) |
| Rust lock and vendor | committed `native/rust/Cargo.lock` and `native/rust/vendor/` |
| crates.io replacement | `native/rust/.cargo/config.toml` points at `vendor/` |
| Rust `.so` build | `cargo build --locked --offline --release -p bitchat-mesh-jni` |
| `CARGO_HOME` | stays a normal Cargo home and is never pointed at `vendor/` |

Set `SOURCE_DATE_EPOCH` to the Unix time of the release git commit so archives
and some Gradle stamps stay stable:

```bash
export SOURCE_DATE_EPOCH=$(git -C /path/to/BasicWallet show -s --format=%ct HEAD)
```

## Release keystore (not in git)

Path on the builder machine (example):

- Keystore: `~/.config/basic-wallet/release.keystore`
- Env file: `~/.config/basic-wallet/keystore.env` (mode `600`)

```
BASIC_WALLET_STORE_FILE=...
BASIC_WALLET_STORE_PASSWORD=...
BASIC_WALLET_KEY_ALIAS=basic-wallet-release
BASIC_WALLET_KEY_PASSWORD=...
```

Certificate SHA-256 (public, safe to publish):

`1D:C5:9A:35:69:CD:47:97:D1:99:17:CC:57:27:D0:3C:D0:4F:70:2E:55:BD:84:E8:B0:DF:79:3B:7D:ED:87:DD`

## Build (arm64-v8a APK, default)

```bash
cd app
set -a; source ~/.config/basic-wallet/keystore.env; set +a
export SOURCE_DATE_EPOCH=$(git -C .. show -s --format=%ct HEAD)
../scripts/build-release-apk.sh
```

Optional universal (all ABIs):

```bash
BASIC_WALLET_ABI=universal ../scripts/build-release-apk.sh
```

The script:

1. Syncs `versionName` / `versionCode` into `android/app/build.gradle`
2. Wires the release signing config from env (never commits secrets)
3. Sets ABI filters for arm64-v8a (or disables splits for universal)
4. Patches pair GATT, BLE permissions, then builds `libbitchat_mesh_jni.so`
5. Patches the bitchat mesh Kotlin package, foreground service, and ProGuard keeps
6. Runs `./gradlew :app:assembleRelease`
7. Copies APK to `dist/`, writes `.sha256`, detaches-signs with PGP `5351632C…`

Set `ANDROID_NDK_HOME` to NDK `27.1.12297006` before the release script. The JNI
step fails closed if rustc, cargo, the NDK, `Cargo.lock`, or `vendor/` is missing.
`SOURCE_DATE_EPOCH` is already exported by the APK script. The Rust release
profile must not embed wall-clock paths. Default ABI is `arm64-v8a`.
`BASIC_WALLET_ABI=universal` also builds `armeabi-v7a`, `x86`, and `x86_64`.

Release size knobs (set via `expo-build-properties` / `gradle.properties`): R8 minify,
resource shrink, legacy `.so` packaging, Hermes bundle compression.

Dev clients (Metro) stay on debug signing; do not install this APK over a
debug build without uninstalling first (signature mismatch).

## Mesh media picker modules

M4 nearby private files use these Expo modules, already recorded in
`app/package.json` and `app/package-lock.json`:

- `expo-image-picker`
- `expo-document-picker`
- `expo-file-system`

Release and offline builders install from the committed lockfile only
(`npm ci` or the repo install). Do not run `npx expo install` on the offline
builder. These modules use the Android photo picker and the Storage Access
Framework. `app.json` does not add `READ_MEDIA_*` or `READ_EXTERNAL_STORAGE`.
On API 33+ the photo picker needs no gallery permission. On API 32 and below
the app asks for `READ_EXTERNAL_STORAGE` when the picker opens. Save asks for
`WRITE_EXTERNAL_STORAGE` only on API 28 and below. The release permission
assert still expects `READ_EXTERNAL_STORAGE` maxSdk 32,
`WRITE_EXTERNAL_STORAGE` maxSdk 32, and `READ_MEDIA_IMAGES` maxSdk 33.

## Icon

Store-facing Android launcher, adaptive layer, monochrome, notification, and
cold-start splash art use committed **PNG masters** (silver speech-bubble
silhouette with hollow tilted Bitcoin **B**, on `#000000`). Regenerate only by
byte-copying approved store masters; do not re-encode in CI.

**PNG masters (ship in `app/assets/`):**

| Role | Path |
|------|------|
| Launcher / legacy mipmap source | `app/assets/icon.png` (`1024×1024` RGB) |
| Adaptive foreground | `app/assets/android-icon-foreground.png` (`1024×1024` RGB, 660 px safe zone) |
| Adaptive background | `app/assets/android-icon-background.png` (unchanged; `#000000` via `app.json`) |
| Android 13+ monochrome | `app/assets/android-icon-monochrome.png` (`1024×1024` RGBA, black silhouette) |
| Status-bar notification small icon | `app/assets/notification-icon.png` (`96×96` RGBA white on transparent) |
| Expo splash | `app/assets/splash.png` (`1284×1284` RGB) |
| Legacy full-screen splash masters | `app/assets/android-splash/splashscreen_logo-{mdpi,hdpi,xhdpi,xxhdpi,xxxhdpi}.png` (portrait; not copied into the Android 12 splash icon) |

`expo-notifications` in `app/app.json` points at `./assets/notification-icon.png`
with `"color": "#FFFFFF"`. After `expo prebuild`, run `scripts/sync-android-icons.sh`
(ImageMagick `magick`) to push launcher and notification masters into gitignored
`app/android/.../res` (`mipmap-*/ic_launcher*.webp`,
`drawable-*/notification_icon.png` at 24–96 px). Prebuild writes the square
Android 12 splash icon from `app/assets/splash.png` into
`drawable-*/splashscreen_logo.png`. The sync script leaves those prebuild logos
in place. `app/scripts/patch-splash-icon.sh` then removes stale splash files and
checks that the density logos the splash theme uses are square.

**Legacy vector sources** (kept in-tree, not used for store PNGs):

- `app/assets/icon-mark.svg`
- `app/assets/android-icon-foreground-mark.svg`
