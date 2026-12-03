import json, urllib.request
env = dict(l.strip().split("=", 1) for l in open("/tmp/sudo-spike/local/.env") if "=" in l)
def api(method, path, body=None):
    req = urllib.request.Request("http://localhost:19000/api/v3" + path, method=method, data=json.dumps(body).encode() if body is not None else None,
        headers={"Authorization": "Bearer " + env["AUTHENTIK_BOOTSTRAP_TOKEN"], "Content-Type": "application/json"})
    with urllib.request.urlopen(req) as r:
        d = r.read(); return json.loads(d) if d else None
p = api("GET", "/providers/oauth2/1/")
print("grant_types before:", p.get("grant_types"))
if "authorization_code" not in (p.get("grant_types") or []):
    print("after:", api("PATCH", "/providers/oauth2/1/", {"grant_types": ["authorization_code"]}).get("grant_types"))
for d in api("GET", "/authenticators/admin/webauthn/?user=5")["results"]:
    api("DELETE", f"/authenticators/admin/webauthn/{d['pk']}/"); print("deleted device", d["pk"])
