#!/bin/bash

# Rotate Grafana service-account tokens
# Mints a fresh token for each identity and stores it in Doppler.
# Called weekly from .github/workflows/rotate-grafana-tokens.yml

set -eu
export AWS_PAGER=""

: "${WORKSPACE_ID:?GRAFANA_WORKSPACE_ID is not in the Doppler config grafana}"
: "${GRAFANA_URL:?GRAFANA_URL is not in the Doppler config grafana}"
: "${DOPPLER_TOKEN:?}"
: "${DOPPLER_PROJECT:?}"
: "${TOKENS_CONFIG:?}"

# Both tokens go to one dedicated root config (not a branch of prod: a branch inherits every prod
# secret, and DOPPLER_TOKEN can read whatever its config computes). The prod and prod_observability
# configs reference these secrets as GRAFANA_SERVICE_ACCOUNT_TOKEN — devops/grafana/README.md "CI".
rotate() {
    account="$1"
    secret="$2"

    sa_id=$(aws grafana list-workspace-service-accounts \
        --workspace-id "$WORKSPACE_ID" \
        --query "serviceAccounts[?name=='${account}'].id | [0]" --output text)

    if [ -z "$sa_id" ] || [ "$sa_id" = "None" ]; then
        echo "No Grafana service account named '$account' — has prod been applied?" >&2
        exit 1
    fi

    # 2592000s = 30 days, the AMG maximum
    key=$(aws grafana create-workspace-service-account-token \
        --workspace-id "$WORKSPACE_ID" --service-account-id "$sa_id" \
        --name "rotation-${account}-$(date -u +%Y%m%d)-${GITHUB_RUN_ID:-manual}" \
        --seconds-to-live 2592000 \
        --query 'serviceAccountToken.key' --output text)

    # Store before deleting anything: AWS returns the key only once
    curl -sS --fail-with-body -X POST \
        -H "Authorization: Bearer $DOPPLER_TOKEN" \
        -H 'Content-Type: application/json' \
        --data "$(jq -n --arg t "$key" --arg p "$DOPPLER_PROJECT" --arg c "$TOKENS_CONFIG" --arg s "$secret" \
            '{project:$p, config:$c, secrets:{($s):$t}}')" \
        https://api.doppler.com/v3/configs/config/secrets >/dev/null

    # Old tokens stay until the new one is proven to work, so a bad mint never leaves zero valid tokens
    if ! curl -sS --fail -o /dev/null -H "Authorization: Bearer $key" "${GRAFANA_URL%/}/api/org"; then
        echo "New token for '$account' is rejected by Grafana; old tokens kept" >&2
        exit 1
    fi

    # Keep the two newest so last week's still works
    old_ids=$(aws grafana list-workspace-service-account-tokens \
        --workspace-id "$WORKSPACE_ID" --service-account-id "$sa_id" \
        --query 'sort_by(serviceAccountTokens, &createdAt)[:-2].id' --output text)

    for old in $old_ids; do
        if [ "$old" = "None" ]; then
            continue
        fi
        aws grafana delete-workspace-service-account-token \
            --workspace-id "$WORKSPACE_ID" --service-account-id "$sa_id" --token-id "$old"
    done

    echo "Rotated $account -> $DOPPLER_PROJECT/$TOKENS_CONFIG/$secret"
}

rotate ai-agent GRAFANA_AGENT_TOKEN
rotate ai-observability GRAFANA_OBSERVABILITY_TOKEN
