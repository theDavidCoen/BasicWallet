#!/usr/bin/env bash
# Inject BasicBitchatMesh into the gitignored Expo android/ tree.
# Must run after patch-pair-gatt-server.sh so PackageList already registers pair GATT.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SRC="$ROOT/app/native/bitchat-mesh"
JAVA_DIR="$ROOT/app/android/app/src/main/java/app/basic/wallet"
MAIN_APP="$JAVA_DIR/MainApplication.kt"
MAIN_ACTIVITY_KT="$JAVA_DIR/MainActivity.kt"
MAIN_ACTIVITY_JAVA="$JAVA_DIR/MainActivity.java"
PROGUARD="$ROOT/app/android/app/proguard-rules.pro"
MANIFEST="$ROOT/app/android/app/src/main/AndroidManifest.xml"

if [[ ! -d "$ROOT/app/android" ]]; then
  echo "android/ missing; skip bitchat mesh patch" >&2
  exit 0
fi

needed=(
  BitchatMeshPackage.kt
  BitchatMeshModule.kt
  BitchatMeshNative.kt
  BitchatMeshRadio.kt
  BitchatMeshGattServer.kt
  BitchatMeshAdvertiser.kt
  BitchatMeshScanner.kt
  BitchatMeshForegroundService.kt
  BitchatMeshUuids.kt
  BitchatMeshTxQueue.kt
  BitchatMeshMediaStore.kt
  BitchatMeshNotify.kt
  BitchatMeshImageCompress.kt
)
for f in "${needed[@]}"; do
  if [[ ! -f "$SRC/$f" ]]; then
    echo "missing tracked mesh source $SRC/$f" >&2
    exit 1
  fi
done

mkdir -p "$JAVA_DIR"
for f in "${needed[@]}"; do
  cp -f "$SRC/$f" "$JAVA_DIR/$f"
done

python3 - "$MAIN_APP" "$MANIFEST" <<'PY'
from pathlib import Path
import re
import sys

main_path = Path(sys.argv[1])
manifest_path = Path(sys.argv[2])
if not main_path.is_file():
    raise SystemExit(f"MainApplication missing: {main_path}")
text = main_path.read_text()
pair_line = "          add(PairGattServerPackage())"
mesh_line = "          add(BitchatMeshPackage())"
if "BitchatMeshPackage()" not in text:
    if pair_line not in text:
        raise SystemExit("PairGattServerPackage() missing; run patch-pair-gatt-server.sh first")
    text = text.replace(pair_line, pair_line + "\n" + mesh_line, 1)
    main_path.write_text(text)
    print(f"registered BitchatMeshPackage in {main_path}")
else:
    print("BitchatMeshPackage already registered")
text = main_path.read_text()
if "PairGattServerPackage()" not in text or "BitchatMeshPackage()" not in text:
    raise SystemExit("MainApplication.kt must register both PairGattServerPackage and BitchatMeshPackage")

if not manifest_path.is_file():
    raise SystemExit(f"AndroidManifest missing: {manifest_path}")
man = manifest_path.read_text()

def ensure_permission(xml: str, name: str, extra: str = "") -> str:
    needle = f'android:name="{name}"'
    if needle in xml:
        return xml
    tag = f'  <uses-permission android:name="{name}"{extra}/>\n'
    return xml.replace("<application", tag + "  <application", 1) if "<application" in xml else xml + tag

man = ensure_permission(man, "android.permission.FOREGROUND_SERVICE")
man = ensure_permission(man, "android.permission.FOREGROUND_SERVICE_CONNECTED_DEVICE")
man = ensure_permission(man, "android.permission.POST_NOTIFICATIONS")
man = ensure_permission(man, "android.permission.BLUETOOTH_CONNECT")
man = ensure_permission(man, "android.permission.BLUETOOTH_ADVERTISE")

# BLUETOOTH_SCAN must carry neverForLocation even if the bare permission already exists.
scan_re = re.compile(
    r"<uses-permission\b[^>]*android:name=\"android.permission.BLUETOOTH_SCAN\"[^>]*/>",
    re.S,
)
scan_block = (
    '  <uses-permission\n'
    '    android:name="android.permission.BLUETOOTH_SCAN"\n'
    '    android:usesPermissionFlags="neverForLocation"\n'
    '    tools:targetApi="s"/>'
)
if scan_re.search(man):
    def add_flag(m):
        block = m.group(0)
        if "neverForLocation" in block:
            return block
        if "usesPermissionFlags" in block:
            return block
        return scan_block
    man = scan_re.sub(add_flag, man, count=1)
else:
    man = man.replace("<application", scan_block + "\n  <application", 1)

service = (
    '    <service\n'
    '      android:name=".BitchatMeshForegroundService"\n'
    '      android:exported="false"\n'
    '      android:foregroundServiceType="connectedDevice"/>\n'
)
if "BitchatMeshForegroundService" not in man:
    if "</application>" not in man:
        raise SystemExit("AndroidManifest.xml missing </application>")
    man = man.replace("</application>", service + "  </application>", 1)

manifest_path.write_text(man)
print(f"patched mesh permissions and service into {manifest_path}")
PY

if [[ -f "$PROGUARD" ]]; then
  if ! grep -q 'app.basic.wallet.BitchatMesh' "$PROGUARD"; then
    cat >> "$PROGUARD" <<'EOF'

# BLE mesh (bitchat GATT central + peripheral)
-keep class app.basic.wallet.BitchatMesh** { *; }
-keep class app.basic.wallet.BitchatMeshNative { *; }
EOF
    echo "appended BitchatMesh ProGuard keeps"
  fi
fi

python3 - "$MAIN_ACTIVITY_KT" "$MAIN_ACTIVITY_JAVA" <<'PY'
from pathlib import Path
import sys

kt = Path(sys.argv[1])
java = Path(sys.argv[2])
path = kt if kt.is_file() else java if java.is_file() else None
if path is None:
    raise SystemExit("MainActivity missing")
text = path.read_text()
if "onNewIntent" in text and "setIntent" in text:
    print(f"MainActivity already handles onNewIntent in {path}")
    raise SystemExit(0)
if path.suffix == ".kt":
    if "import android.content.Intent" not in text:
        text = text.replace("import android.os.Bundle", "import android.content.Intent\nimport android.os.Bundle", 1)
        if "import android.content.Intent" not in text:
            text = "import android.content.Intent\n" + text
    needle = "class MainActivity"
    idx = text.find(needle)
    if idx < 0:
        raise SystemExit("MainActivity class missing")
    brace = text.find("{", idx)
    insert = """
  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
  }
"""
    text = text[: brace + 1] + insert + text[brace + 1 :]
else:
    if "import android.content.Intent;" not in text:
        text = text.replace("import android.os.Bundle;", "import android.content.Intent;\nimport android.os.Bundle;", 1)
    needle = "class MainActivity"
    idx = text.find(needle)
    brace = text.find("{", idx)
    insert = """
  @Override
  public void onNewIntent(Intent intent) {
    super.onNewIntent(intent);
    setIntent(intent);
  }
"""
    text = text[: brace + 1] + insert + text[brace + 1 :]
path.write_text(text)
print(f"patched MainActivity onNewIntent into {path}")
PY

echo "bitchat mesh patched into android/"
