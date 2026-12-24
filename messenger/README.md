# Burrow

A private messenger for a small community: one-to-one chats, groups, and Saved Messages for
moving notes and files between your own devices. "Burrow" is a working name.

- `web/` is the app. It runs in any modern browser and can be added to a phone's home screen.
- `server/` runs everything on one machine: Synapse (a Matrix server), Postgres, and Caddy for HTTPS.

Encryption comes from Matrix's own Rust library (`matrix-sdk-crypto`), which Element also uses, not from code
written here. The app's own code has not had an independent security review.

## Put it online

You need a Linux server (2 CPU, 4 GB RAM, plus disk for files), Docker with Compose, and a domain
whose DNS points at the server. Open ports 80 and 443.

```sh
cd messenger/server
./setup.sh chat.example.com   # choose carefully: the domain can't be changed later
./invite.sh                   # link for one person, valid 7 days
./invite.sh 25 14             # link for 25 people, valid 14 days
```

People open the link, pick a username and password, and save their recovery key. Sign-up without
an invite is refused.

### On a server that already runs Caddy

`setup.sh` needs ports 80 and 443 to itself. If Caddy already serves other sites, point the
domain's DNS at the server and run this as root instead:

```sh
./install-shared.sh chat.example.com
```

Burrow then listens only on 127.0.0.1:8790 with capped memory, and the existing Caddy passes its
domain through. The script backs up the Caddyfile, adds one line
(`import /etc/caddy/sites/*.caddy`), and puts the old file back if Caddy rejects the result. If
another project deploys its own Caddyfile, add that line there too or its next deploy will take
Burrow offline.

**Back up** `server/data` and `server/.env`. For a consistent database copy:
`docker compose exec db pg_dump -U synapse synapse > backup.sql`. Keep `data/synapse/signing.key`
and `homeserver.yaml` private.

**Update** with `git pull && docker compose up -d --build`. To update Synapse, change
`SYNAPSE_VERSION` in `.env` first. Watch Synapse's security releases.

## What the server can and can't see

| Hidden from the server | Visible to the server |
|---|---|
| Message text | Usernames, and who is in which chat |
| File contents, names and types | When messages are sent, and rough sizes |
| Recovery keys | Group names, and who joins or leaves |
| | IP addresses (kept about a day) |

This is where it falls short of Signal, which hides more of the second column. Also:

- Whoever controls the server also serves the app's code, so a hijacked server could ship a
  tampered app. An installed native app doesn't have this weakness.
- Encrypted messages and files stay on the server so they can sync. Deleting a file message removes
  its key, but the unreadable bytes remain in storage.
- Session keys sit in the browser's storage. Use a locked device with disk encryption.

Protections in the app: it refuses to send in an unencrypted room, ignores devices their owner
hasn't approved, stops sending when a contact's keys change until you review it, and supports emoji
verification.

## Not included

Voice and video calls, disappearing messages, notifications while the app is closed, message
editing, replies and reactions.

Files are encrypted in memory. The limit is 200 MB (`max_upload_size` in `homeserver.yaml`).

## Develop and test

```sh
python3 -m venv /tmp/hs-venv && /tmp/hs-venv/bin/pip install matrix-synapse
cd messenger/web && npm install
/tmp/hs-venv/bin/python tests/make-test-config.py /tmp/hs && cd /tmp/hs
/tmp/hs-venv/bin/python -m synapse.app.homeserver -c homeserver.yaml --generate-keys
/tmp/hs-venv/bin/python -m synapse.app.homeserver -c homeserver.yaml &
cd - && DATA_DIR=/tmp/hs /tmp/hs-venv/bin/python ../server/invite.py 50 7

npm run dev                              # http://localhost:5173
npm run build && npm run preview &       # http://localhost:4173, with production's security policy
INVITE=<code after "invite="> HS_DIR=/tmp/hs npm run test:e2e    # needs Playwright
```
