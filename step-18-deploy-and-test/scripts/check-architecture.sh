#!/usr/bin/env bash
# Fails if the source crosses a boundary in ARCHITECTURE.md. Run it with:
#
#   bash scripts/check-architecture.sh
#
# It prints the rule, the file and the line of each problem. It also fails if a
# folder or an allowed file is missing, if a search has an error, or if a search
# no longer finds the code it is meant to guard: a check that looked at nothing
# must never say "passed".
#
# WHAT IT CANNOT CATCH. It searches text, one line at a time. It doesn't
# understand the code. So it misses:
#   - Anything built from pieces or split over lines: "BE" + "GIN", import("p" + "g").
#   - A new name for the same thing: a package that wraps pg, or an allowed file
#     that exports withConnection, a secret or a raw client under another name.
#   - Wrong code inside an allowed file: src/db/tenant.ts could set the wrong company.
#   - A query that forgets its company, or a tool that uses an ID from its input
#     under another name ("account"). Row-level security and the cross-tenant
#     tests are for that.
#   - A tool input whose schema is written in another folder, or whose ID field
#     is a plain variable ({ orgId }).
#   - env handed over whole, as embedderFor(env) does: the function it is given to
#     could read a secret.
#   - One tool file importing another. The rules allow it.
#   - scripts/ and test/: they connect as the database owner on purpose.
# It can also stop harmless code, such as a message that starts with "Begin".
# Lines that are only a comment are skipped.
#
# These rules are the owner's. Never change a rule and the code it governs in
# the same change.

set -u
export LC_ALL=C
cd "$(dirname "${BASH_SOURCE[0]}")/.." || { echo "ERROR: can't open the step folder"; exit 1; }

problems=0
checked=0
fail() {
  echo "FAIL  $1"
  problems=$((problems + 1))
}

# rule <id> <what the rule says> <pattern> <where> <allowed files> [<exception file> <exception text>]
# Every line in <where> that matches <pattern> must be in an allowed file, or be
# the exception: that file, on a line that also matches the exception text.
rule() {
  local id=$1 says=$2 pattern=$3 where=$4 allowed=$5 except_file=${6:-} except_text=${7:-}
  local path files hits status line file rest text number expected=0 before=$problems
  checked=$((checked + 1))

  for path in $where $allowed $except_file; do
    [ -e "$path" ] || { fail "[$id] $path is missing, so this rule can't be checked"; return; }
  done
  # shellcheck disable=SC2086  # the lists are split on purpose
  files=$(find $where -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.js' -o -name '*.jsx' -o -name '*.mts' -o -name '*.mjs' \)) ||
    { fail "[$id] could not list the files in: $where"; return; }
  [ -n "$files" ] || { fail "[$id] no source files in: $where"; return; }

  # grep answers 0 for "found", 1 for "found nothing" and more for "went wrong".
  # shellcheck disable=SC2086
  hits=$(grep -rnHE --include='*.ts' --include='*.tsx' --include='*.js' --include='*.jsx' --include='*.mts' --include='*.mjs' -e "$pattern" $where)
  status=$?
  [ "$status" -le 1 ] || { fail "[$id] the search failed (grep exit $status)"; return; }

  while IFS= read -r line; do
    [ -n "$line" ] || continue
    file=${line%%:*}
    rest=${line#*:}
    number=${rest%%:*}
    text=${rest#*:}
    [[ $text =~ ^[[:space:]]*(//|\*) ]] && continue
    if [[ " $allowed " == *" $file "* ]]; then
      expected=$((expected + 1))
    elif [ -n "$except_file" ] && [ "$file" = "$except_file" ] && [[ $text =~ $except_text ]]; then
      expected=$((expected + 1))
    else
      fail "[$id] $says"
      echo "      $file:$number: $(printf '%s' "$text" | sed 's/^[[:space:]]*//; s/\r$//' | cut -c1-140)"
    fi
  done <<< "$hits"

  if [ -n "$allowed$except_file" ] && [ "$expected" -eq 0 ]; then
    fail "[$id] the search found nothing even where the code is allowed, so it proves nothing. Was the code moved or renamed?"
  fi
  [ "$problems" -gt "$before" ] || echo "ok    [$id] $says"
}

Q="[\"'\`]" # any quote
TENANT=src/db/tenant.ts
CLIENT=src/db/client.ts

# --- 1. Transactions and the tenant
rule 1a "Only $TENANT begins, commits or rolls back a transaction" \
  "$Q[[:space:]]*([Bb][Ee][Gg][Ii][Nn]|[Cc][Oo][Mm][Mm][Ii][Tt]|[Rr][Oo][Ll][Ll][Bb][Aa][Cc][Kk]|START[[:space:]]+TRANSACTION)([^A-Za-z]|\$)" \
  src "$TENANT" src/imports/store.ts "db\.query\(\"ROLLBACK TO SAVEPOINT import_row\"\)"
# Other settings, such as SET LOCAL hnsw.iterative_scan, can't change the tenant or the rights.
rule 1b "Only $TENANT sets the tenant or the database role" \
  "set_config|app\.tenant_id|SET[[:space:]]+((LOCAL|SESSION)[[:space:]]+)?(ROLE|AUTHORIZATION)|\brow_security\b" src "$TENANT"
rule 1c "Only $TENANT asks for a database connection" \
  "\bwithConnection\b" src "$TENANT $CLIENT"
rule 1d "Only $CLIENT and $TENANT import the database driver" \
  "$Q(pg|pg-[a-z-]+|pg/[^\"']*|postgres|@neondatabase/[^\"']*|cloudflare:sockets)$Q" "src widgets" "$CLIENT $TENANT"

# --- 2. Names that carry the company
rule 2a "Only src/tenant/names.ts builds a name that starts with org:" \
  "${Q}org:" src src/tenant/names.ts
rule 2b "Only src/company/settings.ts uses the CONFIG KV store" \
  "\bCONFIG\b" src src/company/settings.ts
rule 2c "Only src/state/client.ts opens a Durable Object" \
  "\b(getByName|idFromName|idFromString|newUniqueId)\b|exports\.UserState" src src/state/client.ts
rule 2d "Every KV store has a rule here (add one before adding a store)" \
  "bindings\.kv\(" cloudflare.config.ts "" cloudflare.config.ts "^[[:space:]]*CONFIG:"

# --- 3. Secrets
rule 3a "Only src/auth/auth.ts reads BETTER_AUTH_SECRET" \
  "(\.|\[$Q)BETTER_AUTH_SECRET\b" src src/auth/auth.ts
rule 3b "Only src/confirm/confirm.ts reads CONFIRMATION_KEY" \
  "(\.|\[$Q)CONFIRMATION_KEY\b" src src/confirm/confirm.ts
rule 3c "Only $CLIENT reads a database connection string" \
  "\bconnectionString\b" src "$CLIENT"
rule 3d "Only $CLIENT looks up env by a changing name, renames it or copies it" \
  "\benv[[:space:]]*\[|\benv[[:space:]]+as\b|\.\.\.(this\.)?env\b|\}[[:space:]]*=[[:space:]]*(this\.)?env\b|(keys|values|entries|assign|stringify)\((this\.)?env\b|process\.env" src "$CLIENT"
rule 3e "Every secret has a rule here (add one before adding a secret)" \
  "bindings\.secret\(" cloudflare.config.ts "" cloudflare.config.ts "^[[:space:]]*(BETTER_AUTH_SECRET|CONFIRMATION_KEY):"

# --- 4. Which folder imports which
rule 4a "Only $TENANT imports $CLIENT" \
  "$Q[^\"']*db/client(\.ts)?$Q" "src widgets" ""
rule 4b "Inside src/db, only $TENANT imports $CLIENT" \
  "$Q\./client(\.ts)?$Q" src/db "$TENANT"
# tools/errors.ts and tools/text.ts are shared helpers, so the pattern leaves them out.
rule 4c "Only src/server.ts imports a tool" \
  "$Q[^\"']*/tools/([^et\"'][^\"']*|e[^r\"'][^\"']*|er[^r\"'][^\"']*|t[^e\"'][^\"']*|te[^x\"'][^\"']*|errors[^\"'.][^\"']*|text[^\"'.][^\"']*)$Q" \
  src src/server.ts src/imports/store.ts "import \{ latestAllowedDate \} from \"\.\./tools/create-order\""
rule 4d "The browser code in widgets/ imports nothing from the server" \
  "$Q[^\"']*(\.\./src/|cloudflare:)[^\"']*$Q" widgets ""

# --- 5. Who the caller is
rule 5a "No tool takes a company or user ID as input" \
  "(^|[^A-Za-z0-9_])$Q?(org|organization|company|tenant|user|member)(_?[Ii][Dd])$Q?[[:space:]]*:[[:space:]]*(z\b|[A-Za-z_]+\(|[A-Za-z_]*[Ss]chema\b|\$)" \
  src/tools "" src/tools/list-company-members.ts "^[[:space:]]*userId: z\.string\(\),"

echo
if [ "$problems" -gt 0 ]; then
  echo "Architecture check FAILED: $problems problem(s) in $checked rules. The rules are in ARCHITECTURE.md."
  exit 1
fi
echo "Architecture check passed: $checked rules."
