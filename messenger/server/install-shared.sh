#!/usr/bin/env bash
# Install next to other sites already served by Caddy. Usage (as root): ./install-shared.sh chat.example.com
set -euo pipefail
cd "$(dirname "$0")"
domain="${1:?usage: ./install-shared.sh chat.example.com}"
caddy_dir=/etc/caddy
main="$caddy_dir/Caddyfile"
line='import /etc/caddy/sites/*.caddy'
stop() { echo "Stopped, nothing changed: $1"; exit 1; }

# Check everything before touching anything.
[[ "$domain" =~ ^[a-z0-9.-]+$ ]] || stop "use a plain lowercase domain, no https://"
[[ $EUID == 0 ]] || stop "run this as root."
[[ ! -e .env ]] || stop "Burrow is already set up here."
docker info >/dev/null 2>&1 || stop "Docker isn't running."
docker compose version >/dev/null 2>&1 || stop "Docker Compose is missing. On Ubuntu: apt install docker-compose-v2"
[[ -s "$main" ]] || stop "no Caddyfile at $main."
caddy validate --adapter caddyfile --config "$main" >/dev/null 2>&1 || stop "the current Caddyfile isn't valid."
! grep -qF "$domain" "$main" || stop "$domain is already used in $main."
! (exec 3<>/dev/tcp/127.0.0.1/8790) 2>/dev/null || stop "port 8790 is in use."
if [[ "${SKIP_DNS_CHECK:-}" != 1 ]]; then
  found="$(getent ahostsv4 "$domain" | awk 'NR==1{print $1}' || true)"
  [[ -n "$found" ]] || stop "$domain has no DNS record yet."
  [[ " $(hostname -I) " == *" $found "* ]] || stop "$domain points at $found, not this server."
fi

SHARED=1 ./setup.sh "$domain"
echo "Waiting for Burrow to answer locally..."
for i in $(seq 60); do
  curl -fsS -o /dev/null http://127.0.0.1:8790/_matrix/client/versions 2>/dev/null && break
  [[ $i -lt 60 ]] || { echo "Burrow didn't start, so the web server was left alone. See: docker compose logs"; exit 1; }
  sleep 2
done

backup="$main.before-burrow"
cp -p "$main" "$backup"
site="$caddy_dir/sites/burrow.caddy"
install -d -m 755 "$caddy_dir/sites"
printf '%s {\n\treverse_proxy 127.0.0.1:8790\n}\n' "$domain" > "$site"
chmod 644 "$site"
grep -qxF "$line" "$main" || printf '\n%s\n' "$line" >> "$main"
if caddy validate --adapter caddyfile --config "$main" >/dev/null 2>&1 && systemctl reload caddy; then
  echo "Live at https://$domain. Create the first invite with: ./invite.sh"
else
  cp -p "$backup" "$main"
  rm -f "$site"
  systemctl reload caddy || true
  echo "Caddy refused the new settings, so the old ones are back. Your other sites are unaffected."
  exit 1
fi
