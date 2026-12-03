import base64, hashlib, html, json, time
def sudo_request(http_request):
    plan = http_request.session.get("authentik/flows/plan")
    params = plan.context.get("goauthentik.io/providers/oauth2/params") if plan else None
    if plan and plan.context.get("claude_rc_sudo_refused"):
        raise ValueError("this approval was refused, open a new link")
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

try:
    nonce, req = sudo_request(request.http_request)
except Exception as exc:
    ak_message("This sudo request is not valid: %s" % exc)
    return False
shown = request.context.get("prompt_data", {}).get("sudo_check")
if shown != fingerprint(nonce):
    plan = request.http_request.session.get("authentik/flows/plan")
    plan.context["claude_rc_sudo_refused"] = True
    request.http_request.session.modified = True
    ak_message("The request changed after this page was shown. Open a new link.")
    return False
return True
