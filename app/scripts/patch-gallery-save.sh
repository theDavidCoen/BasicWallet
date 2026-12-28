#!/usr/bin/env bash
# Inject GallerySave into the gitignored Expo android/ tree.
# Must run after patch-pair-gatt-server.sh so PackageList already registers pair GATT.
# Does not add a picker-leave module and does not edit app/native/bitchat-mesh.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SRC="$ROOT/app/native/gallery-save"
JAVA_DIR="$ROOT/app/android/app/src/main/java/app/basic/wallet"
MAIN_APP="$JAVA_DIR/MainApplication.kt"
PROGUARD="$ROOT/app/android/app/proguard-rules.pro"

if [[ ! -d "$ROOT/app/android" ]]; then
  echo "android/ missing; skip gallery save patch" >&2
  exit 0
fi

if [[ ! -f "$SRC/GallerySaveModule.kt" || ! -f "$SRC/GallerySavePackage.kt" ]]; then
  echo "missing tracked gallery sources under app/native/gallery-save" >&2
  exit 1
fi

mkdir -p "$JAVA_DIR"
cp -f "$SRC/GallerySaveModule.kt" "$JAVA_DIR/GallerySaveModule.kt"
cp -f "$SRC/GallerySavePackage.kt" "$JAVA_DIR/GallerySavePackage.kt"

python3 - "$MAIN_APP" <<'PY'
from pathlib import Path
import sys

path = Path(sys.argv[1])
if not path.is_file():
    raise SystemExit(f"MainApplication missing: {path}")
text = path.read_text()
pair_line = "          add(PairGattServerPackage())"
gallery_line = "          add(GallerySavePackage())"
if "PairGattServerPackage()" not in text:
    raise SystemExit("PairGattServerPackage() missing; run patch-pair-gatt-server.sh first")
if "GallerySavePackage()" in text:
    print("GallerySavePackage already registered")
else:
    if pair_line not in text:
        raise SystemExit("could not find add(PairGattServerPackage()) to register GallerySavePackage")
    text = text.replace(pair_line, pair_line + "\n" + gallery_line, 1)
    path.write_text(text)
    print(f"registered GallerySavePackage in {path}")
text = path.read_text()
if "PairGattServerPackage()" not in text or "GallerySavePackage()" not in text:
    raise SystemExit("MainApplication.kt must register PairGattServerPackage and GallerySavePackage")
PY

if [[ -f "$PROGUARD" ]] && ! grep -q 'GallerySave' "$PROGUARD"; then
  cat >> "$PROGUARD" <<'EOF'

# Chat image gallery save
-keep class app.basic.wallet.GallerySave* { *; }
EOF
  echo "appended GallerySave ProGuard keeps"
fi

echo "gallery save patched into android/"
