import json, os, sys, urllib.request

env = dict(l.strip().split("=", 1) for l in open("/tmp/sudo-spike/local/.env") if "=" in l)
BASE = "http://localhost:19000/api/v3"
TOKEN = env["AUTHENTIK_BOOTSTRAP_TOKEN"]

def api(method, path, body=None):
    req = urllib.request.Request(BASE + path, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Authorization": "Bearer " + TOKEN, "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req) as r:
            data = r.read()
            return json.loads(data) if data else None
    except urllib.error.HTTPError as e:
        sys.exit(f"{method} {path} -> {e.code} {e.read().decode()[:800]}")

def find(path, **match):
    for item in api("GET", path + "?page_size=200")["results"]:
        if all(item.get(k) == v for k, v in match.items()):
            return item
    return None

def make(path, body, **match):
    return find(path, **match) or api("POST", path, body)

def one(path, **match):
    for item in api("GET", path + "?page_size=200")["results"]:
        if all(item.get(k) == v for k, v in match.items()):
            return item
    sys.exit(f"not found {path} {match}")

VALIDATE = r'''
import base64, json, time
params = request.context.get("goauthentik.io/providers/oauth2/params")
nonce = getattr(params, "nonce", None) or ""
try:
    raw = base64.urlsafe_b64decode(nonce + "=" * (-len(nonce) % 4))
    req = json.loads(raw)
except Exception:
    ak_message("The sudo request cannot be read")
    return False
keys = {"v", "node", "user", "runas", "cwd", "argv", "rand", "exp"}
if not isinstance(req, dict) or set(req.keys()) != keys or req["v"] != 1:
    ak_message("The sudo request has the wrong fields")
    return False
if not isinstance(req["argv"], list) or not req["argv"] or not all(isinstance(a, str) for a in req["argv"]):
    ak_message("The sudo request has no valid command")
    return False
if not isinstance(req["exp"], int) or req["exp"] < time.time() or req["exp"] > time.time() + 600:
    ak_message("The sudo request has expired or lives too long")
    return False
return True
'''

SHOW = r'''
import base64, json, time
params = request.context["goauthentik.io/providers/oauth2/params"]
nonce = params.nonce
req = json.loads(base64.urlsafe_b64decode(nonce + "=" * (-len(nonce) % 4)))
left = int(req["exp"] - time.time())
text = "Run as %s on %s for %s, in %s: %s (expires in %d s)" % (
    req["runas"], req["node"], req["user"], json.dumps(req["cwd"]), json.dumps(req["argv"]), left)
request.context["flow_plan"].context["consent_header"] = text
return True
'''

validate = make("/policies/expression/", name="zz-sudo-spike-validate", body={"name": "zz-sudo-spike-validate", "expression": VALIDATE})
show = make("/policies/expression/", name="zz-sudo-spike-show", body={"name": "zz-sudo-spike-show", "expression": SHOW})
consent = make("/stages/consent/", name="zz-sudo-spike-consent", body={"name": "zz-sudo-spike-consent", "mode": "always_require"})
passkey = make("/stages/authenticator/validate/", name="zz-sudo-spike-passkey", body={
    "name": "zz-sudo-spike-passkey", "device_classes": ["webauthn"], "not_configured_action": "deny",
    "last_auth_threshold": "seconds=0", "webauthn_user_verification": "required"})
flow = make("/flows/instances/", slug="zz-sudo-spike-authz", body={"name": "zz sudo spike", "slug": "zz-sudo-spike-authz", "title": "Approve sudo",
                                         "designation": "authorization", "authentication": "require_authenticated",
                                         "policy_engine_mode": "all"})
api("POST", "/policies/bindings/", {"policy": validate["pk"], "target": flow["pk"], "order": 0, "enabled": True})
b1 = api("POST", "/flows/bindings/", {"target": flow["pk"], "stage": consent["pk"], "order": 10,
                                      "evaluate_on_plan": True, "re_evaluate_policies": False})
api("POST", "/policies/bindings/", {"policy": show["pk"], "target": b1["pk"], "order": 0, "enabled": True})
api("POST", "/flows/bindings/", {"target": flow["pk"], "stage": passkey["pk"], "order": 20})

key = api("POST", "/crypto/certificatekeypairs/generate/", {"common_name": "zz-sudo-spike-signing", "subject_alt_name": "", "validity_days": 30, "alg": "ecdsa"})
key = one("/crypto/certificatekeypairs/", name="zz-sudo-spike-signing")
inval = one("/flows/instances/", slug="default-provider-invalidation-flow")
openid = [m["pk"] for m in api("GET", "/propertymappings/provider/scope/?page_size=50")["results"] if m.get("managed") in (
    "goauthentik.io/providers/oauth2/scope-openid", "goauthentik.io/providers/oauth2/scope-profile")]
provider = api("POST", "/providers/oauth2/", {
    "name": "zz-sudo-spike", "authorization_flow": flow["pk"], "invalidation_flow": inval["pk"],
    "client_type": "confidential", "client_id": "zz-sudo-spike", "client_secret": "spike-secret",
    "redirect_uris": [{"matching_mode": "strict", "url": "http://127.0.0.1:8765/cb"}],
    "signing_key": key["pk"], "property_mappings": openid, "access_code_validity": "minutes=1",
    "access_token_validity": "minutes=5", "include_claims_in_id_token": True, "sub_mode": "user_username"})
api("POST", "/core/applications/", {"name": "zz sudo spike", "slug": "zz-sudo-spike", "provider": provider["pk"]})

# The test user: password login, then a passkey that the browser test enrolls.
user = api("POST", "/core/users/", {"username": "spikeuser", "name": "Spike User", "email": "spike@spike.invalid", "is_active": True, "path": "users"})
api("POST", f"/core/users/{user['pk']}/set_password/", {"password": "spike-user-pass-1"})
print(json.dumps({"flow": flow["slug"], "provider": provider["pk"], "user": user["pk"]}))
