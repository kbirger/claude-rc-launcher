/* eslint-disable id-length -- x and y are the member names of an EC JWK */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { jwkFingerprint } from "../src/authentik/sudo";

// The device functions of deploy/windows/install.ps1, run with pwsh under Set-StrictMode -Version 2 (the mode of the
// script). They only load the function definitions: the installer itself never runs. The tests are skipped when pwsh
// is not installed. They found that `$x = if (...) { @(...) }` unrolls a list, which fails under StrictMode.
const SCRIPT = resolve(import.meta.dir, "../../deploy/windows/install.ps1");
const PWSH = Bun.which("pwsh");
const PWSH_TIMEOUT = 30_000;

const DRIVER = String.raw`
param([string]$Dir, [string]$Script)
Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($Script, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw 'install.ps1 does not parse' }
$names = 'Get-JsonValue', 'Get-KeyFingerprint', 'ConvertFrom-Coordinate', 'Read-DeviceKey', 'Get-DeviceValues', 'Get-Approvers',
  'Get-SudoDevices', 'ConvertTo-JsonText', 'Get-ElevateConfigText', 'ConvertFrom-ExistingDevice', 'Merge-ElevateState',
  'Get-DeviceKeyOfJwk', 'Test-Seconds',
  'Test-AuthentikGiven', 'Test-DeviceOptions', 'Test-SudoOptions', 'Test-AuthentikOptions'
$found = $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $names -contains $node.Name }, $true)
foreach ($function in $found) { . ([scriptblock]::Create($function.Extent.Text)) }

$SudoIssuer = $null; $SudoClientId = $null; $SudoApprover = $null; $SudoKeyFingerprint = $null; $SudoKeyFile = $null
$SudoNodeName = 'n1'; $SudoDeviceKey = @(); $SudoDeviceFingerprint = @(); $SudoDeviceName = @()
$ElevateConfig = Join-Path $Dir 'elevate.json'
$identity = [pscustomobject]@{ Name = 'D'; Sid = 'S-1' }

function Show([string]$Label, [scriptblock]$Body) {
  try { $result = & $Body } catch { $result = 'ERROR: ' + $_.Exception.Message }
  [Console]::Out.WriteLine('@@' + $Label + '@@' + [regex]::Replace([string]$result, '\s*\r?\n\s*', ' '))
}
function Config($Key, $Added) {
  $state = Merge-ElevateState $Added
  Get-ElevateConfigText $Key $state.Devices $state.Removed $identity 'C:\x'
}
function Fingerprint([string]$File) { Get-KeyFingerprint (Read-DeviceKey $File) }

Show 'device-only' {
  $script:SudoDeviceKey = @((Join-Path $Dir 'phone.json')); $script:SudoDeviceFingerprint = @(Fingerprint $SudoDeviceKey[0])
  $script:SudoDeviceName = @('Phone')
  Test-SudoOptions
  Config $null (Get-SudoDevices)
}
$SudoDeviceName = @()
Show 'one-approver' {
  $script:SudoIssuer = 'https://a.example/'; $script:SudoClientId = 'c'; $script:SudoApprover = 'boss'
  (Get-SudoDevices)[0].Approver
}
Show 'two-approvers' {
  $script:SudoApprover = 'boss,kim'
  (Get-SudoDevices)[0].Approver
}
$SudoIssuer = $null; $SudoClientId = $null; $SudoApprover = $null
Show 'array-file' {
  $script:SudoDeviceKey = @((Join-Path $Dir 'array.json')); $script:SudoDeviceFingerprint = @()
  Read-DeviceKey $SudoDeviceKey[0]
}
$SudoDeviceKey = @((Join-Path $Dir 'phone.json')); $SudoDeviceFingerprint = @(Fingerprint $SudoDeviceKey[0])
$added = Get-SudoDevices
[IO.File]::WriteAllText($ElevateConfig, [IO.File]::ReadAllText((Join-Path $Dir 'existing.json')))
Show 'reinstall' { Config $null $added }
[IO.File]::WriteAllText($ElevateConfig, [IO.File]::ReadAllText((Join-Path $Dir 'same-kid.json')))
Show 'replace' { Config $null $added }
[IO.File]::WriteAllText($ElevateConfig, '{nope')
Show 'unreadable' { Config $null $added }
foreach ($name in 'bad-coordinate', 'bad-kid', 'dup-kid', 'fraction', 'boolean', 'bad-curve') {
  [IO.File]::WriteAllText($ElevateConfig, [IO.File]::ReadAllText((Join-Path $Dir ($name + '.json'))))
  Show $name { Config $null $added }
}
[IO.File]::WriteAllText($ElevateConfig, [IO.File]::ReadAllText((Join-Path $Dir 'removed-flag.json')))
Show 'removed-flag' { Config $null $added }
function Warnings { @(Config $null $added 3>&1 | Where-Object { $_ -is [System.Management.Automation.WarningRecord] } | ForEach-Object { $_.Message }) -join ';' }
[IO.File]::WriteAllText($ElevateConfig, [IO.File]::ReadAllText((Join-Path $Dir 'authentik.json')))
Show 'authentik-dropped' { Warnings }
[IO.File]::WriteAllText($ElevateConfig, [IO.File]::ReadAllText((Join-Path $Dir 'existing.json')))
Show 'no-authentik' { Warnings }
`;

describe.skipIf(PWSH === null)("install.ps1 device functions (pwsh, StrictMode 2)", () => {
  let dir: string;
  const results = new Map<string, string>();

  const jwk = () => generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ format: "jwk" });
  const entry = (key: ReturnType<typeof jwk>, name: string) => ({
    kid: `d-${jwkFingerprint({ crv: "P-256", kty: "EC", x: String(key.x), y: String(key.y) }).slice(0, 16)}`,
    name,
    approver: "old",
    key: { crv: "P-256", kty: "EC", x: key.x, y: key.y },
    addedAt: 1_700_000_000,
    changedAt: 1_700_000_000,
  });

  // pwsh starts slowly on CI runners, so it runs once for the whole file, with a longer limit than one test has.
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "windevices-"));
    const phone = jwk();
    const tablet = jwk();
    await writeFile(join(dir, "phone.json"), JSON.stringify(phone));
    await writeFile(join(dir, "array.json"), JSON.stringify([phone]));
    const removed = [{ kid: "d-0123456789abcdef", at: 1_700_000_001 }];
    await writeFile(
      join(dir, "existing.json"),
      JSON.stringify({ node: "n1", devices: [entry(tablet, "Tablet")], removed }),
    );
    await writeFile(
      join(dir, "same-kid.json"),
      JSON.stringify({ node: "n1", devices: [entry(phone, "Old name")], removed }),
    );
    const good = entry(tablet, "Tablet");
    const files: Record<string, unknown> = {
      "bad-coordinate": { devices: [{ ...good, key: { ...good.key, x: "AA" } }] },
      "bad-curve": { devices: [{ ...good, key: { ...good.key, crv: "P-384" } }] },
      "bad-kid": { devices: [{ ...good, kid: "d-0000000000000000" }] },
      "dup-kid": { devices: [good, { ...good, name: "Again" }] },
      fraction: { devices: [{ ...good, addedAt: 1.5 }] },
      "removed-flag": { devices: [], removed: [...removed, { kid: entry(phone, "x").kid, at: 1_700_000_002 }] },
      authentik: { node: "n1", issuer: "https://a.example/", clientId: "c", approvers: ["boss"], devices: [good] },
    };

    for (const [name, content] of Object.entries(files))
      await writeFile(join(dir, `${name}.json`), JSON.stringify(content));
    // JSON.stringify cannot make a boolean time on purpose here, so the file is written as text.
    await writeFile(
      join(dir, "boolean.json"),
      JSON.stringify({ devices: [{ ...good, addedAt: 0 }] }).replace('"addedAt":0', '"addedAt":true'),
    );
    await writeFile(join(dir, "driver.ps1"), DRIVER);
    const run = Bun.spawnSync([PWSH ?? "pwsh", "-NoProfile", "-File", join(dir, "driver.ps1"), dir, SCRIPT]);
    const output = `${run.stdout.toString()}${run.stderr.toString()}`;
    expect(run.exitCode, output).toBe(0);
    results.clear();

    for (const line of output.split("\n")) {
      const match = /^@@([\w-]+)@@(.*)$/.exec(line.trim());
      if (match) results.set(match[1], match[2]);
    }
  }, PWSH_TIMEOUT);
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const config = (label: string) => JSON.parse(results.get(label) ?? "null") as Record<string, unknown>;

  test("a node with devices only gets devices and no authentik member, with no list unrolled", () => {
    const device = config("device-only");
    expect(device.issuer).toBeUndefined();
    expect(device.keys).toBeUndefined();
    expect(device.devices).toHaveLength(1);
    expect(device).toMatchObject({ devices: [{ name: "Phone", approver: "Phone" }] });
  });

  test("one authentik approver is the default approver, and two give the device name", () => {
    expect(results.get("one-approver")).toBe("boss");
    expect(results.get("two-approvers")).toMatch(/^d-[0-9a-f]{16}$/);
  });

  test("a key file that holds a list of one JWK is refused", () => {
    expect(results.get("array-file")).toContain("must hold one JWK");
  });

  test("a reinstall keeps the devices and the removed list, and adds the device of the flags", () => {
    const kept = config("reinstall") as { devices: { name: string }[]; removed: { kid: string; at: number }[] };
    expect(kept.devices).toHaveLength(2);
    expect(kept.devices[0]?.name).toBe("Tablet");
    expect(kept.devices[1]?.name).toMatch(/^d-/);
    expect(kept.removed).toEqual([{ kid: "d-0123456789abcdef", at: 1_700_000_001 }]);
  });

  test("a flag device with a kept kid replaces it and keeps the old addedAt", () => {
    const replaced = config("replace") as { devices: { name: string; addedAt: number; changedAt: number }[] };
    expect(replaced.devices).toHaveLength(1);
    expect(replaced.devices[0]?.addedAt).toBe(1_700_000_000);
    expect(replaced.devices[0]?.changedAt).toBeGreaterThan(1_700_000_000);
    expect(replaced.devices[0]?.name).toMatch(/^d-/);
  });

  test("a file that cannot be read stops the install", () => {
    expect(results.get("unreadable")).toContain("cannot be read");
  });

  test.each(["bad-coordinate", "bad-curve", "bad-kid", "dup-kid", "fraction", "boolean"])(
    "a kept device that the helper would refuse (%s) stops the install",
    (label) => {
      expect(results.get(label)).toContain("cannot be read");
    },
  );

  test("a reinstall without the authentik flags over a file with authentik warns that authentik goes", () => {
    expect(results.get("authentik-dropped")).toBe(
      "authentik is removed from this node; pass the authentik flags to keep it",
    );
    expect(results.get("no-authentik")).toBe("");
  });

  test("a flag device is no longer removed: its marker goes and the others stay", () => {
    const state = config("removed-flag") as { removed: { kid: string; at: number }[] };
    expect(state.removed).toEqual([{ kid: "d-0123456789abcdef", at: 1_700_000_001 }]);
  });
});

// The same guard without pwsh: an `if` that gives `@(...)` unrolls it, and under StrictMode `.Count` then fails.
test("the device functions of install.ps1 never assign an if that gives a @() list", async () => {
  const script = await readFile(SCRIPT, "utf8");
  const devices = script.slice(
    script.indexOf("function Get-SudoDevices"),
    script.indexOf("function Get-ElevateSource"),
  );
  expect(devices.length).toBeGreaterThan(500);
  expect(devices).not.toMatch(/=\s*if \([^)]*\)\s*\{\s*@\(/);
});
