# Second layout: the display and the refusal live in a prompt stage, which is not cached.
import json, sys, urllib.request
env = dict(l.strip().split("=", 1) for l in open("/tmp/sudo-spike/local/.env") if "=" in l)
def api(method, path, body=None):
    req = urllib.request.Request("http://localhost:19000/api/v3" + path, method=method, data=json.dumps(body).encode() if body is not None else None,
        headers={"Authorization": "Bearer " + env["AUTHENTIK_BOOTSTRAP_TOKEN"], "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req) as r:
            d = r.read(); return json.loads(d) if d else None
    except urllib.error.HTTPError as e:
        sys.exit(f"{method} {path} -> {e.code} {e.read().decode()[:800]}")
def results(path): return api("GET", path + ("&" if "?" in path else "?") + "page_size=200")["results"]

flow = [f for f in results("/flows/instances/") if f["slug"] == "zz-sudo-spike-authz"][0]
# Remove the cached parts of the first layout.
for b in [b for b in results("/policies/bindings/") if b["target"] == flow["pk"]]:
    api("DELETE", f"/policies/bindings/{b['pk']}/"); print("removed flow policy binding")
for b in [b for b in results("/flows/bindings/") if b["target"] == flow["pk"]]:
    if b["stage_obj"]["name"] == "zz-sudo-spike-consent":
        api("DELETE", f"/flows/bindings/{b['pk']}/"); print("removed consent binding")

COMMON = r'''
import base64, hashlib, html, json, time
def sudo_request(http_request):
    plan = http_request.session.get("authentik/flows/plan")
    params = plan.context.get("goauthentik.io/providers/oauth2/params") if plan else None
    nonce = getattr(params, "nonce", None) or ""
    req = json.loads(base64.urlsafe_b64decode(nonce + "=" * (-len(nonce) % 4)))
    keys = {"v", "node", "user", "runas", "cwd", "argv", "rand", "exp"}
    if not isinstance(req, dict) or set(req.keys()) != keys or req["v"] != 1:
        raise ValueError("wrong fields")
    if not isinstance(req["argv"], list) or not req["argv"] or not all(isinstance(a, str) for a in req["argv"]):
        raise ValueError("no valid command")
    if not isinstance(req["exp"], int) or req["exp"] < time.time() or req["exp"] > time.time() + 600:
        raise ValueError("expired or too long")
    return nonce, req
def fingerprint(nonce):
    return base64.urlsafe_b64encode(hashlib.sha256(nonce.encode()).digest()[:9]).decode()
'''

SHOW = COMMON + r'''
try:
    nonce, req = sudo_request(http_request)
except Exception as exc:
    return "<p><strong>INVALID REQUEST. Do not approve.</strong> " + html.escape(str(exc)) + "</p>"
left = int(req["exp"] - time.time())
rows = [("Run as", req["runas"]), ("Node", req["node"]), ("Asked by", req["user"]),
        ("Folder", json.dumps(req["cwd"])), ("Command", json.dumps(req["argv"])), ("Expires in", "%d s" % left)]
return "".join("<p><strong>%s:</strong> <code>%s</code></p>" % (html.escape(k), html.escape(str(v))) for k, v in rows)
'''

CHECK = COMMON + r'''
try:
    nonce, req = sudo_request(http_request)
    return fingerprint(nonce)
except Exception:
    return "invalid"
'''

VALIDATE = COMMON + r'''
try:
    nonce, req = sudo_request(request.http_request)
except Exception as exc:
    ak_message("This sudo request is not valid: %s" % exc)
    return False
shown = request.context.get("prompt_data", {}).get("sudo_check")
if shown != fingerprint(nonce):
    ak_message("The request changed after this page was shown. Start again.")
    return False
return True
'''

f_show = api("POST", "/stages/prompt/prompts/", {"name": "zz-sudo-spike-show", "field_key": "sudo_display", "label": "Request",
    "type": "static", "required": False, "initial_value": SHOW, "initial_value_expression": True, "order": 0})
f_check = api("POST", "/stages/prompt/prompts/", {"name": "zz-sudo-spike-check", "field_key": "sudo_check", "label": "Request code",
    "type": "text", "required": True, "initial_value": CHECK, "initial_value_expression": True, "order": 1})
pol = api("POST", "/policies/expression/", {"name": "zz-sudo-spike-validate2", "expression": VALIDATE})
stage = api("POST", "/stages/prompt/stages/", {"name": "zz-sudo-spike-prompt", "fields": [f_show["pk"], f_check["pk"]],
    "validation_policies": [pol["pk"]]})
api("POST", "/flows/bindings/", {"target": flow["pk"], "stage": stage["pk"], "order": 10})
print("prompt stage bound")
