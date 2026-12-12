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
    keys = {1: common | {"argv"}, 2: common | {"prog", "cmdline"}}
    if not isinstance(req, dict) or type(req.get("v")) is not int or set(req.keys()) != keys.get(req["v"]):
        raise ValueError("wrong fields")
    if req["v"] == 1 and (not isinstance(req["argv"], list) or not req["argv"] or not all(isinstance(a, str) for a in req["argv"])):
        raise ValueError("no valid command")
    if req["v"] == 2 and (req["runas"] != "SYSTEM" or not all(isinstance(req[k], str) and req[k] for k in ("prog", "cmdline"))):
        raise ValueError("no valid command")
    if not isinstance(req["exp"], int) or req["exp"] < time.time() or req["exp"] > time.time() + 600:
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
asked = [("Node", html.escape(str(req["node"]))), ("Asked by", html.escape(str(req["user"])))]
if req["v"] == 1:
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
return page + "".join(blocks)
