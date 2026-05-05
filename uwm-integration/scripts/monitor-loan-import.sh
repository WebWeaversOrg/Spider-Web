#!/usr/bin/env bash
# Tail CloudWatch logs for the UWM loan-import lambda family and push ntfy on errors.
#
# Family:
#   loan-import                 — primary import lambda
#   uwm-loan-import-webhook     — UWM-initiated webhook receiver
#   uwmLoanImportOrchestrator   — coordination + correspondentReason routing
#
# Usage:
#   scripts/monitor-loan-import.sh                    # tail forever
#   SINCE=15m scripts/monitor-loan-import.sh          # backfill 15 min then tail
#   NTFY_TOPIC=my-topic scripts/monitor-loan-import.sh
#
# Env:
#   AWS_REGION   default: us-east-2
#   SINCE        default: 5m   (passed to `aws logs tail --since`)
#   NTFY_TOPIC   default: uwm-loan-import-monitor
#   LOG_FILE     default: /tmp/loan-import-monitor.log

set -uo pipefail

REGION="${AWS_REGION:-us-east-2}"
SINCE="${SINCE:-5m}"
NTFY_TOPIC="${NTFY_TOPIC:-uwm-loan-import-monitor}"
LOG_FILE="${LOG_FILE:-/tmp/loan-import-monitor.log}"

LAMBDAS=(
  loan-import
  uwm-loan-import-webhook
  uwmLoanImportOrchestrator
  uwmMismoXmlGeneratorLambda
  uwm-broker-identity
  uwm-loan-status
  pricing-orchestrator
  attachment-submit
  uwm-oauth-token
  uwm-ease-links
  loan-export
  loan-export-webhook
  loan-export-download
  loan-status
)

# Error pattern: matches Lambda's standard error markers + common UWM failure modes.
# Avoid bare 500/502/503 (matches dollar-amount substrings like 550000) — require HTTP context.
ERROR_REGEX='\bERROR\b|Task timed out|Unhandled|unhandledPromise|Process exited|Invoke Error|"errorType"|"errorMessage"|"statusCode": ?[45][0-9][0-9]|HTTP [45][0-9][0-9]'

# Debounce: per-lambda last-fired timestamp, suppress repeats within DEBOUNCE_S.
DEBOUNCE_S=60
declare -A LAST_FIRED

ntfy_push() {
  local title="$1"
  local body="$2"
  curl -fsS -X POST \
    -H "Title: ${title}" \
    -H "Priority: high" \
    -H "Tags: warning,aws,lambda" \
    -d "${body}" \
    "https://ntfy.sh/${NTFY_TOPIC}" >/dev/null 2>&1 || true
}

cleanup() {
  echo "[$(date -Iseconds)] monitor: shutting down, killing process group" | tee -a "$LOG_FILE"
  # Kill entire process group (works because we're the session/group leader via setsid).
  trap - INT TERM
  kill -TERM 0 2>/dev/null || true
  sleep 1
  kill -KILL 0 2>/dev/null || true
  exit 0
}
trap cleanup INT TERM

tail_one() {
  local fn="$1"
  local lg="/aws/lambda/${fn}"
  while true; do
    aws logs tail "$lg" \
      --region "$REGION" \
      --since "$SINCE" \
      --follow \
      --format short 2>&1 \
    | while IFS= read -r line; do
        printf '[%s] %s\n' "$fn" "$line"
      done
    echo "[$(date -Iseconds)] [${fn}] tail exited; restarting in 5s" >&2
    sleep 5
    SINCE=10s  # subsequent restarts: small backfill so we don't double-fire on old errors
  done
}

# Startup banner — proves the monitor is alive and creates the log file.
{
  echo "[$(date -Iseconds)] monitor: started pid=$$ region=${REGION} since=${SINCE} ntfy=${NTFY_TOPIC}"
  echo "[$(date -Iseconds)] monitor: watching ${LAMBDAS[*]}"
} | tee -a "$LOG_FILE"

# Start a tail per lambda, merge stdout, write to log + scan for errors.
{
  for fn in "${LAMBDAS[@]}"; do
    tail_one "$fn" &
  done
  wait
} | while IFS= read -r line; do
    printf '%s\n' "$line" | tee -a "$LOG_FILE"

    if [[ "$line" =~ $ERROR_REGEX ]]; then
      # extract function tag: [name]
      fn="${line%%]*}"
      fn="${fn#[}"
      now=$(date +%s)
      last="${LAST_FIRED[$fn]:-0}"
      if (( now - last >= DEBOUNCE_S )); then
        LAST_FIRED[$fn]=$now
        # Trim line for ntfy body (max 4KB).
        body="${line:0:1000}"
        ntfy_push "loan-import error: ${fn}" "$body"
      fi
    fi
  done
