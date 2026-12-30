#!/bin/bash
# 编译 bmsync，打包成 BookmarkSync.app，安装到 /Applications，并注册后台服务与 Chrome native host。
# 以前装在 ~/Applications 的旧副本会先注销并移到废纸篓（同步数据保留）。
# 用法：scripts/build-app.sh [--no-install] [--test]
#   CODESIGN_ID="Apple Development: ..."  指定签名身份（默认自动找 Apple Development，找不到则 ad-hoc）
#   MAX_APP_SIZE_BYTES=2000000          已签名 App 的文件总大小上限（十进制字节）
# Release 使用 -Osize，符号剥离前将 dSYM 保留在 build/symbols/<版本>/，不放入 App。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NATIVE="$ROOT/native"
BUILD="$ROOT/build"
APP_NAME="BookmarkSync.app"
DEST_DIR="/Applications"
DEST="$DEST_DIR/$APP_NAME"
DO_INSTALL=1
DO_TEST=0
MAX_APP_SIZE_BYTES="${MAX_APP_SIZE_BYTES:-2000000}"
if ! [[ "$MAX_APP_SIZE_BYTES" =~ ^[1-9][0-9]*$ ]]; then
  echo "MAX_APP_SIZE_BYTES 必须为正整数字节数" >&2
  exit 2
fi
for a in "$@"; do
  case "$a" in
    --no-install) DO_INSTALL=0 ;;
    --test) DO_TEST=1 ;;
  esac
done

cd "$NATIVE"
RELEASE_FLAGS=(-c release -Xswiftc -Osize)
if [ "$DO_TEST" = 1 ]; then
  echo "==> swift test ${RELEASE_FLAGS[*]}"
  swift test "${RELEASE_FLAGS[@]}"
fi
echo "==> swift build ${RELEASE_FLAGS[*]}"
# Executables have no external clients. Hide exports while keeping separate dSYMs.
swift build "${RELEASE_FLAGS[@]}" -Xlinker -no_exported_symbols
BINDIR="$(swift build "${RELEASE_FLAGS[@]}" --show-bin-path)"
BIN="$BINDIR/bmsync"
APPBIN="$BINDIR/BookmarkSync"
VERSION="$("$BIN" version)"

# Keep matching debug symbols outside the app, so stripped release crash reports can
# still be symbolicated. Some SwiftPM backends create dSYMs; others need dsymutil.
SYMBOLS="$BUILD/symbols/$VERSION"
mkdir -p "$SYMBOLS"
for name in BookmarkSync bmsync; do
  rm -rf "$SYMBOLS/$name.dSYM"
  if [ -d "$BINDIR/$name.dSYM" ]; then
    ditto "$BINDIR/$name.dSYM" "$SYMBOLS/$name.dSYM"
  else
    xcrun dsymutil "$BINDIR/$name" -o "$SYMBOLS/$name.dSYM"
  fi
done
xcrun dwarfdump --uuid "$APPBIN" "$BIN" > "$SYMBOLS/UUIDS.txt"
echo "==> 调试符号已保存到 $SYMBOLS"

echo "==> 打包 $APP_NAME ($VERSION)"
rm -rf "$BUILD/$APP_NAME"
mkdir -p "$BUILD/$APP_NAME/Contents/MacOS" "$BUILD/$APP_NAME/Contents/Resources"
cp "$BIN" "$BUILD/$APP_NAME/Contents/MacOS/bmsync"
cp "$APPBIN" "$BUILD/$APP_NAME/Contents/MacOS/BookmarkSync"
# Only strip packaged copies, after saving dSYMs and before signing either binary.
# Keep global symbols and runtime metadata; remove debug/local symbol table entries.
xcrun strip -S -x "$BUILD/$APP_NAME/Contents/MacOS/bmsync" "$BUILD/$APP_NAME/Contents/MacOS/BookmarkSync"
cp "$NATIVE/Resources/engine.js" "$BUILD/$APP_NAME/Contents/Resources/engine.js"
# the sync UI is shared with the browser extension
mkdir -p "$BUILD/$APP_NAME/Contents/Resources/web/ui" "$BUILD/$APP_NAME/Contents/Resources/web/icons"
cp "$ROOT/extension/ui/"* "$BUILD/$APP_NAME/Contents/Resources/web/ui/"
cp "$ROOT/extension/icons/"* "$BUILD/$APP_NAME/Contents/Resources/web/icons/" 2>/dev/null || true
if [ -d "$NATIVE/Resources/AppIcon.iconset" ]; then
  iconutil -c icns "$NATIVE/Resources/AppIcon.iconset" -o "$BUILD/$APP_NAME/Contents/Resources/AppIcon.icns"
fi
cat > "$BUILD/$APP_NAME/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>com.mars.davie-01.BookmarkSync</string>
  <key>CFBundleName</key><string>BookmarkSync</string>
  <key>CFBundleDisplayName</key><string>BookmarkSync</string>
  <key>CFBundleExecutable</key><string>BookmarkSync</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleVersion</key><string>$VERSION</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>LSUIElement</key><true/>
  <key>NSSupportsAutomaticTermination</key><false/>
  <key>NSHumanReadableCopyright</key><string>Personal use</string>
</dict>
</plist>
PLIST

# Background agent embedded in the bundle, registered with SMAppService by `bmsync install`
mkdir -p "$BUILD/$APP_NAME/Contents/Library/LaunchAgents"
cat > "$BUILD/$APP_NAME/Contents/Library/LaunchAgents/com.mars.davie-01.BookmarkSync.sync.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.mars.davie-01.BookmarkSync.sync</string>
  <key>BundleProgram</key><string>Contents/MacOS/BookmarkSync</string>
  <key>ProgramArguments</key><array><string>BookmarkSync</string><string>agent</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>AssociatedBundleIdentifiers</key><array><string>com.mars.davie-01.BookmarkSync</string></array>
</dict>
</plist>
PLIST

IDENTITY="${CODESIGN_ID:-}"
if [ -z "$IDENTITY" ]; then
  IDENTITY="$(security find-identity -v -p codesigning 2>/dev/null | sed -n 's/.*"\(Apple Development[^"]*\)".*/\1/p' | head -1 || true)"
fi
# bmsync is a second binary inside Contents/MacOS (agent + native host + CLI); nested code
# has to be signed before the bundle, or launchd refuses to spawn it (OS_REASON_CODESIGNING).
if [ -n "$IDENTITY" ]; then
  echo "==> codesign: $IDENTITY"
else
  IDENTITY="-"
  echo "==> codesign: ad-hoc（注意：每次重新编译后都需要在「完全磁盘访问权限」里重新勾选）"
fi
codesign --force --sign "$IDENTITY" --identifier com.mars.davie-01.BookmarkSync.helper "$BUILD/$APP_NAME/Contents/MacOS/bmsync"
codesign --force --sign "$IDENTITY" --identifier com.mars.davie-01.BookmarkSync "$BUILD/$APP_NAME"
codesign --verify --strict --deep "$BUILD/$APP_NAME"
echo "✓ 签名校验通过"

# Measure the entire signed bundle, including resources and signatures, in bytes.
# Filesystem block usage varies by volume and is not the release size budget.
APP_BYTES="$(find "$BUILD/$APP_NAME" -type f -exec stat -f '%z' {} + | awk '{total += $1} END {printf "%.0f", total}')"
awk -v size="$APP_BYTES" -v limit="$MAX_APP_SIZE_BYTES" \
  'BEGIN {printf "==> App 文件总大小：%d bytes（%.3f MB），上限 %d bytes\n", size, size / 1000000, limit}'
if [ "$APP_BYTES" -gt "$MAX_APP_SIZE_BYTES" ]; then
  echo "App 超出体积上限，已停止安装或发布打包。" >&2
  exit 1
fi

[ "$DO_INSTALL" = 1 ] || { echo "已生成 $BUILD/$APP_NAME"; exit 0; }

echo "==> 安装到 $DEST"
mkdir -p "$DEST_DIR"
LSREGISTER=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
# Builds before 1.0.0 installed into ~/Applications. Retire that copy first, or there are two
# BookmarkSyncs (Login Items, Spotlight, Full Disk Access) and the old one's agent, finding
# its bundle gone, would uninstall everything 15 minutes later. Its own uninstall only
# unregisters the service it registered and removes its browser manifests: sync data stays.
OLD_DEST="$HOME/Applications/$APP_NAME"
if [ "$OLD_DEST" != "$DEST" ] && [ -d "$OLD_DEST" ]; then
  echo "==> 移走旧位置的 $OLD_DEST"
  pkill -TERM -f "$OLD_DEST/Contents/MacOS/" 2>/dev/null || true # its app, temporary agents, browser relays
  sleep 1
  open -W -n "$OLD_DEST" --args uninstall >/dev/null 2>&1 || true
  launchctl bootout "gui/$(id -u)/com.mars.davie-01.BookmarkSync.sync" 2>/dev/null || true
  # the resident agent runs as "BookmarkSync agent": find any still running from the old copy
  for p in $(pgrep -f "BookmarkSync|bmsync" || true); do
    exe="$(lsof -a -p "$p" -d txt -Fn 2>/dev/null | awk '/^n/ {print substr($0, 2); exit}')"
    case "$exe" in "$OLD_DEST"/*) kill -KILL "$p" 2>/dev/null || true ;; esac
  done
  "$LSREGISTER" -u "$OLD_DEST" >/dev/null 2>&1 || true
  mv "$OLD_DEST" "$HOME/.Trash/BookmarkSync-$(date +%Y%m%d-%H%M%S).app"
fi
launchctl kill TERM "gui/$(id -u)/com.mars.davie-01.BookmarkSync.agent" 2>/dev/null || true
launchctl kill TERM "gui/$(id -u)/com.mars.davie-01.BookmarkSync.sync" 2>/dev/null || true
launchctl kill TERM "gui/$(id -u)/local.bookmarksync.sync" 2>/dev/null || true
rm -rf "$DEST"
cp -R "$BUILD/$APP_NAME" "$DEST"
# let LaunchServices know the bundle (name + icon for 登录项与扩展 / 完全磁盘访问权限)
"$LSREGISTER" -f "$DEST" >/dev/null 2>&1 || true
# register as the app itself (SMAppService refuses registrations attributed to Terminal)
REG=$(mktemp); open -W -n --stdout "$REG" --stderr "$REG" "$DEST" --args install; cat "$REG"; rm -f "$REG"
echo
"$DEST/Contents/MacOS/bmsync" status || true
cat <<MSG

完成。首次安装还需要两步：
  1. 系统设置 → 隐私与安全性 → 完全磁盘访问权限 → 点「+」加入 $DEST 并勾选
     （可执行：open "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"）
     然后：launchctl kickstart -k gui/\$(id -u)/com.mars.davie-01.BookmarkSync.sync
  2. 从 Chrome 应用商店安装扩展：https://chromewebstore.google.com/detail/eikjhejilbjkpaldcigpmeebhnpcgbmi
     （调试源码时：打开 chrome://extensions → 开启「开发者模式」→「加载已解压的扩展程序」→ 选择 ${ROOT}/extension）
MSG
