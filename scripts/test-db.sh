#!/usr/bin/env bash
# Runs the SQL tests in tests/db/ against a throwaway Postgres in Docker.
# Never point these tests at the production database.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NAME="poliner-test-db-$$"

docker run -d --rm --name "$NAME" -e POSTGRES_PASSWORD=test \
  -v "$ROOT:/repo:ro" postgres:16-alpine >/dev/null
trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true' EXIT

# TCP check: during init the server listens only on the unix socket.
for _ in $(seq 1 60); do
  docker exec "$NAME" pg_isready -h 127.0.0.1 -U postgres -q && break
  sleep 1
done

status=0
for test in "$ROOT"/tests/db/*.sql; do
  name="$(basename "$test")"
  echo "== $name"
  docker exec "$NAME" psql -U postgres -d postgres -v ON_ERROR_STOP=1 -X \
    -c "drop database if exists t" -c "create database t" >/dev/null
  if ! docker exec "$NAME" psql -U postgres -d t -v ON_ERROR_STOP=1 -X \
    -f "/repo/tests/db/$name"; then
    status=1
  fi
done
exit $status
