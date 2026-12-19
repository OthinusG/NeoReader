#!/bin/bash
set -euo pipefail
# Launch Services registers the app, so run only on a disposable macOS runner.
[[ "${RUNNER_ENVIRONMENT:-}" == github-hosted && "$(uname)" == Darwin ]]
app="$PWD/release/mac-arm64/NeoRead.app"
profile="$(mktemp -d)"
db="$profile/library/neoread.sqlite"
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
open -a "$app" "$profile/first.pdf" --args "--user-data-dir=$profile"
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
