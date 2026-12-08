#!/usr/bin/env bash
# Lists Grafana service accounts and tokens and compares them with what AMG created.
# An ADMIN token can create service accounts and tokens inside Grafana that outlive it; this finds them.
#
# Needs: GRAFANA_URL (AMG hostname URL), GRAFANA_AUTH (ADMIN token), WORKSPACE_ID, and AWS creds with
# grafana:ListWorkspaceServiceAccounts* (the rotation role; set GRAFANA_AWS_PROFILE to use a named profile).
#
# Report-only until probe P2 confirms that Grafana lists AMG-created accounts and tokens under their
# AMG names (MATCH_KEY). Set AUDIT_ENFORCE=true to exit 1 on a finding. API errors always exit 1.
set -euo pipefail
export AWS_PAGER=""

# An explicit --profile: in CI the root keys sit in the environment, and the AWS CLI prefers env
# credentials over AWS_PROFILE.
aws_grafana() {
  aws ${GRAFANA_AWS_PROFILE:+--profile "$GRAFANA_AWS_PROFILE"} grafana "$@"
}

: "${GRAFANA_URL:?}"
: "${GRAFANA_AUTH:?}"
: "${WORKSPACE_ID:?}"
AUDIT_ENFORCE="${AUDIT_ENFORCE:-false}"
# The only accounts AMG may own (Terraform: infrastructure/src/observability/grafana-service-accounts.tf).
EXPECTED_ACCOUNTS="ai-agent ai-observability grafana-provisioner"
# Field compared between the Grafana API and the AMG API. Unconfirmed until P2 (README).
MATCH_KEY=name
PAGE_SIZE=1000

grafana_get() {
  curl -sS --fail-with-body -H "Authorization: Bearer $GRAFANA_AUTH" "${GRAFANA_URL%/}$1"
}

findings=""
add_finding() {
  findings+="$1"$'\n'
}

grafana_accounts=$(grafana_get "/api/serviceaccounts/search?perpage=$PAGE_SIZE")
amg_accounts=$(aws_grafana list-workspace-service-accounts --workspace-id "$WORKSPACE_ID" --output json)

while IFS=$'\t' read -r id name <&3; do
  [ -n "$id" ] || continue

  case " $EXPECTED_ACCOUNTS " in
    *" $name "*) ;;
    *) add_finding "unexpected Grafana service account: $name (id $id)" ;;
  esac

  amg_id=$(jq -r --arg n "$name" '.serviceAccounts[] | select(.name == $n) | .id' <<<"$amg_accounts")
  if [ -z "$amg_id" ]; then
    add_finding "Grafana service account $name (id $id) is not known to AMG"
    amg_tokens='{"serviceAccountTokens":[]}'
  else
    amg_tokens=$(aws_grafana list-workspace-service-account-tokens \
      --workspace-id "$WORKSPACE_ID" --service-account-id "$amg_id" --output json)
  fi

  grafana_tokens=$(grafana_get "/api/serviceaccounts/$id/tokens")
  echo "account $name: $(jq length <<<"$grafana_tokens") Grafana token(s), $(jq '.serviceAccountTokens | length' <<<"$amg_tokens") AMG token(s)"

  while IFS= read -r token; do
    [ -n "$token" ] || continue
    if ! jq -e --arg t "$token" --arg k "$MATCH_KEY" '.serviceAccountTokens | map(.[$k] | tostring) | index($t)' <<<"$amg_tokens" >/dev/null; then
      add_finding "token '$token' on $name is not known to AMG"
    fi
  done < <(jq -r --arg k "$MATCH_KEY" '.[] | .[$k] | tostring' <<<"$grafana_tokens")
done 3< <(jq -r '.serviceAccounts[] | [.id, .name] | @tsv' <<<"$grafana_accounts")

if [ -z "$findings" ]; then
  echo "audit-service-accounts: OK"
  exit 0
fi

printf 'audit-service-accounts: %s' "$findings" >&2
if [ "$AUDIT_ENFORCE" = true ]; then
  exit 1
fi
echo "audit-service-accounts: report-only (AUDIT_ENFORCE is not true), not failing" >&2
