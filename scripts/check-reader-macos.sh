#!/bin/bash
set -euo pipefail
# Launch Services registers the app, so run only on a disposable macOS runner.
[[ "${RUNNER_ENVIRONMENT:-}" == github-hosted && "$(uname)" == Darwin ]]
app="$PWD/release/mac-arm64/NeoRead.app"
profile="$(mktemp -d)"
# Electron's browser profile switch does not guarantee app.getPath("userData").
db="$HOME/Library/Application Support/NeoRead/library/neoread.sqlite"
[[ ! -e "$db" ]]
plutil -extract CFBundleDocumentTypes json -o - "$app/Contents/Info.plist" |
  node -e 'require("node:assert")(JSON.parse(require("node:fs").readFileSync(0)).some(d => d.LSItemContentTypes.includes("com.adobe.pdf") && d.LSHandlerRank === "Alternate"))'
(
  cd apps/web
  node --input-type=module - "$profile" <<'JS'
import { PDFDocument } from "pdf-lib";
import { writeFile } from "node:fs/promises";
for (const name of ["first", "second", "third"]) {
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText(name);
  await writeFile(process.argv[2] + "/" + name + ".pdf", await pdf.save());
}
JS
)
wait_for_documents() {
  for ((i=0; i<90; i++)); do
    if [[ -f "$db" && "$(sqlite3 -readonly "$db" "SELECT count(*) FROM documents WHERE type='pdf'")" == "$1" ]]; then
      return
    fi
    sleep 1
  done
  echo "Timed out waiting for $1 imported PDFs" >&2
  exit 1
}
open -a "$app" "$profile/first.pdf"
for ((i=0; i<60; i++)); do
  if [[ -f "$db" ]]; then break; fi
  server="$(pgrep -f "$app/Contents/Resources/bin/neoread-server" | head -1 || true)"
  if [[ -n "$server" ]]; then
    actual="$(lsof -p "$server" -Fn | sed -n 's/^n\(.*\/library\/neoread.sqlite\)$/\1/p' | head -1 || true)"
    if [[ -n "$actual" ]]; then db="$actual"; break; fi
  fi
  sleep 1
done
if [[ ! -f "$db" ]]; then
  echo "NeoRead did not create the hosted runner library" >&2
  pgrep -fl "$app/Contents/" | cut -d' ' -f1 || true
  exit 1
fi
wait_for_documents 1
open -a "$app" "$profile/"*.pdf
wait_for_documents 3
osascript -e 'tell application id "io.github.cynicalight.neoread" to quit'
for ((i=0; i<30; i++)); do
  if ! pgrep -f "$app/Contents/" >/dev/null; then
    [[ "$(sqlite3 -readonly "$db" 'SELECT count(*) FROM documents')" == 3 ]]
    exit 0
  fi
  sleep 1
done
echo "Packaged reader processes still running" >&2
exit 1
