#!/usr/bin/env bash
# Mints or deletes a short-lived token of the ADMIN service account grafana-provisioner, for one
# apply or audit, so no long-lived ADMIN token exists.
#
#   provisioner-token.sh mint <seconds> <key file>   writes the key to <key file> (mode 0600) and
#                                                    SA_ID=... / TOKEN_ID=... (not secret) to
#                                                    $GITHUB_ENV in CI, to stdout otherwise
#   provisioner-token.sh delete <key file>           removes the file and the token (SA_ID, TOKEN_ID env)
#
# The key reaches stdout only inside the add-mask command, and only the ids go to $GITHUB_ENV, so
# third-party actions in the job cannot read the key. Needs WORKSPACE_ID and AWS creds with grafana token rights.
set -euo pipefail
export AWS_PAGER=""

# An explicit --profile: in CI the root keys sit in the environment, and the AWS CLI prefers env
# credentials over AWS_PROFILE.
aws_grafana() {
  aws ${GRAFANA_AWS_PROFILE:+--profile "$GRAFANA_AWS_PROFILE"} grafana "$@"
}

: "${WORKSPACE_ID:?}"
ACCOUNT=grafana-provisioner

case "${1:-}" in
  mint)
    seconds="${2:?usage: provisioner-token.sh mint <seconds> <key file>}"
    key_file="${3:?usage: provisioner-token.sh mint <seconds> <key file>}"

    sa_id=$(aws_grafana list-workspace-service-accounts --workspace-id "$WORKSPACE_ID" \
      --query "serviceAccounts[?name=='${ACCOUNT}'].id | [0]" --output text)
    if [ -z "$sa_id" ] || [ "$sa_id" = None ]; then
      echo "No Grafana service account named '$ACCOUNT'; is the infrastructure release that creates it applied?" >&2
      exit 1
    fi

    response=$(aws_grafana create-workspace-service-account-token \
      --workspace-id "$WORKSPACE_ID" --service-account-id "$sa_id" \
      --name "provisioner-$(date -u +%Y%m%dT%H%M%S)-${GITHUB_RUN_ID:-local}" \
      --seconds-to-live "$seconds" --output json)
    key=$(jq -er .serviceAccountToken.key <<<"$response")
    if [ -n "${GITHUB_ACTIONS:-}" ]; then
      echo "::add-mask::$key"
    fi

    (umask 077 && printf '%s' "$key" >"$key_file")
    # Written here, not by the caller redirecting stdout: stdout carries the add-mask command.
    printf 'SA_ID=%s\nTOKEN_ID=%s\n' "$sa_id" "$(jq -r .serviceAccountToken.id <<<"$response")" >>"${GITHUB_ENV:-/dev/stdout}"
    ;;
  delete)
    key_file="${2:?usage: provisioner-token.sh delete <key file>}"
    rm -f "$key_file"

    if [ -z "${TOKEN_ID:-}" ] || [ -z "${SA_ID:-}" ]; then
      echo "No token was minted; nothing to delete"
      exit 0
    fi
    # Never fail the cleanup: the token expires on its own within its TTL, and a failed delete must
    # not hide the job's real result. The warning keeps it visible.
    if ! aws_grafana delete-workspace-service-account-token --workspace-id "$WORKSPACE_ID" \
      --service-account-id "$SA_ID" --token-id "$TOKEN_ID"; then
      echo "::warning::Could not delete Grafana token $TOKEN_ID; it expires at the end of its TTL"
    fi
    ;;
  *)
    echo "usage: provisioner-token.sh mint <seconds> <key file> | delete <key file>" >&2
    exit 2
    ;;
esac
