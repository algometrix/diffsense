#!/bin/sh
# Checks the built extension in a real VS Code with an empty profile, one window per folder.
# Usage: host-check.sh <output.jsonl> <folder> [<folder> ...]   (build first)
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
code=${VSCODE_BIN:-"/Applications/Visual Studio Code.app/Contents/MacOS/Electron"}
[ -x "$code" ] || code="/Applications/Visual Studio Code.app/Contents/MacOS/Code"
out=$1; shift
profile=$(mktemp -d /tmp/diffsense-host.XXXX)
trap 'rm -rf "$profile"' EXIT
mkdir -p "$profile/user/User"
echo '{"git.autofetch": false, "telemetry.telemetryLevel": "off", "update.mode": "none", "window.restoreWindows": "none"}' > "$profile/user/User/settings.json"
for folder in "$@"; do
  HOST_CHECK_ROOT=$(git -C "$folder" rev-parse --show-toplevel) HOST_CHECK_OUT=$out \
    "$code" "$folder" --user-data-dir="$profile/user" --extensions-dir="$profile/extensions" \
    --extensionDevelopmentPath="$here" --extensionTestsPath="$here/scripts/host-check.cjs" \
    --disable-workspace-trust --skip-welcome --skip-release-notes --disable-updates > "$profile/log" 2>&1 || tail -5 "$profile/log"
done
