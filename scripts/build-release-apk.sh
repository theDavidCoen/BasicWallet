#!/usr/bin/env bash
# Build a release APK (reproducible recipe). See docs/reproducible-builds.md
#
# ABI mode (env BASIC_WALLET_ABI):
#   arm64-v8a (default) — phone-sized APK (Xiaomi / Pixel / most modern devices)
#   universal           — all ABIs in one APK (optional / emulators)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="$ROOT/app"
ANDROID="$APP/android"
DIST="$ROOT/dist"
VERSION="$(node -p "require('$APP/package.json').version")"
ABI_MODE="${BASIC_WALLET_ABI:-arm64-v8a}"
if [[ "$ABI_MODE" == "universal" ]]; then
  OUT_NAME="basic-wallet-${VERSION}-universal.apk"
else
  OUT_NAME="basic-wallet-${VERSION}-${ABI_MODE}.apk"
fi
PGP_FPR="5351632CBBF23EF29F1815ACD270A7681AE508EA"

if [[ -z "${BASIC_WALLET_STORE_FILE:-}" ]]; then
  ENVF="${HOME}/.config/basic-wallet/keystore.env"
  if [[ -f "$ENVF" ]]; then
    # shellcheck disable=SC1090
    set -a; source "$ENVF"; set +a
  fi
fi

: "${BASIC_WALLET_STORE_FILE:?Set BASIC_WALLET_STORE_FILE or source keystore.env}"
: "${BASIC_WALLET_STORE_PASSWORD:?}"
: "${BASIC_WALLET_KEY_ALIAS:?}"
: "${BASIC_WALLET_KEY_PASSWORD:?}"

# app/android is gitignored and often already present. Apply app.json to that
# tree before the native patches. SDK 57 prebuild deletes the native folder
# unless --no-clean is set, so this stays non-clean.
needs_install=0
if [[ ! -d "$APP/node_modules/expo" || ! -d "$APP/node_modules/expo-splash-screen" || ! -d "$APP/node_modules/expo-system-ui" ]]; then
  needs_install=1
elif [[ ! -f "$APP/node_modules/.package-lock.json" ]]; then
  needs_install=1
elif [[ "$APP/package-lock.json" -nt "$APP/node_modules/.package-lock.json" || "$APP/package.json" -nt "$APP/node_modules/.package-lock.json" ]]; then
  needs_install=1
fi
if [[ "$needs_install" -eq 1 ]]; then
  echo "Installing app dependencies"
  if [[ -f "$APP/package-lock.json" ]]; then
    (cd "$APP" && npm ci)
  else
    (cd "$APP" && npm install)
  fi
fi

echo "Applying Expo config to the existing Android project"
(cd "$APP" && CI=1 npx expo prebuild --platform android --no-install --no-clean)

if [[ ! -d "$ANDROID" ]]; then
  echo "android/ missing after expo prebuild" >&2
  exit 1
fi

ICON_SYNC="$ROOT/scripts/sync-android-icons.sh"
if [[ -x "$ICON_SYNC" ]]; then
  "$ICON_SYNC"
fi

if [[ -z "${SOURCE_DATE_EPOCH:-}" ]]; then
  export SOURCE_DATE_EPOCH
  SOURCE_DATE_EPOCH="$(git -C "$ROOT" show -s --format=%ct HEAD)"
fi

GRADLE="$ANDROID/app/build.gradle"
PROPS="$ANDROID/gradle.properties"
python3 - <<PY
from pathlib import Path
import re
p = Path("$GRADLE")
text = p.read_text()
version = "$VERSION"
abi_mode = "$ABI_MODE"

text = re.sub(r'versionCode\s+\d+', 'versionCode 1', text, count=1)
text = re.sub(r'versionName\s+"[^"]*"', f'versionName "{version}"', text, count=1)

if "basicWalletRelease" not in text:
    signing_block = '''
        basicWalletRelease {
            storeFile file(System.getenv("BASIC_WALLET_STORE_FILE") ?: "MISSING")
            storePassword System.getenv("BASIC_WALLET_STORE_PASSWORD")
            keyAlias System.getenv("BASIC_WALLET_KEY_ALIAS")
            keyPassword System.getenv("BASIC_WALLET_KEY_PASSWORD")
        }
'''
    text = text.replace(
        "signingConfigs {\n        debug {",
        "signingConfigs {\n" + signing_block + "        debug {",
    )
    text = re.sub(
        r"(release\s*\{[^}]*?)signingConfig signingConfigs\.debug",
        r"\1signingConfig signingConfigs.basicWalletRelease",
        text,
        count=1,
        flags=re.S,
    )

# Remove prior splits / abiFilters injections
text = re.sub(
    r"\n\s*splits\s*\{\s*abi\s*\{[^}]*\}\s*\}",
    "",
    text,
    count=1,
    flags=re.S,
)
text = re.sub(
    r"\n\s*ndk\s*\{\s*abiFilters\s+\"[^\"]+\"\s*\}",
    "",
    text,
)

# RN / Expo: architectures come from gradle.properties reactNativeArchitectures
props = Path("$PROPS")
props_text = props.read_text()
if abi_mode == "universal":
    arches = "armeabi-v7a,arm64-v8a,x86,x86_64"
else:
    arches = abi_mode
if re.search(r"^reactNativeArchitectures=.*$", props_text, re.M):
    props_text = re.sub(
        r"^reactNativeArchitectures=.*$",
        f"reactNativeArchitectures={arches}",
        props_text,
        count=1,
        flags=re.M,
    )
else:
    props_text += f"\nreactNativeArchitectures={arches}\n"

# APK size knobs (android/ is gitignored; also mirrored in app.json expo-build-properties)
size_props = {
    "expo.useLegacyPackaging": "true",
    "expo.gif.enabled": "false",
    "android.enableMinifyInReleaseBuilds": "true",
    "android.enableShrinkResourcesInReleaseBuilds": "true",
    "android.enableBundleCompression": "true",
}
for key, val in size_props.items():
    if re.search(rf"^{re.escape(key)}=.*$", props_text, re.M):
        props_text = re.sub(
            rf"^{re.escape(key)}=.*$",
            f"{key}={val}",
            props_text,
            count=1,
            flags=re.M,
        )
    else:
        props_text += f"\n{key}={val}\n"

props.write_text(props_text)
print("gradle.properties reactNativeArchitectures=", arches)
print("gradle.properties size props:", ", ".join(f"{k}={v}" for k, v in size_props.items()))

if abi_mode == "universal":
    text = text.replace(
        "android {\n",
        """android {
    splits {
        abi {
            enable false
            reset()
            universalApk true
        }
    }
""",
        1,
    )
else:
    # Also constrain packaging
    text = re.sub(
        r"(defaultConfig\s*\{)",
        r'\1\n        ndk {\n            abiFilters "' + abi_mode + '"\n        }',
        text,
        count=1,
    )

p.write_text(text)
print("patched", p, "abi=", abi_mode)
PY

mkdir -p "$DIST"
rm -rf "$ANDROID/app/build/outputs/apk/release"
# Inject GATT peripheral native module (android/ is gitignored).
if [[ -x "$APP/scripts/patch-pair-gatt-server.sh" ]]; then
  bash "$APP/scripts/patch-pair-gatt-server.sh"
fi
if [[ -x "$APP/scripts/patch-gallery-save.sh" ]]; then
  bash "$APP/scripts/patch-gallery-save.sh"
fi
if [[ -x "$APP/scripts/patch-splash-icon.sh" ]]; then
  bash "$APP/scripts/patch-splash-icon.sh"
else
  echo "missing app/scripts/patch-splash-icon.sh" >&2
  exit 1
fi
# Android 12+ BLE runtime perms (android/ is gitignored; app.json alone may not land).
if [[ -x "$APP/scripts/patch-android-ble-permissions.sh" ]]; then
  bash "$APP/scripts/patch-android-ble-permissions.sh"
fi
# Rust mesh JNI .so for every ABI in this release.
if [[ -x "$APP/scripts/build-bitchat-mesh-jni.sh" ]]; then
  bash "$APP/scripts/build-bitchat-mesh-jni.sh"
else
  echo "missing app/scripts/build-bitchat-mesh-jni.sh" >&2
  exit 1
fi
if [[ -x "$APP/scripts/patch-bitchat-mesh.sh" ]]; then
  bash "$APP/scripts/patch-bitchat-mesh.sh"
else
  echo "missing app/scripts/patch-bitchat-mesh.sh" >&2
  exit 1
fi
MAIN_APP="$ANDROID/app/src/main/java/app/basic/wallet/MainApplication.kt"
for pkg in PairGattServerPackage GallerySavePackage BitchatMeshPackage; do
  if ! grep -q "add(${pkg}())" "$MAIN_APP"; then
    echo "MainApplication.kt missing add(${pkg}()) after native patches" >&2
    exit 1
  fi
done
if [[ "$ABI_MODE" == "universal" ]]; then
  JNI_ABIS=(arm64-v8a armeabi-v7a x86 x86_64)
else
  JNI_ABIS=("$ABI_MODE")
fi
for abi in "${JNI_ABIS[@]}"; do
  so="$ANDROID/app/src/main/jniLibs/$abi/libbitchat_mesh_jni.so"
  if [[ ! -f "$so" ]]; then
    echo "missing $so after JNI build" >&2
    exit 1
  fi
done
cd "$ANDROID"
GRADLE_ARGS=(:app:assembleRelease --no-daemon)
if [[ "$ABI_MODE" != "universal" ]]; then
  GRADLE_ARGS+=("-PreactNativeArchitectures=${ABI_MODE}")
fi
./gradlew "${GRADLE_ARGS[@]}"

APK_SRC="$(find "$ANDROID/app/build/outputs/apk/release" -name '*.apk' ! -name '*unsigned*' | head -1)"
if [[ -z "$APK_SRC" ]]; then
  echo "No release APK found" >&2
  exit 1
fi

find_aapt2() {
  if command -v aapt2 >/dev/null 2>&1; then
    command -v aapt2
    return 0
  fi
  local sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
  if [[ -z "$sdk" && -f "$ANDROID/local.properties" ]]; then
    sdk="$(sed -n 's/^sdk.dir=//p' "$ANDROID/local.properties" | tail -1)"
    sdk="${sdk//\\:/:}"
  fi
  if [[ -n "$sdk" && -d "$sdk/build-tools" ]]; then
    local candidate
    candidate="$(find "$sdk/build-tools" -type f -name aapt2 | sort | tail -1)"
    if [[ -n "$candidate" ]]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  fi
  return 1
}

AAPT2="$(find_aapt2)" || {
  echo "aapt2 not found; cannot assert AppTheme windowBackground" >&2
  exit 1
}

python3 - "$APK_SRC" "$AAPT2" <<'PY'
import re
import subprocess
import sys

apk, aapt2 = sys.argv[1], sys.argv[2]
WINDOW_BG = 0x01010054
BLACK = {"#ff000000", "#000000"}

def dump(*args: str) -> str:
    return subprocess.check_output([aapt2, "dump", *args, apk], text=True, errors="replace")

def fail(msg: str) -> None:
    print(msg, file=sys.stderr)
    raise SystemExit(1)

manifest = dump("xmltree", "--file", "AndroidManifest.xml")
resources = dump("resources")

# style/color/attr tables from the compiled APK
styles = {}
colors = {}
attr_names = {}
current = None
current_kind = None
config = ""

res_re = re.compile(r"^\s+resource (0x[0-9a-f]+) (\w+)/(\S+)")
cfg_re = re.compile(r"^\s+\(([^)]*)\)")
style_cfg_re = re.compile(r"^\s+\(([^)]*)\) \(style\) size=\d+(?: parent=(.+))?$")
item_re = re.compile(r"^\s+(?:([A-Za-z0-9_.]+)\()?(0x[0-9a-f]+)\)?=(\S+)$")
color_val_re = re.compile(r"^\s+\(([^)]*)\) (\S+)$")

for line in resources.splitlines():
    m = res_re.match(line)
    if m:
        rid = int(m.group(1), 16)
        current_kind = m.group(2)
        name = m.group(3)
        current = rid
        config = ""
        if current_kind == "style":
            styles[rid] = {"name": name, "configs": {}}
        elif current_kind == "color":
            colors[rid] = {"name": name, "configs": {}}
        elif current_kind == "attr":
            attr_names[name] = rid
        continue
    if current is None:
        continue
    if current_kind == "style":
        sm = style_cfg_re.match(line)
        if sm:
            config = sm.group(1)
            parent = sm.group(2)
            parent_id = None
            if parent:
                pm = re.search(r"(0x[0-9a-f]+)", parent)
                if pm:
                    parent_id = int(pm.group(1), 16)
            styles[current]["configs"][config] = {"parent": parent_id, "items": {}}
            continue
        im = item_re.match(line)
        if im and config in styles.get(current, {}).get("configs", {}):
            attr = int(im.group(2), 16)
            if im.group(1):
                attr_names[im.group(1)] = attr
            styles[current]["configs"][config]["items"][attr] = im.group(3)
        continue
    if current_kind == "color":
        cm = color_val_re.match(line)
        if cm:
            colors[current]["configs"][cm.group(1)] = cm.group(2)

name_to_style = {info["name"]: rid for rid, info in styles.items()}
name_to_color = {info["name"]: rid for rid, info in colors.items()}

def pick_config(configs: dict, night: bool) -> str:
    if night and "night" in configs:
        return "night"
    if "" in configs:
        return ""
    return next(iter(configs), "")

def style_view(style_id: int, night: bool):
    info = styles.get(style_id)
    if not info:
        return None
    configs = info["configs"]
    base = configs.get("", {"parent": None, "items": {}})
    chosen = configs.get(pick_config(configs, night), base)
    items = dict(base.get("items", {}))
    items.update(chosen.get("items", {}))
    parent = chosen.get("parent", base.get("parent"))
    if parent is None:
        parent = base.get("parent")
    return {"name": info["name"], "parent": parent, "items": items}

def normalize_color(value: str) -> str | None:
    raw = value.strip().lower()
    if re.fullmatch(r"#[0-9a-f]{6}", raw):
        return "#ff" + raw[1:]
    if re.fullmatch(r"#[0-9a-f]{8}", raw):
        return raw
    return None

def resolve_color(value: str, night: bool, seen: set[str]) -> str | None:
    if value in seen:
        return None
    seen.add(value)
    direct = normalize_color(value)
    if direct:
        return direct
    rid = None
    if value.startswith("@color/"):
        rid = name_to_color.get(value.split("/", 1)[1])
    elif value.startswith("@0x") or value.startswith("@"):
        hexpart = value[1:]
        if hexpart.startswith("0x"):
            rid = int(hexpart, 16)
    if rid is None or rid not in colors:
        return None
    configs = colors[rid]["configs"]
    key = pick_config(configs, night)
    nxt = configs.get(key) or configs.get("")
    if not nxt:
        return None
    return resolve_color(nxt, night, seen)

def lookup_attr(style_id: int, attr: int, night: bool, seen: set[int]):
    if style_id in seen:
        return None
    seen.add(style_id)
    view = style_view(style_id, night)
    if not view:
        return None
    if attr in view["items"]:
        return view["items"][attr]
    if view["parent"] is None:
        return None
    return lookup_attr(view["parent"], attr, night, seen)

def resolve_window(style_id: int, night: bool) -> str | None:
    raw = lookup_attr(style_id, WINDOW_BG, night, set())
    if raw is None:
        return None
    if raw.startswith("?"):
        ref = raw[1:]
        attr = None
        if ref.startswith("0x"):
            attr = int(ref, 16)
        elif ref.startswith("attr/"):
            attr = attr_names.get(ref.split("/", 1)[1])
        if attr is None:
            return raw
        pointed = lookup_attr(style_id, attr, night, set())
        if pointed is None:
            return raw
        raw = pointed
    resolved = resolve_color(raw, night, set())
    return resolved or raw

# MainActivity theme, then the post-splash AppTheme that paints the window.
activity_theme = None
in_activity = False
activity_name = None
activity_theme_id = None
app_theme_id = None
for line in manifest.splitlines():
    stripped = line.strip()
    if stripped.startswith("E: activity"):
        if in_activity and activity_name and activity_name.endswith("MainActivity"):
            activity_theme = activity_theme_id if activity_theme_id is not None else app_theme_id
        in_activity = True
        activity_name = None
        activity_theme_id = None
        continue
    if stripped.startswith("E: application"):
        in_activity = False
        continue
    if stripped.startswith("E: ") and not stripped.startswith("E: activity"):
        if in_activity and activity_name and activity_name.endswith("MainActivity"):
            activity_theme = activity_theme_id if activity_theme_id is not None else app_theme_id
        in_activity = False
        continue
    tm = re.search(r":theme\([^)]*\)=@(0x[0-9a-f]+)", stripped)
    nm = re.search(r':name\([^)]*\)="([^"]+)"', stripped)
    if stripped.startswith("A:") and tm:
        if in_activity:
            activity_theme_id = int(tm.group(1), 16)
        else:
            app_theme_id = int(tm.group(1), 16)
    if in_activity and nm and stripped.startswith("A:"):
        activity_name = nm.group(1)
if in_activity and activity_name and activity_name.endswith("MainActivity"):
    activity_theme = activity_theme_id if activity_theme_id is not None else app_theme_id

if activity_theme is None:
    fail("compiled APK has no MainActivity theme")

post_attr = attr_names.get("postSplashScreenTheme")
theme_id = activity_theme
if post_attr is not None:
    posted = lookup_attr(activity_theme, post_attr, False, set())
    if posted:
        if posted.startswith("@style/"):
            theme_id = name_to_style.get(posted.split("/", 1)[1], theme_id)
        elif posted.startswith("@0x") or posted.startswith("@"):
            theme_id = int(posted[1:], 16)
elif styles.get(activity_theme, {}).get("name") != "AppTheme" and "AppTheme" in name_to_style:
    # Splash launch theme with no readable postSplashScreenTheme still hands off to AppTheme.
    theme_id = name_to_style["AppTheme"]

theme_name = styles.get(theme_id, {}).get("name", hex(theme_id))
for night in (False, True):
    resolved = resolve_window(theme_id, night)
    label = "night" if night else "default"
    if resolved is None or resolved.lower() not in BLACK:
        fail(
            f"APK theme {theme_name} windowBackground ({label}) resolved to {resolved or 'missing'}, expected #000000"
        )
    print(f"AppTheme windowBackground ({label}) {resolved}")
PY

python3 - "$APK_SRC" "$AAPT2" <<'PY'
import re
import subprocess
import sys

apk, aapt2 = sys.argv[1], sys.argv[2]
dump = subprocess.check_output([aapt2, "dump", "permissions", apk], text=True, errors="replace")

def fail(msg: str) -> None:
    print(msg, file=sys.stderr)
    raise SystemExit(1)

perms = []
for line in dump.splitlines():
    m = re.search(r"name='([^']+)'", line)
    if not m:
        continue
    max_sdk = None
    mm = re.search(r"maxSdkVersion='([^']+)'", line)
    if mm:
        max_sdk = mm.group(1)
    perms.append((m.group(1), max_sdk))

if any(name == "android.permission.RECORD_AUDIO" for name, _ in perms):
    fail("APK permission list contains android.permission.RECORD_AUDIO")

# Unchanged set. Photo Picker and API 29+ MediaStore insert need no new permission.
# Runtime requests use READ_EXTERNAL_STORAGE and WRITE_EXTERNAL_STORAGE already merged here.
storage_names = {
    "android.permission.READ_EXTERNAL_STORAGE",
    "android.permission.WRITE_EXTERNAL_STORAGE",
    "android.permission.READ_MEDIA_IMAGES",
    "android.permission.READ_MEDIA_VIDEO",
    "android.permission.READ_MEDIA_AUDIO",
    "android.permission.READ_MEDIA_VISUAL_USER_SELECTED",
}
found = [(name, max_sdk) for name, max_sdk in perms if name in storage_names or name.startswith("android.permission.READ_MEDIA_")]
expected = {
    ("android.permission.READ_EXTERNAL_STORAGE", "32"),
    ("android.permission.WRITE_EXTERNAL_STORAGE", "32"),
    ("android.permission.READ_MEDIA_IMAGES", "33"),
}
if set(found) != expected or len(found) != 3:
    fail(
        "APK storage permissions must be exactly "
        "READ_EXTERNAL_STORAGE maxSdk 32, WRITE_EXTERNAL_STORAGE maxSdk 32, "
        f"READ_MEDIA_IMAGES maxSdk 33; got {found}"
    )
print("APK permissions: no RECORD_AUDIO; storage permissions match the expected maxSdk set")
PY

cp -f "$APK_SRC" "$DIST/$OUT_NAME"
(
  cd "$DIST"
  sha256sum "$OUT_NAME" > "${OUT_NAME}.sha256"
  gpg --batch --yes --local-user "$PGP_FPR" --detach-sign --armor "${OUT_NAME}.sha256" \
    || echo "WARN: PGP sign skipped — run gpg manually on ${OUT_NAME}.sha256" >&2
)

echo "OK $DIST/$OUT_NAME"
echo "SHA256 $(cut -d' ' -f1 "$DIST/${OUT_NAME}.sha256")"
ls -la "$DIST/$OUT_NAME" "$DIST/${OUT_NAME}.sha256" || true
echo "ABIs inside APK:"
unzip -l "$DIST/$OUT_NAME" | awk '/lib\/.*\.so$/ { print $4 }' | awk -F/ '{print $2}' | sort | uniq -c
