#!/usr/bin/env bash
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
GUARD_SCRIPT="$SCRIPT_DIR/go-test-with-agent-cli-guard.sh"

usage() {
  echo "usage: $0 [--race] [--only regular|agent]" >&2
}

# The regular group runs ordinary packages, then migration tests with bounded
# parallelism. The agent group runs separately with its own limits. `--only`
# selects a group for CI; the default runs both for local and release checks.
go_test_args=(test)
only=all
while [ "$#" -gt 0 ]; do
  case "$1" in
    --race)
      go_test_args+=(-race)
      shift
      ;;
    --only)
      case "${2:-}" in
        regular|agent) only=$2 ;;
        *)
          usage
          exit 2
          ;;
      esac
      shift 2
      ;;
    *)
      usage
      exit 2
      ;;
  esac
done

# Go tests are not hermetic — they create fixtures in whatever DATABASE_URL
# points at, and `make test` migrates it first. On a self-hosted deployment
# that URL is the live database, so refuse anything that is not obviously a
# test database. Set MULTICA_ALLOW_NON_TEST_DB=1 to override deliberately.
if [ -n "${DATABASE_URL:-}" ] && [ "${MULTICA_ALLOW_NON_TEST_DB:-}" != "1" ]; then
  db_path="${DATABASE_URL%%\?*}"
  db_name="${db_path##*/}"
  case "$db_name" in
    *_test | *_tests | test | postgres_test) ;;
    *)
      echo "refusing to run tests against database '$db_name': it is not a test database." >&2
      echo "Go tests write fixtures and 'make test' runs migrations, so this would mutate real data." >&2
      echo "Use 'make test' (derives <db>_test automatically), set TEST_DATABASE_URL," >&2
      echo "or set MULTICA_ALLOW_NON_TEST_DB=1 if you really mean it." >&2
      exit 1
      ;;
  esac
fi

# Go tests drive real HTTP handlers, and the email service configures itself
# from the process environment at construction (service.NewEmailService). The
# Makefile exports every .env variable into this recipe, so a deployment's SMTP
# relay credentials reach the test binary and the auth/invitation tests send
# real mail to fixture addresses like integration-sendcode@multica.ai. Those
# hard-bounce into the relay owner's inbox and consume the relay's daily quota,
# which real login codes share. Clear the credentials so the email service
# builds in DEV mode: codes go to stdout and no network send happens.
unset SMTP_HOST SMTP_USERNAME SMTP_PASSWORD SMTP_FROM_EMAIL RESEND_API_KEY RESEND_FROM_EMAIL

cd "$REPO_ROOT/server"

if [ "$only" != agent ]; then
  packages=$(go list ./...)
  regular_packages=()
  for package in $packages; do
    case "$package" in
      */cmd/migrate|*/pkg/agent|*/pkg/agent/*) ;;
      *) regular_packages+=("$package") ;;
    esac
  done
  "$GUARD_SCRIPT" -- go "${go_test_args[@]}" "${regular_packages[@]}"
  # Parallel migration fixtures each hold admin and schema pools, and index
  # cleanup hooks open additional connections. Keep them within the shared
  # Postgres budget without reducing the explicit concurrent-runner tests.
  "$GUARD_SCRIPT" -- go "${go_test_args[@]}" -parallel 2 ./cmd/migrate
fi

if [ "$only" != regular ]; then
  # Subprocess-backed agent tests have hard deadlines. Limit both package and
  # within-package parallelism so race builds do not starve their parent loops.
  "$GUARD_SCRIPT" -- go "${go_test_args[@]}" -p 2 -parallel 2 ./pkg/agent/...
fi
