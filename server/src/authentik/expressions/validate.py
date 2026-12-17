import base64, hashlib, html, json, time
def sudo_request(http_request):
    plan = http_request.session.get("authentik/flows/plan")
    params = plan.context.get("goauthentik.io/providers/oauth2/params") if plan else None
    if plan and plan.context.get("claude_rc_sudo_refused"):
        raise ValueError("this approval was refused, open a new link")
    nonce = getattr(params, "nonce", None) or ""
    req = json.loads(base64.urlsafe_b64decode(nonce + "=" * (-len(nonce) % 4)))
    # Version 1 (Linux) has argv. Version 2 (Windows) has prog and cmdline, and runs as SYSTEM.
    common = {"v", "node", "user", "runas", "cwd", "rand", "exp"}
    # Version 3 changes the device keys of the nodes. It has no command, and it may live for 24 hours.
    keys = {1: common | {"argv"}, 2: common | {"prog", "cmdline"}, 3: {"v", "op", "nodes", "device", "rand", "exp"}}
    if not isinstance(req, dict) or type(req.get("v")) is not int or set(req.keys()) != keys.get(req["v"]):
        raise ValueError("wrong fields")
    if req["v"] == 1 and (not isinstance(req["argv"], list) or not req["argv"] or not all(isinstance(a, str) for a in req["argv"])):
        raise ValueError("no valid command")
    if req["v"] == 2 and (req["runas"] != "SYSTEM" or not all(isinstance(req[k], str) and req[k] for k in ("prog", "cmdline"))):
        raise ValueError("no valid command")
    if req["v"] == 3:
        bad_change = "no valid device change"
        def strings(values):
            return all(isinstance(value, str) and value for value in values)
        device = req["device"]
        if req["op"] not in ("device-add", "device-remove") or not isinstance(device, dict):
            raise ValueError(bad_change)
        if not isinstance(req["nodes"], list) or not req["nodes"] or not strings(req["nodes"]) or len(set(req["nodes"])) != len(req["nodes"]):
            raise ValueError(bad_change)
        if req["op"] == "device-remove":
            valid = set(device.keys()) == {"kid"} and strings([device["kid"]])
        else:
            key = device.get("key")
            valid = (set(device.keys()) == {"kid", "name", "approver", "key"} and strings([device["kid"], device["name"], device["approver"]])
                     and isinstance(key, dict) and set(key.keys()) == {"crv", "kty", "x", "y"}
                     and key["crv"] == "P-256" and key["kty"] == "EC" and strings([key["x"], key["y"]]))
            # x and y are 32 bytes in base64url without padding, which is 43 characters. The device id is "d-" and the
            # first 16 hex characters of the SHA-256 of the key thumbprint, so it cannot name another key.
            alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
            if valid:
                valid = all(len(key[name]) == 43 and all(char in alphabet for char in key[name]) for name in ("x", "y"))
            if valid:
                thumbprint = json.dumps({"crv": key["crv"], "kty": key["kty"], "x": key["x"], "y": key["y"]}, separators=(",", ":"))
                valid = device["kid"] == "d-" + hashlib.sha256(thumbprint.encode()).hexdigest()[:16]
        if not valid:
            raise ValueError(bad_change)
    longest = 86400 if req["v"] == 3 else 600
    if not isinstance(req["exp"], int) or req["exp"] < time.time() or req["exp"] > time.time() + longest:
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
