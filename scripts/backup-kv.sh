#!/usr/bin/env bash
# Dump every key in the production ANCHOR_KV namespace to backup/kv-<timestamp>.json
# as a flat {"key": "value", ...} object — the same shape as
# backup/kv-2026-03-25-163808.json, which scripts/restore-from-backup.py consumes.
#
# Usage: npm run backup            (or: bash scripts/backup-kv.sh)
#
# Values come from `wrangler kv bulk get` in batches of 100 keys (the API's
# per-request cap; wrangler sends one request for whatever it is given). Bulk
# get is "open beta" and its output shape is undocumented, so two of its values
# are compared against single gets before any are trusted. Every key bulk did
# not return, or all of them if the comparison fails, is fetched with one
# `wrangler kv key get` per key (~1.2 s each).
#
# A single get that returns 404 means the key was listed but has since expired
# (short-TTL keys: rl:, ip:, login:, …) or been deleted. It is skipped and named
# in the output if its listed expiration has passed or a fresh listing no longer
# has it. Any other error is retried; a key that still cannot be read fails the
# run with its error printed, and no backup file is written.
set -euo pipefail

NAMESPACE_ID="813539ddad014d25b787ecb551dbe51b"
BULK_MAX=100                             # keys per bulk get request
RETRIES=3                                # attempts per single get
RETRY_SLEEP="${BACKUP_RETRY_SLEEP:-5}"   # whole seconds; backoff is attempt × this
STAMP="$(date -u +%Y-%m-%d-%H%M%S)"
OUT="backup/kv-${STAMP}.json"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

mkdir -p backup

# wrangler kv <args> against the prod namespace. stdin is closed so wrangler
# can never swallow the key list a calling loop is reading.
wr() { npx wrangler kv "$@" --namespace-id "$NAMESPACE_ID" --remote < /dev/null; }

# Read one key into $TMP/val. Returns 0 on success, 1 on 404 (not retried),
# 2 on any other error after $RETRIES attempts; the error text is in $TMP/err.
fetch_key() {
  local attempt
  for attempt in $(seq 1 "$RETRIES"); do
    wr key get "$1" > "$TMP/val" 2> "$TMP/err" && return 0
    grep -q ' - 404: ' "$TMP/err" && return 1
    [ "$attempt" -lt "$RETRIES" ] && sleep $(( attempt * RETRY_SLEEP ))
  done
  return 2
}

# Fetch one key and file the result: the value into pairs.ndjson, a 404 into
# gone.txt, any other error into failed.txt.
get_into_pairs() {
  local rc=0
  fetch_key "$1" || rc=$?
  case "$rc" in
    0) node -e '
         const fs = require("fs");
         const rec = { key: process.argv[1], value: fs.readFileSync(process.argv[2], "utf8") };
         fs.appendFileSync(process.argv[3], JSON.stringify(rec) + "\n");
       ' "$1" "$TMP/val" "$TMP/pairs.ndjson" ;;
    1) printf '%s\n' "$1" >> "$TMP/gone.txt" ;;
    *) printf '%s  %s\n' "$1" "$(tr '\n' ' ' < "$TMP/err" | cut -c1-300)" >> "$TMP/failed.txt" ;;
  esac
}

echo "Listing keys..."
wr key list > "$TMP/list.json"
EXPECTED="$(node -e '
  const fs = require("fs");
  const names = JSON.parse(fs.readFileSync(process.argv[1], "utf8")).map(e => e.name);
  fs.writeFileSync(process.argv[2], JSON.stringify(names));
  fs.writeFileSync(process.argv[3], names.map(k => k + "\n").join(""));
  console.log(names.length);
' "$TMP/list.json" "$TMP/keys.json" "$TMP/keys.txt")"
echo "$EXPECTED keys"

echo "Fetching values (bulk, $BULK_MAX keys per request)..."
node -e '
  const fs = require("fs");
  const [keysFile, dir, max] = [process.argv[1], process.argv[2], Number(process.argv[3])];
  const keys = JSON.parse(fs.readFileSync(keysFile, "utf8"));
  for (let i = 0; i * max < keys.length; i++)
    fs.writeFileSync(`${dir}/chunk-${String(i).padStart(4, "0")}.json`,
                     JSON.stringify(keys.slice(i * max, (i + 1) * max)));
' "$TMP/keys.json" "$TMP" "$BULK_MAX"
for chunk in "$TMP"/chunk-*.json; do
  [ -e "$chunk" ] || continue   # no keys at all: the glob matched nothing
  if ! wr bulk get "$chunk" > "$chunk.out" 2> "$chunk.err"; then
    echo "  bulk get failed for $(basename "$chunk"): $(tr '\n' ' ' < "$chunk.err" | cut -c1-300)"
    rm -f "$chunk.out"
  fi
done
node -e '
  const fs = require("fs");
  const [keysFile, dir, bulkOut, todoOut] = process.argv.slice(1);
  const keys = JSON.parse(fs.readFileSync(keysFile, "utf8"));
  const got = new Map();
  let odd = 0;
  for (const f of fs.readdirSync(dir).filter(f => /^chunk-\d+\.json\.out$/.test(f)).sort()) {
    // wrangler prints the JSON and then "\nSuccess!": parse first "{" to last "}"
    const raw = fs.readFileSync(`${dir}/${f}`, "utf8");
    const a = raw.indexOf("{"), b = raw.lastIndexOf("}");
    let values;
    try { values = a >= 0 && b > a ? JSON.parse(raw.slice(a, b + 1)) : null; } catch { values = null; }
    if (!values || typeof values !== "object") { console.log(`  ${f}: output did not parse`); continue; }
    for (const [k, v] of Object.entries(values)) {
      // The stored string, bare or as {value, metadata?, expiration?}; null
      // (missing) or value: null is left for a single get. Anything else means
      // the values were JSON-decoded, which can change strings too.
      const isWrapper = v && typeof v === "object" && !Array.isArray(v) &&
        Object.keys(v).every(p => ["value", "metadata", "expiration"].includes(p));
      const s = isWrapper ? v.value : v;
      if (typeof s === "string") got.set(k, s);
      else if (s !== null) odd++;
    }
  }
  if (odd) {
    console.log(`  bulk get returned ${odd} non-text values (JSON-decoded?): ignoring all bulk results`);
    got.clear();
  }
  const pairs = [], todo = [];
  for (const k of keys) {
    if (got.has(k)) pairs.push(JSON.stringify({ key: k, value: got.get(k) }) + "\n");
    else todo.push(k + "\n");
  }
  fs.writeFileSync(bulkOut, pairs.join(""));
  fs.writeFileSync(todoOut, todo.join(""));
  console.log(`bulk get: ${pairs.length} of ${keys.length} keys`);
' "$TMP/keys.json" "$TMP" "$TMP/bulk.ndjson" "$TMP/todo.txt"

if [ -s "$TMP/bulk.ndjson" ]; then
  # Confirm the bulk output was read correctly before using any of it: the
  # first page: and profile: values must match what a single get returns.
  spot="$(node -e '
    const keys = require("fs").readFileSync(process.argv[1], "utf8")
      .split("\n").filter(Boolean).map(l => JSON.parse(l).key);
    const pick = ["page:", "profile:"].map(p => keys.find(k => k.startsWith(p))).filter(Boolean);
    console.log((pick.length ? pick : keys.slice(0, 1)).join("\n"));
  ' "$TMP/bulk.ndjson")"
  trusted=1
  while IFS= read -r key; do
    rc=0
    fetch_key "$key" || rc=$?
    if [ "$rc" -ne 0 ] || ! node -e '
         const fs = require("fs");
         const [key, file, bulk] = process.argv.slice(1);
         const single = fs.readFileSync(file, "utf8");
         const rec = fs.readFileSync(bulk, "utf8").split("\n").filter(Boolean)
           .map(l => JSON.parse(l)).find(r => r.key === key);
         process.exit(rec && rec.value === single ? 0 : 1);
       ' "$key" "$TMP/val" "$TMP/bulk.ndjson"; then
      echo "  spot check failed for $key (single get rc=$rc)"
      trusted=0
    fi
  done <<< "$spot"
  if [ "$trusted" -eq 0 ]; then
    echo "bulk values not confirmed by single gets: ignoring them"
    : > "$TMP/bulk.ndjson"
    cp "$TMP/keys.txt" "$TMP/todo.txt"
  fi
fi

cp "$TMP/bulk.ndjson" "$TMP/pairs.ndjson"
: > "$TMP/gone.txt"
: > "$TMP/failed.txt"
: > "$TMP/skipped.txt"
if [ -s "$TMP/todo.txt" ]; then
  echo "Fetching $(( $(wc -l < "$TMP/todo.txt") )) keys one at a time..."
  while IFS= read -r key; do get_into_pairs "$key"; done < "$TMP/todo.txt"
fi

if [ -s "$TMP/gone.txt" ]; then
  # 404s: skip a key if its listed expiration has passed or a fresh listing no
  # longer has it. One still listed and unexpired gets one more try.
  wr key list > "$TMP/list2.json"
  node -e '
    const fs = require("fs");
    const [list1, list2, gone, skipOut, retryOut] = process.argv.slice(1);
    const exp = new Map(JSON.parse(fs.readFileSync(list1, "utf8")).map(e => [e.name, e.expiration]));
    const listed = new Set(JSON.parse(fs.readFileSync(list2, "utf8")).map(e => e.name));
    const now = Date.now() / 1000;
    const skip = [], retry = [];
    for (const k of fs.readFileSync(gone, "utf8").split("\n").filter(Boolean)) {
      const expired = typeof exp.get(k) === "number" && exp.get(k) <= now + 60;
      (expired || !listed.has(k) ? skip : retry).push(k + "\n");
    }
    fs.writeFileSync(skipOut, skip.join(""));
    fs.writeFileSync(retryOut, retry.join(""));
  ' "$TMP/list.json" "$TMP/list2.json" "$TMP/gone.txt" "$TMP/skipped.txt" "$TMP/retry.txt"
  if [ -s "$TMP/retry.txt" ]; then
    sleep "$RETRY_SLEEP"
    : > "$TMP/gone.txt"
    while IFS= read -r key; do get_into_pairs "$key"; done < "$TMP/retry.txt"
    while IFS= read -r key; do
      printf '%s  still listed and unexpired, but get returns 404\n' "$key" >> "$TMP/failed.txt"
    done < "$TMP/gone.txt"
  fi
fi

if [ -s "$TMP/failed.txt" ]; then
  echo "ERROR: could not read $(( $(wc -l < "$TMP/failed.txt") )) keys; no backup written:" >&2
  sed 's/^/  /' "$TMP/failed.txt" >&2
  exit 1
fi

SKIPPED=$(( $(wc -l < "$TMP/skipped.txt") ))
if [ "$SKIPPED" -gt 0 ]; then
  echo "skipped $SKIPPED keys that expired or were deleted after listing: $(head -20 "$TMP/skipped.txt" | tr '\n' ' ')"
fi

node -e '
  const fs = require("fs");
  const [pairs, out, expected, skipped] = process.argv.slice(1);
  const obj = {};
  for (const line of fs.readFileSync(pairs, "utf8").split("\n")) {
    if (!line) continue;
    const r = JSON.parse(line); obj[r.key] = r.value;
  }
  const n = Object.keys(obj).length;
  if (n + Number(skipped) !== Number(expected)) {
    console.error(`ERROR: read ${n} keys and skipped ${skipped}, but ${expected} were listed; no backup written`);
    process.exit(1);
  }
  fs.writeFileSync(out + ".tmp", JSON.stringify(obj, null, 2));
  fs.renameSync(out + ".tmp", out);
  const kinds = {};
  for (const k of Object.keys(obj)) { const p = k.split(":")[0]; kinds[p] = (kinds[p] || 0) + 1; }
  console.log("wrote " + out + ": " + n + " keys " + JSON.stringify(kinds));
' "$TMP/pairs.ndjson" "$OUT" "$EXPECTED" "$SKIPPED"
