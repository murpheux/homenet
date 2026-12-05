#!/usr/bin/env bash
# Generate per-agent gateway API keys, store them in 1Password and print the
# agentgateway.yaml keys-list snippet (hash + hint only; key values are never printed).
#
# Usage: gen-gw-keys.sh [--dry-run] [--force] [--apply] [--yaml FILE] [--local] [agent ...]
#   --dry-run  show what would happen; no op calls, no key generation
#   --force    overwrite fields that already exist in 1Password (rotates the key)
#   --apply    insert the entries into agentgateway.yaml (llm.policies.apiKey.keys, and
#              name+user only into the MCP apiKey block); idempotent (names already present
#              are skipped), timestamped .bak first, yq parse check, restore on failure
#   --yaml=F   target file for --apply (default: ../agentgateway.yaml)
#   --local    test hook: dummy local keys, no op calls, nothing stored (use with --yaml COPY)
#   agents     default: pi codex cline omp kimi kilo kiro qwen aider copilot tau deepseek agy hermes
#
# The YAML snippet goes to stdout (progress goes to stderr), so:
#   scripts/gen-gw-keys.sh > "$TMPDIR/keys.yaml"
# then paste it after the last entry of llm.policies.apiKey.keys.
#
# Note: op has no stdin form for field assignment, so the key value is briefly
# visible in the process list (argv) while `op item edit` runs.
set -euo pipefail

VAULT="private"
ITEM="agent-gateway-api-key"
DEFAULT_AGENTS=(pi codex cline omp kimi kilo kiro qwen aider copilot tau deepseek agy hermes)

dry_run=0
force=0
apply=0
local_mode=0
yaml_file="$(dirname "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)")/agentgateway.yaml"
agents=()
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry_run=1 ;;
    --force) force=1 ;;
    --apply) apply=1 ;;
    --local) local_mode=1 ;;
    --yaml)
      echo "--yaml needs a value (use --yaml=FILE)" >&2
      exit 2
      ;;
    --yaml=*) yaml_file="${arg#--yaml=}" ;;
    -h | --help)
      sed -n '2,20p' "${BASH_SOURCE[0]}"
      exit 0
      ;;
    -*)
      echo "unknown option: $arg" >&2
      exit 2
      ;;
    *) agents+=("$arg") ;;
  esac
done
[[ ${#agents[@]} -gt 0 ]] || agents=("${DEFAULT_AGENTS[@]}")

for a in "${agents[@]}"; do
  [[ "$a" =~ ^[a-z0-9][a-z0-9-]*$ ]] || {
    echo "invalid agent name: $a" >&2
    exit 2
  }
done

existing_fields=""
if ((!dry_run && !local_mode)); then
  for bin in op openssl jq shasum; do
    command -v "$bin" >/dev/null || {
      echo "$bin not found" >&2
      exit 1
    }
  done
  # jq keeps only field labels; values are never printed.
  existing_fields="$(op item get "$ITEM" --vault "$VAULT" --format json | jq -r '.fields[]?.label')"
fi

snippet=""
rows=""
for agent in "${agents[@]}"; do
  field="${agent}-gw-user"
  models='"*"'
  [[ "$agent" == "deepseek" ]] && models='"deepseek-*"'

  if ((dry_run)); then
    echo "[dry-run] would generate key and set ${VAULT}/${ITEM} field '${field}[password]' (skip if present unless --force)" >&2
    hash="sha256:<hash-of-generated-key>"
    hint="agw_sk_...<last4>"
  else
    if ((apply)) && grep -qE "^[[:space:]]+name: ${field}\$" "$yaml_file" && ((!force)); then
      echo "skip ${field}: already in ${yaml_file}" >&2
      continue
    fi
    if ((local_mode)); then
      :
    elif grep -qxF "$field" <<<"$existing_fields" && ((!force)); then
      echo "skip ${field}: already in 1Password (use --force to rotate; its hash is not derivable without reading the key)" >&2
      continue
    fi
    key="agw_sk_$(openssl rand -base64 48 | tr '+/' '-_' | tr -d '=\n' | cut -c1-40)"
    if ((!local_mode)); then
      op item edit "$ITEM" --vault "$VAULT" "${field}[password]=${key}" >/dev/null
    fi
    hash="sha256:$(printf '%s' "$key" | shasum -a 256 | awk '{print $1}')"
    hint="agw_sk_...${key: -4}"
    unset key
    echo "stored ${field}$( ((local_mode)) && echo ' (LOCAL TEST, not stored)')" >&2
  fi
  rows+="${field}"$'\t'"${hash}"$'\t'"${hint}"$'\t'"${models}"$'\n'

  snippet+="        - keyHash: ${hash}
          metadata:
            agentgateway.dev/keyHint: ${hint}
            user: standard
            name: ${field}
          allowedModels:
            - ${models}
          budgets:
            - name: daily-usage-cap
              limit:
                unit: USD
                amount: 5
              window:
                rolling: 1d
              onBudgetExceeded: Audit
"
done

echo "# --- paste after the last entry of llm.policies.apiKey.keys in agentgateway.yaml ---" >&2
printf '%s' "$snippet"

if ((apply)); then
  if ((dry_run)) || [[ -z "$rows" ]]; then
    echo "--apply: nothing to insert" >&2
    exit 0
  fi
  command -v yq >/dev/null || {
    echo "yq not found; cannot verify, not applying" >&2
    exit 1
  }
  bak="${yaml_file}.$(date +%Y%m%d%H%M%S).bak"
  cp -p "$yaml_file" "$bak"
  if ROWS="$rows" python3 -I - "$yaml_file" <<'PY' && yq '.' "$yaml_file" >/dev/null; then
import os, re, sys
path = sys.argv[1]
rows = [l.split("\t") for l in os.environ["ROWS"].splitlines() if l]
lines = open(path).read().split("\n")

def block(nth):
    """Return (start, end_exclusive) of the nth `keys:` list; end = after last non-blank line of the list."""
    seen = -1
    for i, l in enumerate(lines):
        m = re.match(r"^( *)keys:\s*$", l)
        if not m:
            continue
        seen += 1
        if seen != nth:
            continue
        ind = len(m.group(1))
        end = i + 1
        for j in range(i + 1, len(lines)):
            if lines[j].strip() == "":
                continue
            if len(lines[j]) - len(lines[j].lstrip()) <= ind:
                break
            end = j + 1
        return i, end, ind
    raise SystemExit("keys: block %d not found" % nth)

def entry_llm(n, h, hint, models, ind):
    p = " " * (ind + 2)
    return [
        f"{p}- keyHash: {h}", f"{p}  metadata:", f"{p}    agentgateway.dev/keyHint: {hint}",
        f"{p}    user: standard", f"{p}    name: {n}", f"{p}  allowedModels:", f"{p}    - {models}",
        f"{p}  budgets:", f"{p}    - name: daily-usage-cap", f"{p}      limit:", f"{p}        unit: USD",
        f"{p}        amount: 5", f"{p}      window:", f"{p}        rolling: 1d", f"{p}      onBudgetExceeded: Audit",
    ]

def entry_mcp(n, h, ind):
    p = " " * (ind + 2)
    return [f"{p}- keyHash: {h}", f"{p}  metadata:", f"{p}    name: {n}", f"{p}    user: standard"]

# MCP first (later in file) so llm indexes stay valid.
for nth, kind in ((1, "mcp"), (0, "llm")):
    s, e, ind = block(nth)
    present = set(re.findall(r"^\s+name: (\S+)\s*$", "\n".join(lines[s:e]), re.M))
    new = []
    for n, h, hint, models in rows:
        if n in present:
            print(f"{kind}: {n} already present, skipped", file=sys.stderr)
            continue
        new += entry_llm(n, h, hint, models, ind) if kind == "llm" else entry_mcp(n, h, ind)
    lines[e:e] = new
open(path, "w").write("\n".join(lines))
PY
    echo "applied to ${yaml_file} (backup: ${bak})" >&2
  else
    cp -p "$bak" "$yaml_file"
    echo "--apply failed; restored ${yaml_file} from ${bak}" >&2
    exit 1
  fi
fi
