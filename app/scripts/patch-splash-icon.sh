#!/usr/bin/env bash
# Give the Android 12+ splash icon an explicit square size after prebuild.
# A square PNG drawn with no intrinsic square bounds is stretched on device.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
RES="$ROOT/app/android/app/src/main/res"
STYLES="$RES/values/styles.xml"
ICON="$RES/drawable/splashscreen_icon.xml"

if [[ ! -d "$ROOT/app/android" ]]; then
  echo "android/ missing; skip splash icon patch" >&2
  exit 0
fi

if [[ ! -f "$STYLES" ]]; then
  echo "missing $STYLES" >&2
  exit 1
fi

mkdir -p "$RES/drawable"
cat > "$ICON" << 'EOF'
<?xml version="1.0" encoding="utf-8"?>
<layer-list xmlns:android="http://schemas.android.com/apk/res/android">
  <item
    android:width="288dp"
    android:height="288dp"
    android:gravity="center">
    <bitmap
      android:gravity="center"
      android:src="@drawable/splashscreen_logo" />
  </item>
</layer-list>
EOF

python3 - << PY
from pathlib import Path
p = Path("$STYLES")
text = p.read_text()
if "windowSplashScreenAnimatedIcon" not in text:
    raise SystemExit("styles.xml missing windowSplashScreenAnimatedIcon")
text = text.replace(
    '<item name="windowSplashScreenAnimatedIcon">@drawable/splashscreen_logo</item>',
    '<item name="windowSplashScreenAnimatedIcon">@drawable/splashscreen_icon</item>',
)
if "@drawable/splashscreen_icon" not in text:
    raise SystemExit("failed to point splash theme at splashscreen_icon")
p.write_text(text)
print("splash icon patched")
PY

python3 - << PY
import struct
from pathlib import Path
root = Path("$RES")
found = 0
for png in sorted(root.glob("drawable-*/splashscreen_logo.png")):
    data = png.read_bytes()
    width, height = struct.unpack(">II", data[16:24])
    if width != height or width <= 0:
        raise SystemExit(f"{png} is not square: {width}x{height}")
    found += 1
if found == 0:
    raise SystemExit("no splashscreen_logo.png after prebuild")
print(f"splash logos square: {found}")
PY
