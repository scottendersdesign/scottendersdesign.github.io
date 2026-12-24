"""Render the production Synapse template for a throwaway local server on SQLite."""
import pathlib, sys, yaml
out = pathlib.Path(sys.argv[1]).resolve(); out.mkdir(parents=True, exist_ok=True)
server = pathlib.Path(__file__).resolve().parents[2] / "server"
text = (server / "homeserver.template.yaml").read_text().replace("__DOMAIN__", "burrow.test").replace("/data/", f"{out}/")
c = yaml.safe_load(text)
c["public_baseurl"] = "http://localhost:4173/"
c["pid_file"] = str(out / "homeserver.pid")
c["listeners"][0]["bind_addresses"] = ["127.0.0.1"]
c["database"] = {"name": "sqlite3", "args": {"database": str(out / "homeserver.db")}}
c["rc_login"] = {k: {"per_second": 100, "burst_count": 100} for k in ("address", "account", "failed_attempts")}
c["rc_registration"] = {"per_second": 100, "burst_count": 100}
(out / "homeserver.yaml").write_text(yaml.safe_dump(c))
(out / "log.yaml").write_text((server / "log.yaml").read_text())
