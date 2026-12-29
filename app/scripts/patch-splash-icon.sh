#!/usr/bin/env bash
# Give the Android 12+ splash icon an explicit square size after prebuild.
# A square PNG drawn with no intrinsic square bounds is stretched on device.
# The density bitmaps the theme resolves must be the square logos written by
# the current expo-splash-screen config, not leftover full-screen splash art.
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
styles = Path("$STYLES").read_text()
icon = Path("$ICON").read_text()
if "@drawable/splashscreen_icon" not in styles:
    raise SystemExit("splash theme does not use splashscreen_icon")
if "@drawable/splashscreen_logo" not in icon:
    raise SystemExit("splashscreen_icon does not reference splashscreen_logo")

# Current expo-splash-screen config writes a 288dp square canvas at each density.
expected = {
    "mdpi": 288,
    "hdpi": 432,
    "xhdpi": 576,
    "xxhdpi": 864,
    "xxxhdpi": 1152,
}
used = {root / f"drawable-{dens}" / "splashscreen_logo.png" for dens in expected}

# Drop splash bitmaps the Android 12 icon does not resolve. A --no-clean tree
# can keep night or default leftovers after an older splash config.
removed = 0
for path in sorted(root.rglob("splashscreen_logo.png")):
    if path not in used:
        path.unlink()
        removed += 1
for path in sorted(root.rglob("splashscreen_logo.xml")):
    path.unlink()
    removed += 1
for path in sorted(root.rglob("splashscreen_image.png")):
    path.unlink()
    removed += 1
if removed:
    print(f"removed stale splash files: {removed}")

for dens, size in expected.items():
    png = root / f"drawable-{dens}" / "splashscreen_logo.png"
    if not png.is_file():
        raise SystemExit(f"missing splash logo used by the app: {png}")
    data = png.read_bytes()
    width, height = struct.unpack(">II", data[16:24])
    if width != height or width <= 0:
        raise SystemExit(f"{png} is not square: {width}x{height}")
    if width != size:
        raise SystemExit(f"{png} is {width}x{height}, expected {size}x{size}")
print(f"splash logos square: {len(expected)}")
PY
