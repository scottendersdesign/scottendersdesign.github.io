#!/usr/bin/env bash
# Create an invite link. Usage: ./invite.sh [number of people, default 1] [days valid, default 7]
set -euo pipefail
cd "$(dirname "$0")"
docker compose exec -T -u 991 synapse python /invite.py "${1:-1}" "${2:-7}"
