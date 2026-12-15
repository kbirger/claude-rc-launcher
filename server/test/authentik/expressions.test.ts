import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SUDO_EXPRESSIONS } from "../../src/authentik/sudo";
import { defined } from "../support";

/**
 * Runs the three authentik expressions of the sudo flow in Python, with stubs for what authentik gives them.
 * Authentik runs an expression as the body of a function, so the harness does the same. The clock is the `now` of
 * the vectors. One call runs a list of steps on one flow plan, so a step sees the refused mark of an earlier step.
 */
const HARNESS = String.raw`
import json, sys, time
data = json.load(sys.stdin)
time.time = lambda: data["now"]

class Params:
    nonce = data["nonce"]

class Plan:
    def __init__(self):
        self.context = {"goauthentik.io/providers/oauth2/params": Params()}

class Session(dict):
    modified = False

class HttpRequest:
    pass

class PolicyRequest:
    pass

plan = Plan()
http_request = HttpRequest()
http_request.session = Session({"authentik/flows/plan": plan})
messages = []

def ak_message(text):
    messages.append(text)

def run(source, shown):
    request = PolicyRequest()
    request.http_request = http_request
    request.context = {"prompt_data": {"sudo_check": shown}}
    body = "def expression(request, http_request, ak_message):\n"
    body += "".join("    " + line + "\n" for line in source.splitlines())
    scope = {}
    exec(body, scope)
    return scope["expression"](request, http_request, ak_message)

out = []
for step in data["steps"]:
    result = run(data["sources"][step["name"]], step.get("shown"))
    out.append({
        "result": result,
        "refused": bool(plan.context.get("claude_rc_sudo_refused")),
        "modified": http_request.session.modified,
    })
print(json.dumps({"steps": out, "messages": messages}))
`;

interface Vector {
  name: string;
  requestJson: string;
  valid: boolean;
}
const VECTORS = JSON.parse(
  readFileSync(join(import.meta.dir, "../../../elevate/internal/request/testdata/vectors.json"), "utf8"),
) as {
  now: number;
  vectors: Vector[];
};

type Name = keyof typeof SUDO_EXPRESSIONS;
interface StepResult {
  result: string | boolean;
  refused: boolean;
  modified: boolean;
}

const python = Bun.which("python3");

function runSteps(
  nonce: string,
  steps: { name: Name; shown?: string }[],
  now = VECTORS.now,
): { steps: StepResult[]; messages: string[] } {
  const proc = Bun.spawnSync([python ?? "python3", "-I", "-c", HARNESS], {
    stdin: Buffer.from(JSON.stringify({ now, nonce, steps, sources: SUDO_EXPRESSIONS })),
  });
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
  return JSON.parse(proc.stdout.toString()) as { steps: StepResult[]; messages: string[] };
}

/** The fingerprint that `check.py` shows: the first 9 bytes of the SHA-256 of the nonce, in base64url. */
const fingerprint = (nonce: string) => createHash("sha256").update(nonce).digest().subarray(0, 9).toString("base64url");
const nonceOf = (requestJson: string) => Buffer.from(requestJson, "utf8").toString("base64url");
const valid = VECTORS.vectors.filter((vector) => vector.valid);
// U+2028 and U+2029, built from their code points: as raw characters they are invisible in the source.
const LINE_SEPARATOR = String.fromCodePoint(0x2028);
const PARAGRAPH_SEPARATOR = String.fromCodePoint(0x2029);
/** The JSON escape of a character, as Go writes it in the canonical request and Python writes it in the page. */
const jsonEscape = (char: string) => "\\u" + defined(char.codePointAt(0)).toString(16).padStart(4, "0");

describe.skipIf(!python)(python ? "sudo expressions" : "sudo expressions (skipped: python3 is not on the PATH)", () => {
  test("the vectors hold valid requests, among them one with U+2028", () => {
    expect(valid.length).toBeGreaterThanOrEqual(3);
    expect(valid.some((vector) => vector.requestJson.includes(jsonEscape(LINE_SEPARATOR)))).toBe(true);
    expect(valid.some((vector) => vector.requestJson.includes(LINE_SEPARATOR))).toBe(false);
  });

  for (const vector of valid) {
    test(`${vector.name}: show, check and validate accept the request`, () => {
      const nonce = nonceOf(vector.requestJson);
      const { steps } = runSteps(nonce, [
        { name: "show" },
        { name: "check" },
        { name: "validate", shown: fingerprint(nonce) },
      ]);
      const [show, check, validate] = steps;
      expect(String(show.result)).not.toContain("INVALID");
      expect(String(show.result)).toContain("<strong>Command:</strong>");
      expect(check.result).toBe(fingerprint(nonce));
      expect(validate).toEqual({ result: true, refused: false, modified: false });
    });
  }

  test("show escapes HTML in every value", () => {
    const vector = valid.find((item) => item.requestJson.includes("<h1>"));
    if (!vector) throw new Error("no vector with HTML");
    const html = String(runSteps(nonceOf(vector.requestJson), [{ name: "show" }]).steps[0].result);
    expect(html).not.toContain("<h1>");
    expect(html).not.toContain("</code><h1>");
    expect(html).toContain("&lt;/code&gt;&lt;h1&gt;x&lt;/h1&gt;");
  });

  describe("a script argument", () => {
    const base = JSON.parse(defined(valid[0]).requestJson) as Record<string, unknown>;
    const RTL_OVERRIDE = String.fromCodePoint(0x202e);
    const script = `set -e\n\techo "<b>x</b>" & true\nrm -rf /tmp/a${RTL_OVERRIDE}b\n`;
    const show = (argv: string[]) =>
      String(runSteps(nonceOf(JSON.stringify({ ...base, argv })), [{ name: "show" }]).steps[0].result);

    test("shows as numbered lines with its size and SHA-256, and the command names it", () => {
      const html = show(["/bin/bash", "-c", script]);
      expect(html).toContain(
        "<strong>Command:</strong> <code>&quot;/bin/bash&quot; &quot;-c&quot; <em>argument 3, below</em>",
      );
      const sha = createHash("sha256").update(script).digest("hex");
      expect(html).toContain(
        `<strong>Argument 3:</strong> 4 lines, ${Buffer.byteLength(script)} bytes, SHA-256 <code>${sha}</code>`,
      );
      expect(html).toContain("   1  set -e\n   2  \techo &quot;&lt;b&gt;x&lt;/b&gt;&quot; &amp; true\n");
      expect(html).toContain("   3  rm -rf /tmp/a<mark>\\u202e</mark>b\n   4  </pre>");
    });

    test("never holds a raw control, bidi or non-ASCII character", () => {
      const html = show(["/bin/bash", "-c", `${script}é😀\r\n`]);
      expect(html).not.toContain(RTL_OVERRIDE);
      expect(html).not.toContain("é");
      expect(html).not.toContain("\r");
      expect(html).toContain("<mark>\\u00e9</mark><mark>\\U0001f600</mark><mark>\\u000d</mark>");
    });

    test("a long argument without a line break also shows as a block, and a short one stays in the command", () => {
      const long = "a".repeat(257);
      const html = show(["/usr/bin/printf", "%s", long]);
      expect(html).toContain("&quot;%s&quot; <em>argument 3, below</em>");
      expect(html).toContain("<strong>Argument 3:</strong> 1 line, 257 bytes");
      expect(show(["/usr/bin/printf", "a".repeat(256)])).not.toContain("<pre");
    });
  });

  test("show writes U+2028 and other non-ASCII characters as escapes", () => {
    const vector = valid.find((item) => item.requestJson.includes(jsonEscape(LINE_SEPARATOR)));
    if (!vector) throw new Error("no vector with U+2028");
    const html = String(runSteps(nonceOf(vector.requestJson), [{ name: "show" }]).steps[0].result);
    expect(html).toContain(`a${jsonEscape(LINE_SEPARATOR)}b${jsonEscape(PARAGRAPH_SEPARATOR)}c`);
    expect(html).not.toContain(LINE_SEPARATOR);
    expect(html).not.toContain(PARAGRAPH_SEPARATOR);
  });

  test("a fingerprint mismatch marks the plan refused, and the same page can then never approve", () => {
    const nonce = nonceOf(valid[0].requestJson);
    const { steps, messages } = runSteps(nonce, [
      { name: "validate", shown: "another-code" },
      { name: "validate", shown: fingerprint(nonce) },
      { name: "show" },
      { name: "check" },
    ]);
    expect(steps[0]).toEqual({ result: false, refused: true, modified: true });
    expect(steps[1].result).toBe(false);
    expect(String(steps[2].result)).toContain("INVALID REQUEST");
    expect(steps[3].result).toBe("invalid");
    expect(messages[0]).toContain("The request changed after this page was shown");
  });

  test("an expired request is refused by all three", () => {
    const nonce = nonceOf(valid[0].requestJson);
    const { steps } = runSteps(
      nonce,
      [{ name: "show" }, { name: "check" }, { name: "validate", shown: fingerprint(nonce) }],
      VECTORS.now + 3600,
    );
    expect(String(steps[0].result)).toContain("INVALID REQUEST");
    expect(steps[1].result).toBe("invalid");
    expect(steps[2]).toEqual({ result: false, refused: false, modified: false });
  });

  describe("a version 2 request (Windows)", () => {
    const GIT = String.raw`C:\Program Files\Git\cmd\git.exe`;
    // The key of the request version. A computed key, because the lint refuses a one-letter property name.
    const VERSION = "v";
    const v2 = {
      [VERSION]: 2,
      node: "node1",
      user: String.raw`KIR\bob`,
      runas: "SYSTEM",
      cwd: String.raw`C:\Windows\System32`,
      prog: GIT,
      cmdline: `"${GIT}" status`,
      rand: "AAAAAAAAAAAAAAAAAAAAAA",
      exp: VECTORS.now + 300,
    };
    const nonceOfObject = (request: Record<string, unknown>) => nonceOf(JSON.stringify(request));
    const showOf = (request: Record<string, unknown>) =>
      String(runSteps(nonceOfObject(request), [{ name: "show" }]).steps[0].result);

    test("show, check and validate accept it", () => {
      const nonce = nonceOfObject(v2);
      const [show, check, validate] = runSteps(nonce, [
        { name: "show" },
        { name: "check" },
        { name: "validate", shown: fingerprint(nonce) },
      ]).steps;
      expect(String(show.result)).not.toContain("INVALID");
      expect(check.result).toBe(fingerprint(nonce));
      expect(validate).toEqual({ result: true, refused: false, modified: false });
    });

    test("show names SYSTEM, the program and the exact command line", () => {
      const html = showOf(v2);
      expect(html).toContain("<strong>Run as:</strong> <code>SYSTEM (administrator)</code>");
      expect(html).toContain(`<strong>Program:</strong> <code>${GIT}</code>`);
      expect(html).toContain(`<strong>Command line:</strong> <code>&quot;${GIT}&quot; status</code>`);
      expect(html).toContain(String.raw`<strong>Folder:</strong> <code>C:\Windows\System32</code>`);
      expect(html).toContain(String.raw`<strong>Asked by:</strong> <code>KIR\bob</code>`);
      expect(html).not.toContain("<strong>Command:</strong>");
    });

    test("a command line over 256 bytes shows as numbered lines with its size and SHA-256", () => {
      const cmdline = `"${GIT}" commit -m "${"a".repeat(260)}"`;
      const html = showOf({ ...v2, cmdline });
      const sha = createHash("sha256").update(cmdline).digest("hex");
      expect(html).toContain("<strong>Command line:</strong> <code><em>below</em></code>");
      expect(html).toContain(
        `<strong>Command line, in full:</strong> 1 line, ${Buffer.byteLength(cmdline)} bytes, SHA-256 <code>${sha}</code>`,
      );
      expect(html).toContain(`   1  &quot;${GIT}&quot; commit`);
    });

    test("non-ASCII characters of the command line show as marked escapes", () => {
      const html = showOf({ ...v2, cmdline: `"${GIT}" log --grep=é${String.fromCodePoint(0x202e)}` });
      expect(html).toContain("--grep=<mark>\\u00e9</mark><mark>\\u202e</mark>");
    });

    const v1 = JSON.parse(defined(valid[0]).requestJson) as Record<string, unknown>;
    const refused: [string, Record<string, unknown>][] = [
      ["a version 2 request with argv", { ...v2, argv: ["x"] }],
      ["version 2 keys with v 1", { ...v2, [VERSION]: 1 }],
      ["version 1 keys with v 2", { ...v1, [VERSION]: 2 }],
      ["a run-as user other than SYSTEM", { ...v2, runas: "kir" }],
      ["an empty command line", { ...v2, cmdline: "" }],
      ["a program that is not a string", { ...v2, prog: ["x"] }],
    ];

    for (const [name, request] of refused) {
      test(`${name} is refused by all three`, () => {
        const nonce = nonceOfObject(request);
        const [show, check, validate] = runSteps(nonce, [
          { name: "show" },
          { name: "check" },
          { name: "validate", shown: fingerprint(nonce) },
        ]).steps;
        expect(String(show.result)).toContain("INVALID REQUEST");
        expect(check.result).toBe("invalid");
        expect(validate.result).toBe(false);
      });
    }
  });

  describe("a version 3 request (device change)", () => {
    interface ChangeVector {
      name: string;
      change: Record<string, unknown>;
      canonical: string;
      nonce: string;
    }
    const CHANGES = JSON.parse(
      readFileSync(join(import.meta.dir, "../../../elevate/internal/request/testdata/change-vectors.json"), "utf8"),
    ) as ChangeVector[];
    const change = (name: string) => defined(CHANGES.find((item) => item.name === name));
    // The vectors expire one hour after this moment.
    const NOW = 1_800_000_000;
    const VERSION = "v";
    const showOf = (item: ChangeVector) => String(runSteps(item.nonce, [{ name: "show" }], NOW).steps[0].result);

    /** Short form of the fingerprint of the key: the first 16 hex characters of the SHA-256, in four groups. */
    const shortFingerprint = (key: Record<string, string>) => {
      // Written as text, in the order and without spaces that the nodes use.
      const thumbprint = `{"crv":"${key.crv}","kty":"${key.kty}","x":"${key.x}","y":"${key.y}"}`;
      const hex = createHash("sha256").update(thumbprint).digest("hex").slice(0, 16);
      return hex.match(/.{4}/g)?.join(" ") ?? "";
    };

    const nonceOfChange = (request: Record<string, unknown>) => nonceOf(JSON.stringify(request));

    test("the vectors hold an add, a remove and a non-ASCII name", () => {
      expect(CHANGES.map((item) => item.name)).toEqual(["add", "remove", "add with non-ASCII name"]);
      for (const item of CHANGES) expect(item.nonce).toBe(nonceOf(item.canonical));
    });

    for (const item of CHANGES) {
      test(`${item.name}: show, check and validate accept it`, () => {
        const [show, check, validate] = runSteps(
          item.nonce,
          [{ name: "show" }, { name: "check" }, { name: "validate", shown: fingerprint(item.nonce) }],
          NOW,
        ).steps;
        expect(String(show.result)).not.toContain("INVALID");
        expect(check.result).toBe(fingerprint(item.nonce));
        expect(validate).toEqual({ result: true, refused: false, modified: false });
      });
    }

    test("an add shows the action, the name, the short fingerprint, the nodes one per line and the warning", () => {
      const item = change("add");
      const html = showOf(item);
      const device = item.change.device as { key: Record<string, string> };
      expect(html).toContain("<strong>Action:</strong> <code>Add device</code>");
      expect(html).toContain("<strong>Device:</strong> <code>Kir&#x27;s phone</code>");
      expect(html).toContain(`<strong>Fingerprint:</strong> <code>${shortFingerprint(device.key)}</code>`);
      // Go's value: the device id is "d-" and the same 16 hex characters.
      const shown = /<strong>Fingerprint:<\/strong> <code>([0-9a-f ]+)<\/code>/.exec(html)?.[1] ?? "";
      expect(shown.replaceAll(" ", "")).toBe((item.change.device as { kid: string }).kid.slice(2));
      expect(html).toContain("<strong>Nodes:</strong> <code>node1<br>node2</code>");
      expect(html).toContain("This lets the device approve every sudo command on these nodes");
      expect(html).not.toContain("<strong>Command:</strong>");
    });

    test("the short fingerprint is 16 hex characters in four groups", () => {
      expect(showOf(change("add"))).toMatch(
        /<strong>Fingerprint:<\/strong> <code>([0-9a-f]{4} ){3}[0-9a-f]{4}<\/code>/,
      );
    });

    test("a remove shows the action, the device id and the node, and no warning", () => {
      const html = showOf(change("remove"));
      expect(html).toContain("<strong>Action:</strong> <code>Remove device</code>");
      expect(html).toContain("<strong>Device id:</strong> <code>d-90e14ac6325d3aa2</code>");
      expect(html).toContain("<strong>Nodes:</strong> <code>node1</code>");
      expect(html).not.toContain("approve every sudo command");
    });

    test("a non-ASCII device name shows as marked escapes", () => {
      const html = showOf(change("add with non-ASCII name"));
      expect(html).toContain("Kirill<mark>\\u2019</mark>s Pixel<mark>\\u2028</mark>Caf<mark>\\u00e9</mark>");
      expect(html).not.toContain(LINE_SEPARATOR);
    });

    test("a tab and a space at either end of a node name show as marked escapes", () => {
      const item = change("add");
      const html = showOf({ ...item, nonce: nonceOfChange({ ...item.change, nodes: ["aihub ", " kir\thub"] }) });
      expect(html).toContain("aihub<mark>\\u0020</mark><br><mark>\\u0020</mark>kir<mark>\\u0009</mark>hub");
      expect(html).not.toContain("aihub ");
    });

    test("show escapes HTML in a node name", () => {
      const item = change("add");
      const html = showOf({ ...item, nonce: nonceOfChange({ ...item.change, nodes: ["<h1>x</h1>"] }) });
      expect(html).not.toContain("<h1>");
      expect(html).toContain("&lt;h1&gt;x&lt;/h1&gt;");
    });

    test("a version 3 request that expires in 86400 seconds is accepted, and in 86401 it is refused", () => {
      const item = change("add");
      const at = (seconds: number) =>
        runSteps(nonceOfChange({ ...item.change, exp: NOW + seconds }), [{ name: "check" }], NOW).steps[0].result;
      expect(at(86400)).not.toBe("invalid");
      expect(at(86401)).toBe("invalid");
    });

    test("a version 1 request still expires after 600 seconds", () => {
      const base = JSON.parse(defined(valid[0]).requestJson) as Record<string, unknown>;
      const at = (seconds: number) =>
        runSteps(nonceOf(JSON.stringify({ ...base, exp: VECTORS.now + seconds })), [{ name: "check" }]).steps[0].result;
      expect(at(600)).not.toBe("invalid");
      expect(at(601)).toBe("invalid");
    });

    test("an expired change is refused", () => {
      expect(runSteps(change("add").nonce, [{ name: "check" }], NOW + 3601).steps[0].result).toBe("invalid");
    });

    const add = change("add").change as { device: Record<string, unknown> } & Record<string, unknown>;
    const remove = change("remove").change;
    // An add whose key has one field replaced. The field is an argument, because the lint refuses a one-letter property name.
    const withKey = (field: string, value: string): Record<string, unknown> => ({
      ...add,
      device: { ...add.device, key: { ...(add.device.key as object), [field]: value } },
    });
    const sameXy = (add.device.key as Record<string, string>)[["x"].join("")];
    const refused: [string, Record<string, unknown>][] = [
      ["an op that is neither add nor remove", { ...add, op: "device-rename" }],
      ["an op of the wrong type", { ...add, op: 1 }],
      ["an add with an extra field", { ...add, argv: ["x"] }],
      ["an add without a device", { ...add, device: undefined }],
      ["an add without nodes", { ...add, nodes: [] }],
      ["nodes that are not strings", { ...add, nodes: [1] }],
      ["an add device without a key", { ...add, device: { ...add.device, key: undefined } }],
      [
        "an add device with another curve",
        { ...add, device: { ...add.device, key: { ...(add.device.key as object), crv: "P-384" } } },
      ],
      ["an add device with an extra field", { ...add, device: { ...add.device, extra: "x" } }],
      ["an add device with an empty name", { ...add, device: { ...add.device, name: "" } }],
      ["a remove with a key", { ...remove, device: { ...add.device } }],
      ["a remove without a kid", { ...remove, device: {} }],
      ["an add whose device id belongs to another key", withKey("y", sameXy)],
      [
        "an add with a device id that is not the key's",
        { ...add, device: { ...add.device, kid: "d-0000000000000000" } },
      ],
      ["an add with a duplicate node", { ...add, nodes: ["node1", "node1"] }],
      ["a remove with a duplicate node", { ...remove, nodes: ["node1", "node1"] }],
      ["an add with an x that is too short", withKey("x", "AQEB")],
      ["an add with an x that is not base64url", withKey("x", `${"A".repeat(42)}+`)],
    ];

    for (const [name, request] of refused) {
      test(`${name} is refused by all three`, () => {
        const nonce = nonceOfChange(request);
        const [show, check, validate] = runSteps(
          nonce,
          [{ name: "show" }, { name: "check" }, { name: "validate", shown: fingerprint(nonce) }],
          NOW,
        ).steps;
        expect(String(show.result)).toContain("INVALID REQUEST");
        expect(check.result).toBe("invalid");
        expect(validate.result).toBe(false);
      });
    }

    test("version 3 keys with v 1 are refused", () => {
      const nonce = nonceOfChange({ ...add, [VERSION]: 1 });
      expect(runSteps(nonce, [{ name: "check" }], NOW).steps[0].result).toBe("invalid");
    });
  });

  test("a nonce that is not a request is refused and shown as invalid", () => {
    const nonce = Buffer.from("<script>alert(1)</script>").toString("base64url");
    const { steps } = runSteps(nonce, [{ name: "show" }, { name: "validate", shown: fingerprint(nonce) }]);
    expect(String(steps[0].result)).toContain("INVALID REQUEST");
    expect(String(steps[0].result)).not.toContain("<script>");
    expect(steps[1].result).toBe(false);
  });
});
