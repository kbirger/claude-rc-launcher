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
    nonce, req = sudo_request(http_request)
except Exception as exc:
    return "<p><strong>INVALID REQUEST. Do not approve.</strong> " + html.escape(str(exc)) + "</p>"
def is_block(arg):
    # A long or multi-line argument, such as the script of `bash -c`, shows as a block of numbered lines.
    return "\n" in arg or len(arg.encode()) > 256
def visible(text):
    # Printable ASCII and tabs show as they are. Every other character, a bidi control or a look-alike letter
    # included, shows as a marked escape, so the lines read exactly as they run.
    out = []
    for ch in text:
        if ch == "\t" or 0x20 <= ord(ch) < 0x7f:
            out.append(html.escape(ch))
        else:
            code = ord(ch)
            out.append("<mark>%s</mark>" % (("\\u%04x" % code) if code <= 0xffff else ("\\U%08x" % code)))
    return "".join(out)
def block(title, text):
    # The full text as numbered lines, with its size and SHA-256, which the audit record of the node also holds.
    data = text.encode()
    lines = text.split("\n")
    numbered = "\n".join("%4d  %s" % (n + 1, visible(line)) for n, line in enumerate(lines))
    return ("<p><strong>%s:</strong> %d line%s, %d bytes, SHA-256 <code>%s</code></p>"
            "<pre style=\"white-space: pre; overflow-x: auto; max-height: 60vh\">%s</pre>"
            % (html.escape(title), len(lines), "" if len(lines) == 1 else "s", len(data), hashlib.sha256(data).hexdigest(), numbered))
left = int(req["exp"] - time.time())
def short_fingerprint(key):
    # The first 16 hex characters of the SHA-256 of the key thumbprint, in four groups. The thumbprint is
    # {"crv","kty","x","y"} in that order without spaces, as the nodes and the app compute it.
    thumbprint = json.dumps({"crv": key["crv"], "kty": key["kty"], "x": key["x"], "y": key["y"]}, separators=(",", ":"))
    digest = hashlib.sha256(thumbprint.encode()).hexdigest()[:16]
    return " ".join(digest[n:n + 4] for n in range(0, 16, 4))
asked = [] if req["v"] == 3 else [("Node", html.escape(str(req["node"]))), ("Asked by", html.escape(str(req["user"])))]
warning = ""
if req["v"] == 3:
    # A device change. The nodes are listed one per line, and the name shows as marked escapes if it is not plain.
    def marked(text):
        # A tab, and a space at either end, show as marked escapes too, so "aihub " differs from "aihub".
        out = []
        for index, ch in enumerate(text):
            if ch == "\t" or (ch == " " and index in (0, len(text) - 1)):
                out.append("<mark>\\u%04x</mark>" % ord(ch))
            else:
                out.append(visible(ch))
        return "".join(out)
    device = req["device"]
    nodes = "<br>".join(marked(node) for node in req["nodes"])
    if req["op"] == "device-add":
        rows = [("Action", "Add device"), ("Device", marked(device["name"])), ("Device id", marked(device["kid"])),
                ("Approver", marked(device["approver"])), ("Fingerprint", short_fingerprint(device["key"])), ("Nodes", nodes)]
        warning = "<p><strong>This lets the device approve every sudo command on these nodes</strong></p>"
    else:
        rows = [("Action", "Remove device"), ("Device id", marked(device["kid"])), ("Nodes", nodes)]
    blocks = []
elif req["v"] == 1:
    argv = req["argv"]
    words = []
    for i, arg in enumerate(argv):
        words.append("<em>argument %d, below</em>" % (i + 1) if is_block(arg) else html.escape(json.dumps(arg)))
    rows = ([("Run as", html.escape(str(req["runas"])))] + asked +
            [("Folder", html.escape(json.dumps(req["cwd"]))), ("Command", " ".join(words))])
    blocks = [block("Argument %d" % (i + 1), arg) for i, arg in enumerate(argv) if is_block(arg)]
else:
    # Windows: the program runs as SYSTEM with this exact command line. The command line is shown as one string,
    # because the program, not the node, splits it into arguments.
    cmdline = req["cmdline"]
    rows = ([("Run as", "SYSTEM (administrator)")] + asked +
            [("Folder", visible(str(req["cwd"]))), ("Program", visible(req["prog"])),
             ("Command line", "<em>below</em>" if is_block(cmdline) else visible(cmdline))])
    blocks = [block("Command line, in full", cmdline)] if is_block(cmdline) else []
rows.append(("Expires in", "%d s" % left))
page = "".join("<p><strong>%s:</strong> <code>%s</code></p>" % (html.escape(k), v) for k, v in rows)
return page + warning + "".join(blocks)
