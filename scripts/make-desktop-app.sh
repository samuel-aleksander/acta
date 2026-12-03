#!/bin/zsh
# Create ~/Desktop/Acta.app, which opens Acta (starting the server if needed).
# Usage: scripts/make-desktop-app.sh [path/to/Acta.app]
set -e
ROOT="${0:A:h:h}"
APP="${1:-$HOME/Desktop/Acta.app}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

rm -rf "$APP"
osacompile -o "$APP" -e "do shell script quoted form of \"$ROOT/scripts/open-acta.sh\" & \" &> /dev/null\""

# Icon: the 📜 emoji the web app uses as its favicon.
cat > "$TMP/icon.swift" <<'SWIFT'
import AppKit
let size = 1024.0
let img = NSImage(size: NSSize(width: size, height: size))
img.lockFocus()
NSColor(calibratedRed: 0.98, green: 0.96, blue: 0.91, alpha: 1).setFill()
NSBezierPath(roundedRect: NSRect(x: 100, y: 100, width: 824, height: 824), xRadius: 185, yRadius: 185).fill()
let s = NSAttributedString(string: "📜", attributes: [.font: NSFont.systemFont(ofSize: 560)])
let b = s.size()
s.draw(at: NSPoint(x: (size - b.width) / 2, y: (size - b.height) / 2))
img.unlockFocus()
let rep = NSBitmapImageRep(data: img.tiffRepresentation!)!
try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))
SWIFT
if swift "$TMP/icon.swift" "$TMP/icon.png" 2>/dev/null; then
  mkdir "$TMP/Acta.iconset"
  for s in 16 32 128 256 512; do
    sips -z $s $s "$TMP/icon.png" --out "$TMP/Acta.iconset/icon_${s}x${s}.png" >/dev/null
    sips -z $((s*2)) $((s*2)) "$TMP/icon.png" --out "$TMP/Acta.iconset/icon_${s}x${s}@2x.png" >/dev/null
  done
  iconutil -c icns "$TMP/Acta.iconset" -o "$APP/Contents/Resources/applet.icns"
  touch "$APP"
fi
echo "Created $APP"
