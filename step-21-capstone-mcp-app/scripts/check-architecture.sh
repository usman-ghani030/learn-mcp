#!/usr/bin/env bash
# Architecture boundary checker for learn-mcp-step-21 (Stockroom Inventory).
#
# What this script catches:
#   1. Direct `pg` imports or `set_config` outside `src/tenant/router.ts`.
#   2. Direct `idFromName(` calls outside `src/durable-objects/user-state.ts`.
#   3. Tool input schemas declaring `orgId`, `org_id`, `userId`, or `user_id`.
#   4. Unsafe DOM sinks (`dangerouslySetInnerHTML`, `innerHTML`, `eval(`) in widgets.
#   5. Direct secret binding access (`BETTER_AUTH_SECRET`, `REQUEST_STATE_HMAC_SECRET`) in `src/tools/`.
#   6. `redirect: "follow"` in `src/`.
#
# What this script CANNOT catch:
#   - Semantic authorization bugs (missing role checks, wrong RLS filter predicates) -> covered by Vitest security/isolation suites.
#   - Model tool selection drift after description edits -> covered by `npm run evals`.

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

FAILURES=0

for required_dir in src src/tools src/tenant src/security src/durable-objects src/queues widgets/src; do
  if [ ! -d "$required_dir" ]; then
    echo "FAIL [missing-dir]: Required directory '$required_dir' is missing." >&2
    exit 1
  fi
done

fail_rule() {
  local rule="$1"
  local msg="$2"
  local matches="$3"
  echo "FAIL [$rule]: $msg" >&2
  echo "$matches" >&2
  FAILURES=1
}

# Rule 1: Only src/tenant/router.ts may import "pg" or call set_config('app.tenant_id', ...).
pg_matches="$(grep -rnE 'from ["'\'']pg["'\'']|require\(["'\'']pg["'\'']\)|set_config\(' src/ | grep -v '^src/tenant/router\.ts:' || true)"
if [ -n "$pg_matches" ]; then
  fail_rule "rule-db-driver" "Direct 'pg' import or set_config found outside src/tenant/router.ts:" "$pg_matches"
fi

# Rule 2: Only src/durable-objects/user-state.ts may call idFromName(.
do_matches="$(grep -rnE '\.idFromName\(' src/ | grep -v '^src/durable-objects/user-state\.ts:' || true)"
if [ -n "$do_matches" ]; then
  fail_rule "rule-tenant-keys" "Direct Durable Object idFromName() call outside src/durable-objects/user-state.ts:" "$do_matches"
fi

# Rule 3: Tool inputSchema definitions in src/tools/ must not accept orgId/userId.
# Only scan lines inside inputSchema blocks (not outputSchema).
schema_matches="$(awk '
  /inputSchema:/ { in_input = 1; depth = 0 }
  in_input {
    if ($0 ~ /outputSchema:|scopeChallenge:|annotations:|_meta:/) {
      in_input = 0
    } else if ($0 ~ /^[[:space:]]*(orgId|org_id|userId|user_id)[[:space:]]*:/) {
      print FILENAME ":" FNR ":" $0
    }
  }
  ENDFILE { in_input = 0 }
' src/tools/*.ts || true)"
if [ -n "$schema_matches" ]; then
  fail_rule "rule-no-caller-tenant-args" "Tool inputSchema accepts caller orgId/userId:" "$schema_matches"
fi

# Rule 4: Widgets must never use dangerouslySetInnerHTML, innerHTML, or eval(.
widget_matches="$(grep -rnE 'dangerouslySetInnerHTML|\.innerHTML|eval\(' widgets/src/ || true)"
if [ -n "$widget_matches" ]; then
  fail_rule "rule-widget-xss" "Unsafe DOM/eval sink found in widgets/src/:" "$widget_matches"
fi

# Rule 5: Tool modules must not read BETTER_AUTH_SECRET or REQUEST_STATE_HMAC_SECRET directly.
secret_matches="$(grep -rnE 'BETTER_AUTH_SECRET|REQUEST_STATE_HMAC_SECRET' src/tools/ || true)"
if [ -n "$secret_matches" ]; then
  fail_rule "rule-secrets-isolation" "Direct secret env access found in src/tools/:" "$secret_matches"
fi

# Rule 6: Outbound fetches must never follow redirects automatically.
redirect_matches="$(grep -rnE 'redirect:\s*["'\'']follow["'\'']' src/ || true)"
if [ -n "$redirect_matches" ]; then
  fail_rule "rule-webhook-redirects" "Forbidden redirect:'follow' found in src/:" "$redirect_matches"
fi

if [ "$FAILURES" -ne 0 ]; then
  exit 1
fi

echo "OK: All 6 architecture boundary checks passed."
