"""Create an invite link. Runs inside the Synapse container (see invite.sh)."""
import hashlib, hmac, json, os, pathlib, secrets, sys, time, urllib.request
import yaml

DATA = pathlib.Path(os.environ.get("DATA_DIR", "/data"))
API = os.environ.get("SYNAPSE_URL", "http://localhost:8008") + "/_synapse/admin/v1"
config = yaml.safe_load((DATA / "homeserver.yaml").read_text())


def call(path, body=None, token=None):
    req = urllib.request.Request(API + path, data=json.dumps(body).encode() if body is not None else None)
    req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    with urllib.request.urlopen(req) as res:
        return json.load(res)


def admin_token():
    """A service admin account is made on first use; its token stays in the data folder."""
    path = DATA / "invite_admin_token"
    if path.exists():
        return path.read_text().strip()
    nonce = call("/register")["nonce"]
    user, password = "invites-" + secrets.token_hex(4), secrets.token_hex(32)
    mac = hmac.new(config["registration_shared_secret"].encode(), digestmod=hashlib.sha1)
    mac.update(b"\0".join([nonce.encode(), user.encode(), password.encode(), b"admin"]))
    res = call("/register", dict(nonce=nonce, username=user, password=password, admin=True, mac=mac.hexdigest()))
    path.touch(mode=0o600)
    path.write_text(res["access_token"])
    return res["access_token"]


people, days = int(sys.argv[1]), float(sys.argv[2])
expiry = int((time.time() + days * 86400) * 1000)
token = call("/registration_tokens/new", dict(uses_allowed=people, expiry_time=expiry), admin_token())["token"]
print(f"{config['public_baseurl'].rstrip('/')}/#invite={token}")
