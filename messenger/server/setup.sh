#!/usr/bin/env bash
# First-time setup on a server of its own. Usage: ./setup.sh chat.example.com
# On a server where Caddy already runs other sites, use ./install-shared.sh instead.
set -euo pipefail
cd "$(dirname "$0")"
domain="${1:?usage: ./setup.sh chat.example.com}"
[[ "$domain" =~ ^[a-z0-9.-]+$ ]] || { echo "Use a plain lowercase domain, no https://"; exit 1; }
[[ -e .env ]] && { echo ".env exists: already set up. Start with: docker compose up -d --build"; exit 1; }

secret() { openssl rand -hex 32; }
umask 077
db_password="$(secret)"
mkdir -p data/synapse data/postgres data/caddy
sed -e "s/__DOMAIN__/$domain/g" -e "s/__DB_PASSWORD__/$db_password/" \
    -e "s/__REG_SECRET__/$(secret)/" -e "s/__MACAROON_SECRET__/$(secret)/" \
    -e "s/__FORM_SECRET__/$(secret)/" homeserver.template.yaml > data/synapse/homeserver.yaml
cp log.yaml data/synapse/log.yaml
printf 'DOMAIN=%s\nDB_PASSWORD=%s\nSYNAPSE_VERSION=v1.167.1\n' "$domain" "$db_password" > .env
if [[ "${SHARED:-}" == 1 ]]; then
  echo 'COMPOSE_FILE=compose.yaml:compose.shared.yaml' >> .env
fi

docker compose run --rm --no-deps --entrypoint sh synapse -c \
  'python -m synapse.app.homeserver -c /data/homeserver.yaml --generate-keys && chown -R 991:991 /data'
docker compose up -d --build
echo
echo "Starting at https://$domain. Create the first invite with: ./invite.sh"
