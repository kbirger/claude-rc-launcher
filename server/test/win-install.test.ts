import { afterEach, beforeEach, describe, expect, test, setDefaultTimeout } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { jwkFingerprint } from "../src/authentik/sudo";
import { defined } from "./support";

// Each test starts PowerShell, which can take longer than the default 5 seconds on a busy runner.
if (process.platform === "win32") setDefaultTimeout(60_000);

// deploy/windows/install.ps1 only runs on Windows. -NoService puts the files in place. Run these tests in an elevated
// prompt: the installer sets a restricted ACL on the bin folder, and a non-admin owner then cannot write into it.
// The old-layout reinstall needs a registered service, so only the text checks cover it.
const SCRIPT = resolve(import.meta.dir, "../../deploy/windows/install.ps1");
const windows = process.platform === "win32";

let dir: string;
let bin: string;
let winsw: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "winstall-"));
  bin = join(dir, "fake-node.exe");
  winsw = join(dir, "fake-winsw.exe");
  await writeFile(bin, "MZ fake node binary");
  await writeFile(winsw, "MZ fake winsw");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Runs install.ps1 in Windows PowerShell 5.1, or in PowerShell 7 with shell "pwsh.exe". */
async function install(extra: string[] = [], over: { binary?: string; shell?: string } = {}) {
  const subprocess = Bun.spawn(
    [
      over.shell ?? "powershell.exe",
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      SCRIPT,
      "-NoService",
      "-NoClient",
      // A test never installs a Windows feature: it skips the OpenSSH step unless it gives a folder of its own.
      ...(extra.includes("-SshClientDir") ? [] : ["-NoSshClient"]),
      "-ClientRegistryKey",
      "HKCU:\\Software\\claude-rc-unused",
      "-Binary",
      over.binary ?? bin,
      "-WinSW",
      winsw,
      "-InstallDir",
      join(dir, "app"),
      "-DataDir",
      join(dir, "data"),
      ...extra,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [out, err, code] = await Promise.all([
    new Response(subprocess.stdout).text(),
    new Response(subprocess.stderr).text(),
    subprocess.exited,
  ]);
  return { out, err, code };
}

/** Runs only Get-ConfigProblems of install.ps1 on a file. The whole script calls it after it registers a service. */
async function configProblems(shell: string, lines: string[]): Promise<string[]> {
  const source = await readFile(SCRIPT, "utf8");
  const body = defined(/^function Get-ConfigProblems[\s\S]*?^\}/m.exec(source)?.[0]);
  const config = join(dir, "config.toml");
  const script = join(dir, "problems.ps1");
  await writeFile(config, lines.join("\n") + "\n");
  await writeFile(script, `${body}\nGet-ConfigProblems '${config}'\n`);
  const subprocess = Bun.spawnSync([shell, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script]);
  expect(subprocess.stderr.toString()).toBe("");
  return subprocess.stdout.toString().split(/\r?\n/).filter(Boolean);
}

describe.skipIf(!windows).each(["powershell.exe", "pwsh.exe"])("install.ps1 Get-ConfigProblems in %s", (shell) => {
  test("lists each line that still has a placeholder with its number, and leaves comments out", async () => {
    const problems = await configProblems(shell, [
      "# public_key = replace-with-comment",
      'service_user = "__SERVICE_USER__"',
      "roots = ['C:\\a#b'] # was example.com",
      '  names = ["a#b", "pi.example.com"]   # the names',
      "[[node_auth.hub_key]]",
    ]);
    expect(problems).toEqual([
      "replace the placeholder values:",
      '      line 2: service_user = "__SERVICE_USER__"',
      '      line 4: names = ["a#b", "pi.example.com"]',
    ]);
  });

  test("a finished file has no problems", async () => {
    expect(await configProblems(shell, ['names = ["pi.internal"] # example.com', "[[node_auth.secret]]"])).toEqual([]);
  });
});

describe.skipIf(!windows)("install.ps1 -NoService", () => {
  test("puts the binary, WinSW, the definition and a new config in place", async () => {
    const result = await install(["-Account", "TESTPC\\svcuser"].slice(0, 0));
    expect(result.code).toBe(0);
    expect(await readFile(join(dir, "app", "service", "claude-rc-launcher.exe"), "utf8")).toBe("MZ fake node binary");
    expect(await readFile(join(dir, "app", "service", "claude-rc-launcher-svc.exe"), "utf8")).toBe("MZ fake winsw");
    expect(await readFile(join(dir, "app", "service", "claude-rc-launcher-run.ps1"), "utf8")).toContain(
      "update-pending.json",
    );
    const xml = await readFile(join(dir, "app", "service", "claude-rc-launcher-svc.xml"), "utf8");
    expect(xml).toContain("<id>claude-rc-launcher</id>");
    expect(xml).toContain("<executable>powershell.exe</executable>");
    expect(xml).toContain(`-Config "${join(dir, "data", "config.toml")}" -DataDir "${join(dir, "data")}"`);
    expect(xml).toContain('-File "%BASE%\\claude-rc-launcher-run.ps1" -Exe "%BASE%\\claude-rc-launcher.exe"');
    expect(xml).toContain(`<logpath>${join(dir, "data", "logs")}</logpath>`);
    expect(xml).not.toMatch(/@[A-Z_]+@/); // every token was replaced
    const conf = await readFile(join(dir, "data", "config.toml"), "utf8");
    expect(conf).toContain('mode = "node"');
    expect(conf).not.toContain("__SERVICE_USER__");
    expect(conf).toMatch(/^service_user = "[^"\\]+"$/m); // the short account name, without the domain
  });

  test("an existing config.toml is never changed, and the binary is replaced on a second run", async () => {
    await install();
    const conf = join(dir, "data", "config.toml");
    await writeFile(conf, 'mode = "node"\n# MY EDIT\n');
    await writeFile(bin, "MZ newer binary");
    const result = await install();
    expect(result.code).toBe(0);
    expect(result.out).toContain("Keeping existing");
    expect(await readFile(conf, "utf8")).toBe('mode = "node"\n# MY EDIT\n');
    expect(await readFile(join(dir, "app", "service", "claude-rc-launcher.exe"), "utf8")).toBe("MZ newer binary");
  });

  test("a file that is not a Windows executable is refused and nothing is installed", async () => {
    const html = join(dir, "error-page.exe");
    await writeFile(html, "<html>404</html>");
    const result = await install([], { binary: html });
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("is not a Windows executable");
    expect(await Bun.file(join(dir, "app", "service", "claude-rc-launcher.exe")).exists()).toBe(false);
  });

  test("-NoSshClient skips the OpenSSH client step", async () => {
    const result = await install();
    expect(result.code).toBe(0);
    expect(result.out).toContain("Skipping the OpenSSH client check");
  });

  test("a folder with no OpenSSH client leaves SSH access off and the install goes on", async () => {
    const empty = join(dir, "no-ssh");
    await mkdir(empty);
    const result = await install(["-SshClientDir", empty]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("No usable Windows OpenSSH client was found");
    expect(existsSync(join(dir, "data", "config.toml"))).toBe(true);
  });

  const system = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "OpenSSH");
  test.skipIf(!existsSync(join(system, "ssh.exe")))("a folder with a Windows OpenSSH client is accepted", async () => {
    const copy = join(dir, "with-ssh");
    await mkdir(copy);
    await Bun.write(join(copy, "ssh.exe"), Bun.file(join(system, "ssh.exe")));
    await Bun.write(join(copy, "ssh-add.exe"), Bun.file(join(system, "ssh-add.exe")));
    const result = await install(["-SshClientDir", copy]);
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/The Windows OpenSSH client \d+\.\d+ is in /);
  });

  test("a built-in service account is refused", async () => {
    const result = await install(["-Account", "NT AUTHORITY\\SYSTEM"]);
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("must run as a user account");
  });

  test("a bad release tag is refused before any download", async () => {
    const subprocess = Bun.spawn(
      [
        "powershell.exe",
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        SCRIPT,
        "-NoService",
        "-NoSshClient",
        "-Release",
        "not-a-tag",
        "-WinSW",
        winsw,
        "-InstallDir",
        join(dir, "app"),
        "-DataDir",
        join(dir, "data"),
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [err, code] = await Promise.all([new Response(subprocess.stderr).text(), subprocess.exited]);
    expect(code).not.toBe(0);
    expect(err).toContain("invalid release tag");
  });
});

// PowerShell is not available on every machine that runs these tests, so the layout and the registry value are also checked by text.
describe("install.ps1: the layout and the client registry value (text checks)", () => {
  let script: string;
  beforeEach(async () => {
    script = await readFile(SCRIPT, "utf8");
  });

  test("the registry file is gone: no -RegistryDir, no -ClientDir parameter, no claude-rc-registry", () => {
    expect(script).not.toContain("$RegistryDir");
    expect(script).not.toContain("claude-rc-registry");
    expect(script).not.toMatch(/\[string\]\$ClientDir\b/);
    expect(script).not.toContain("icacls.exe $RegistryDir");
    expect(script).not.toContain("Test-TrustedOwner");
    expect(script).not.toContain("Set-AdminOwner");
    expect(script).not.toContain("Test-ReparsePoint");
  });

  test("-InstallDir defaults to Program Files\\claude-rc, and bin and service live under it", () => {
    expect(script).toContain("[string]$InstallDir = (Join-Path $env:ProgramFiles 'claude-rc')");
    expect(script).toContain("$ClientDir = Join-Path $InstallDir 'bin'");
    expect(script).toContain("$ServiceDir = Join-Path $InstallDir 'service'");
  });

  test("the key is -ClientRegistryKey, default HKLM:\\SOFTWARE\\claude-rc, and the value Client is set with Set-ItemProperty", () => {
    expect(script).toContain("[string]$ClientRegistryKey = 'HKLM:\\SOFTWARE\\claude-rc'");
    expect(script).toMatch(/Set-ItemProperty [^\n]*-Name Client\b/);
    expect(script).toContain("-Type String");
    expect(script).toContain("New-Item -Path $ClientRegistryKey -Force");
  });

  test("a failed registry write is a warning, and the step lives in the client branch that -NoClient skips", () => {
    const fn = script.slice(
      script.indexOf("function Register-Client"),
      script.indexOf("function Install-ClientAndPath"),
    );
    expect(fn).toContain("try {");
    expect(fn).toContain('Write-Warning "cannot write the client registry value');
    expect(script).toMatch(/Write-Host "Installed \$clientDest"\r?\n[\s\S]{0,400}Register-Client \$clientDest/);
    expect(script).toContain("if (-not $NoClient) { Install-ClientAndPath $clientSource }");
    expect(defined(script.match(/Register-Client \$clientDest/g)).length).toBe(1);
  });

  test("the Modify grant goes to the service folder only", () => {
    const grants = script.split(/\r?\n/).filter((part) => part.includes("icacls.exe") && part.includes("/grant "));
    expect(grants).toHaveLength(1);
    expect(grants[0]).toContain("icacls.exe $ServiceDir /grant");
    expect(script).not.toMatch(/icacls\.exe \$InstallDir/);
    expect(script).not.toMatch(/icacls\.exe \$ClientDir \/grant /);
  });

  test("the old layout is recognised: no -InstallDir, an old service exe, and no new service folder", () => {
    expect(script).toContain("$PSBoundParameters.ContainsKey('InstallDir')");
    expect(script).toContain("claude-rc-launcher\\$Name-svc.exe");
    expect(script).toContain("-not (Test-Path -LiteralPath $ServiceDir)");
  });

  test("the old client is deleted and the old PATH entry is replaced", () => {
    expect(script).toContain("$oldClient = Join-Path $InstallDir 'claude-rc.exe'");
    expect(script).toContain("Remove-Item -LiteralPath $oldClient");
    expect(script).toContain("Remove-MachinePath $InstallDir $PathRegistryKey");
  });

  test("the old PATH entry is removed on every run of the PATH step, not only when the old exe was deleted", () => {
    expect(script).not.toContain("$migrate");
    expect(script).toMatch(/if \(\$dropOldPath -and \(Remove-MachinePath \$InstallDir \$PathRegistryKey\)\) \{/);
  });

  test("a locked old client only warns about the old client", () => {
    expect(script).toContain("could not remove the old client ${oldClient}");
  });

  test("the bootstrap forwards only the options that the inner script declares", () => {
    expect(script).toContain("$declared = (Get-Command -Name $inner).Parameters");
    expect(script).toContain("if ($declared.ContainsKey($k))");
  });

  test("the OpenSSH feature install falls back to dism.exe when the cmdlet is missing", () => {
    expect(script).toContain("Get-Command -Name Add-WindowsCapability -ErrorAction SilentlyContinue");
    expect(script).toContain("Import-Module -Name DISM -UseWindowsPowerShell");
    expect(script).toContain("/Add-Capability");
    expect(script).toContain("-notin @(0, 3010)");
  });

  test("the OpenSSH feature install has a time limit and is never a stop for the install", () => {
    expect(script).toContain("Wait-Job -Job $job -Timeout 600");
    expect(script).toContain("The install of the OpenSSH Client failed");
  });

  test("-NoService writes no registry value unless a test key is given", () => {
    expect(script).toContain("$NoService -and -not $ClientOnly -and $ClientRegistryKey -eq $DefaultClientKey");
    expect(script).toContain("The client registry value was not written (-NoService).");
  });

  test("bin gets its own ACL: no inheritance, SYSTEM and Administrators full, Users read and execute", () => {
    expect(script).toContain(
      "& icacls.exe $ClientDir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)RX'",
    );
    expect(script).toContain('throw "icacls failed on $ClientDir"');
  });

  test("the old layout applies only while the service is registered there", () => {
    expect(script).toContain("$RegisteredDir.TrimEnd('\\') -ieq (Split-Path -Parent $OldServiceExe).TrimEnd('\\')");
    expect(script).toContain("Get-CimInstance Win32_Service");
  });

  test("a service that runs from another folder stops the install", () => {
    expect(script).toContain("$runsFrom.TrimEnd('\\') -ine $ServiceDir.TrimEnd('\\')");
    expect(script).toContain(
      "the service runs from $runsFrom, not from $ServiceDir. Give that folder as -InstallDir, or run -Uninstall first and delete it",
    );
  });

  test("only the default parent folder, or one that holds the old client, leaves the PATH", () => {
    expect(script).toContain("$dropOldPath = $hadOldClient -or ($InstallDir.TrimEnd('\\') -ieq $DefaultInstallDir)");
    expect(script).toContain("if ($dropOldPath -and (Remove-MachinePath $InstallDir $PathRegistryKey))");
    expect(script).toContain("$DefaultInstallDir = (Join-Path $env:ProgramFiles 'claude-rc').TrimEnd('\\')");
    const un = script.slice(script.indexOf("if ($Uninstall) {"), script.indexOf("# ---- checks"));
    expect(un).toContain("$InstallDir.TrimEnd('\\') -ieq $DefaultInstallDir");
    expect(un).toContain("Join-Path $InstallDir 'claude-rc.exe'");
  });

  test("-Uninstall removes both PATH entries and says what it keeps", () => {
    const un = script.slice(script.indexOf("if ($Uninstall) {"), script.indexOf("# ---- checks"));
    expect(un).toContain("foreach ($dir in $oldDirs)");
    expect(un).toContain("Remove-MachinePath $dir $PathRegistryKey");
    expect(un).toContain("Kept:");
    expect(un).toContain("registry value");
  });
});

describe.skipIf(!windows)("install.ps1: the layout and the client registry value (Windows)", () => {
  const keyName = () => `claude-rc-regtest-${Math.random().toString(36).slice(2)}`;
  let clientKey: string;
  let pathKey: string;
  let client: string;

  const ps = async (command: string) => {
    const subprocess = Bun.spawn(["powershell.exe", "-NoProfile", "-Command", command], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, code] = await Promise.all([new Response(subprocess.stdout).text(), subprocess.exited]);
    return { out: out.trim(), code };
  };

  const clientValue = async () =>
    (await ps(`(Get-ItemProperty -LiteralPath '${clientKey}' -ErrorAction SilentlyContinue).Client`)).out;
  const pathValue = async () =>
    (
      await ps(
        `(Get-Item -LiteralPath '${pathKey}').GetValue('Path','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)`,
      )
    ).out;

  // Every run names -InstallDir. A run without it would use the REAL Program Files (an env override did not take effect on Windows).
  const run = async (extra: string[], opts: { env?: Record<string, string> } = {}) => {
    const args = [
      "powershell.exe",
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      SCRIPT,
      "-NoService",
      "-NoSshClient",
      "-Binary",
      bin,
      "-WinSW",
      winsw,
      "-ClientBinary",
      client,
      "-DataDir",
      join(dir, "data"),
      "-ClientRegistryKey",
      clientKey,
      "-PathRegistryKey",
      pathKey,
      ...extra,
    ];
    if (!extra.includes("-InstallDir")) args.push("-InstallDir", join(dir, "app"));
    const subprocess = Bun.spawn(args, { stdout: "pipe", stderr: "pipe", env: { ...process.env, ...opts.env } });
    const [out, err, code] = await Promise.all([
      new Response(subprocess.stdout).text(),
      new Response(subprocess.stderr).text(),
      subprocess.exited,
    ]);
    return { out, err, code };
  };

  const snapshot = async () =>
    JSON.stringify([
      await clientValue(),
      await pathValue(),
      await readFile(join(dir, "app", "bin", "claude-rc.exe"), "utf8"),
    ]);

  beforeEach(async () => {
    const count = keyName();
    clientKey = `HKCU:\\Software\\${count}`;
    pathKey = `HKCU:\\Software\\${count}-path`;
    client = join(dir, "claude-rc-windows-x64.exe");
    await writeFile(client, "MZ client");
    await ps(
      `New-Item -Path '${pathKey}' -Force | Out-Null; Set-ItemProperty -LiteralPath '${pathKey}' -Name Path -Value 'C:\\Windows' -Type ExpandString`,
    );
  });
  afterEach(async () => {
    await ps(`Remove-Item -LiteralPath '${clientKey}','${pathKey}' -Recurse -Force -ErrorAction SilentlyContinue`);
  });

  test("puts service and bin under the install folder, records the client, and a second run changes nothing", async () => {
    const outcome = await run([]);
    expect(outcome.code).toBe(0);
    expect(await readFile(join(dir, "app", "service", "claude-rc-launcher.exe"), "utf8")).toBe("MZ fake node binary");
    expect(await readFile(join(dir, "app", "service", "claude-rc-launcher-svc.xml"), "utf8")).toContain(
      "<id>claude-rc-launcher</id>",
    );
    expect(await readFile(join(dir, "app", "bin", "claude-rc.exe"), "utf8")).toBe("MZ client");
    expect(await clientValue()).toBe(join(dir, "app", "bin", "claude-rc.exe"));
    const first = await snapshot();
    expect((await run([])).code).toBe(0);
    expect(await snapshot()).toBe(first);
  });

  test("the old client is deleted and the PATH entry moves from the install folder to bin", async () => {
    await mkdir(join(dir, "app"), { recursive: true });
    await writeFile(join(dir, "app", "claude-rc.exe"), "MZ old client");
    await ps(
      `Set-ItemProperty -LiteralPath '${pathKey}' -Name Path -Value 'C:\\Windows;${join(dir, "app")}' -Type ExpandString`,
    );
    const outcome = await run(["-ClientOnly"]);
    expect(outcome.code).toBe(0);
    expect(existsSync(join(dir, "app", "claude-rc.exe"))).toBe(false);
    expect(await pathValue()).toBe(`C:\\Windows;${join(dir, "app", "bin")}`);
  });

  test("-NoClient writes no value", async () => {
    expect((await run(["-NoClient"])).code).toBe(0);
    expect(await clientValue()).toBe("");
  });

  test("-ClientOnly writes bin, the PATH entry and the value, and no service folder", async () => {
    const outcome = await run(["-ClientOnly"]);
    expect(outcome.code).toBe(0);
    expect(existsSync(join(dir, "app", "bin", "claude-rc.exe"))).toBe(true);
    expect(existsSync(join(dir, "app", "service"))).toBe(false);
    expect(await clientValue()).toBe(join(dir, "app", "bin", "claude-rc.exe"));
    expect(await pathValue()).toContain(join(dir, "app", "bin"));
  });

  test("a custom -InstallDir stays on the PATH when there is no old client", async () => {
    await ps(
      `Set-ItemProperty -LiteralPath '${pathKey}' -Name Path -Value 'C:\\Windows;${join(dir, "app")}' -Type ExpandString`,
    );
    expect((await run(["-ClientOnly"])).code).toBe(0);
    expect(await pathValue()).toBe(`C:\\Windows;${join(dir, "app")};${join(dir, "app", "bin")}`);
  });

  test("bin never gets the Modify grant of the service account, even inside the old service folder", async () => {
    const old = join(dir, "claude-rc-launcher");
    const outcome = await run(["-InstallDir", old]);
    expect(outcome.code).toBe(0);
    // The service account here is the account that runs the test, and it can be an administrator or the owner (a CI
    // runner is both), so it can show full control on bin too. What must hold: bin has no Modify entry, and the service
    // folder has an entry for the account.
    const who = (await ps("[Security.Principal.WindowsIdentity]::GetCurrent().Name")).out;
    const entry = new RegExp(`${who.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:`, "i");
    const bin = (await ps(`icacls '${join(old, "bin")}'`)).out;
    expect(bin).not.toMatch(/\(M\)/);
    expect(bin).toContain("(F)");
    expect((await ps(`icacls '${join(old, "service")}'`)).out).toMatch(entry);
  });

  test("a client path with a space is stored whole", async () => {
    const spaced = join(dir, "my apps", "claude rc");
    const outcome = await run(["-ClientOnly", "-InstallDir", spaced]);
    expect(outcome.code).toBe(0);
    expect(await clientValue()).toBe(join(spaced, "bin", "claude-rc.exe"));
  });
});

describe("install.ps1 -Sudo (text checks)", () => {
  let script: string;
  beforeEach(async () => {
    script = await readFile(SCRIPT, "utf8");
  });

  test("the helper goes to the admin-only bin folder, never to the service folder that the account can change", () => {
    expect(script).toContain("$ElevateDest = Join-Path $ClientDir 'claude-rc-elevate.exe'");
    expect(script).not.toMatch(/Join-Path \$ServiceDir 'claude-rc-elevate\.exe'/);
  });

  test("the service program path is quoted, so a path with a space cannot start another program", () => {
    expect(script).toContain(`$elevateCommand = '"' + $ElevateDest + '" serve'`);
  });

  test("-SudoApprover takes a list, and the bootstrap stops on a sudo option that an older release lacks", () => {
    expect(script).toMatch(/\[string\[\]\]\$SudoApprover/);
    expect(script).toContain("has no -$k option. A sudo install needs a newer release");
  });

  test("the access lists are set through .NET, because Windows PowerShell started from PowerShell 7 cannot load Set-Acl", () => {
    expect(script).not.toMatch(/^\s*(Set|Get)-Acl\b/m);
    expect(script).toContain("$item.SetAccessControl($acl)");
  });

  test("PowerShell 7 sets the access lists through FileSystemAclExtensions, because its DirectoryInfo has no SetAccessControl", () => {
    expect(script).toContain("[IO.FileSystemAclExtensions]::SetAccessControl($item, $acl)");
  });

  test("the path rule is the helper's own: install.ps1 asks it with filter-path", () => {
    expect(script).toContain("'filter-path'");
    // A last folder that ends in '\' would escape the quote that Windows PowerShell 5.1 adds.
    expect(script).toContain("(($folders -join ';') + ';')");
  });

  test("the elevate config is made before the elevate service stops, and a failed step starts the service again", () => {
    const body = script.slice(script.indexOf("function Install-Elevate"), script.indexOf("function Remove-Elevate"));
    expect(body.indexOf("Get-ElevateConfigText")).toBeLessThan(body.indexOf("Stop-Elevate"));
    expect(body).toMatch(/finally \{[\s\S]*Start-Elevate/);
    expect(script).toContain("& $Helper 'filter-path'");
  });

  test("a failed elevate install is a warning, so the node service still starts again", () => {
    expect(script).toMatch(
      /try \{ Install-Elevate \$elevateSource \$sudoKey \$sudoState \}\s*catch \{ Write-Warning "sudo approval was not set up/,
    );
  });

  // PowerShell exists only on Windows runners. These checks read the text, as the other checks of this block do.
  // The device functions were also run once by hand with pwsh on Linux (see the report of task 10).
  test("the device flags are lists, and the devices are read and confirmed before anything changes", () => {
    expect(script).toMatch(/\[string\[\]\]\$SudoDeviceKey/);
    expect(script).toMatch(/\[string\[\]\]\$SudoDeviceFingerprint/);
    expect(script).toMatch(/\[string\[\]\]\$SudoDeviceName/);
    const flow = script.slice(script.indexOf("$elevateSource = Get-ElevateSource"));
    expect(flow.indexOf("$sudoDevices = Get-SudoDevices")).toBeGreaterThan(0);
    expect(flow.indexOf("$sudoDevices = Get-SudoDevices")).toBeLessThan(flow.indexOf("Install-ClientAndPath"));
  });

  test("a device key file never holds a private key, a wrong fingerprint stops, and the id comes from the fingerprint", () => {
    expect(script).toContain("$jwk.PSObject.Properties['d']");
    expect(script).toContain("holds a private key. Pass the public key only");
    expect(script).toContain("does not match $given. Nothing was changed.");
    expect(script).toContain("'d-' + $fingerprint.Substring(0, 16)");
  });

  test("a node with devices only has no issuer, keys or approvers in elevate.json", () => {
    const body = script.slice(
      script.indexOf("function Get-ElevateConfigText"),
      script.indexOf("# Owner Administrators"),
    );
    expect(body).toMatch(
      /if \(\$null -ne \$Key\) \{[\s\S]*" {2}`"issuer`"[\s\S]*" {2}`"approvers`"[\s\S]*\}\s*\$entries/,
    );
    expect(body).toContain('`"addedAt`": $($_.AddedAt), `"changedAt`": $($_.ChangedAt)');
  });

  test("the authentik values come together: any of them demands all of them", () => {
    expect(script).toContain("function Test-AuthentikGiven");
    expect(script).toMatch(/\(Test-AuthentikGiven\) -or @\(Get-DeviceValues \$SudoDeviceKey\)\.Count -eq 0/);
  });

  test("-Uninstall removes the elevate parts and keeps the used tickets", () => {
    const un = script.slice(script.indexOf("if ($Uninstall) {"), script.indexOf("# ---- checks"));
    expect(un).toContain("Remove-Elevate");
    expect(script).toContain("Kept ${ElevateUsedDir}: it holds the used tickets");
  });
});

describe.skipIf(!windows)("install.ps1 -Sudo (Windows)", () => {
  const unique = () => `claude-rc-elevate-test-${Math.random().toString(36).slice(2)}`;
  const ISSUER = "https://auth.example.test/application/o/claude-rc-sudo/";
  let name: string;
  let helper: string;
  let keyFile: string;
  let fingerprint: string;

  const ps = async (command: string) => {
    const subprocess = Bun.spawn(["powershell.exe", "-NoProfile", "-Command", command], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, code] = await Promise.all([new Response(subprocess.stdout).text(), subprocess.exited]);
    return { out: out.trim(), code };
  };

  const elevateDir = () => join(dir, "elevate");

  /** The sudo options of a test: a key file, test names for the service and the source, and a fixed PATH. */
  const sudoArgs = (extra: string[] = []) => [
    "-Sudo",
    "-SudoIssuer",
    ISSUER,
    "-SudoClientId",
    "claude-rc-sudo",
    "-SudoApprover",
    "owner",
    "-SudoNodeName",
    "testnode",
    "-SudoKeyFile",
    keyFile,
    "-ElevateBinary",
    helper,
    "-ElevateDir",
    elevateDir(),
    "-ElevatePath",
    "C:\\Windows\\System32;C:\\Windows",
    "-ElevateServiceName",
    name,
    "-ElevateEventSource",
    name,
    ...(extra.includes("-SudoKeyFingerprint") ? [] : ["-SudoKeyFingerprint", fingerprint]),
    ...extra,
  ];

  const icacls = async (path: string) => (await ps(`icacls '${path}'`)).out;

  beforeEach(async () => {
    name = unique();
    helper = join(dir, "fake-elevate.exe");
    await writeFile(helper, "MZ fake elevate helper");
    const jwk = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ format: "jwk" });
    const key = { ...jwk, kid: "sudo-test", use: "sig" };
    keyFile = join(dir, "key.json");
    await writeFile(keyFile, JSON.stringify({ keys: [key] }));
    fingerprint = jwkFingerprint(key as Parameters<typeof jwkFingerprint>[0]);
  });
  afterEach(async () => {
    await ps(
      `sc.exe delete '${name}' | Out-Null; Remove-Item -LiteralPath 'HKLM:\\SYSTEM\\CurrentControlSet\\Services\\EventLog\\Application\\${name}' -Recurse -Force -ErrorAction SilentlyContinue`,
    );
  });

  test("writes elevate.json with the account and its SID, and the folder gives the account read only", async () => {
    const result = await install(sudoArgs());
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(result.out).toContain(`sudo key fingerprint: ${fingerprint}`);
    expect(result.out).not.toContain("sudo approval was not set up");
    expect(await readFile(join(dir, "app", "bin", "claude-rc-elevate.exe"), "utf8")).toBe("MZ fake elevate helper");

    const config = JSON.parse(await readFile(join(elevateDir(), "elevate.json"), "utf8")) as {
      node: string;
      issuer: string;
      clientId: string;
      keys: { kid: string }[];
      approvers: string[];
      path: string;
      accounts: { name: string; sid: string }[];
    };
    const sid = (await ps("[Security.Principal.WindowsIdentity]::GetCurrent().User.Value")).out;
    const account = (await ps("[Security.Principal.WindowsIdentity]::GetCurrent().Name")).out;
    expect(config).toMatchObject({
      node: "testnode",
      issuer: ISSUER,
      clientId: "claude-rc-sudo",
      approvers: ["owner"],
    });
    expect(config.keys.map((key) => key.kid)).toEqual(["sudo-test"]);
    expect(config.path).toBe("C:\\Windows\\System32;C:\\Windows");
    expect(config.accounts).toEqual([{ name: account, sid }]);

    // The account reads the folder and the file, and nothing it can read lets it write. used\ names no account at all.
    expect(await icacls(elevateDir())).toMatch(new RegExp(`${account.replace(/\\/g, "\\\\")}:\\(RX\\)`, "i"));
    expect(await icacls(join(elevateDir(), "elevate.json"))).toMatch(
      new RegExp(`${account.replace(/\\/g, "\\\\")}:\\(RX\\)`, "i"),
    );
    // SIDs, not names: the names of icacls hold spaces and depend on the display language.
    const usedSids = (
      await ps(
        `(New-Object IO.DirectoryInfo '${join(elevateDir(), "used")}').GetAccessControl().Access | ForEach-Object { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value }`,
      )
    ).out.split(/\r?\n/);
    expect(usedSids.length).toBeGreaterThan(0);
    expect(usedSids).not.toContain(sid);
    for (const entry of usedSids) expect(["S-1-5-18", "S-1-5-32-544"]).toContain(entry);
  });

  test("an elevated PowerShell 7 also sets up sudo approval", async () => {
    const result = await install(sudoArgs(), { shell: "pwsh.exe" });
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(result.out).not.toContain("sudo approval was not set up");
    const sid = (await ps("[Security.Principal.WindowsIdentity]::GetCurrent().User.Value")).out;
    const config = JSON.parse(await readFile(join(elevateDir(), "elevate.json"), "utf8")) as {
      accounts: { sid: string }[];
    };
    expect(config.accounts.map((entry) => entry.sid)).toEqual([sid]);
  });

  test("a second run changes nothing", async () => {
    expect((await install(sudoArgs())).code).toBe(0);
    const file = join(elevateDir(), "elevate.json");
    const before = [
      await readFile(file, "utf8"),
      (await stat(file)).mtimeMs,
      await icacls(elevateDir()),
      await icacls(file),
    ];
    expect((await install(sudoArgs())).code).toBe(0);
    expect([
      await readFile(file, "utf8"),
      (await stat(file)).mtimeMs,
      await icacls(elevateDir()),
      await icacls(file),
    ]).toEqual(before);
  });

  test("a key that does not match the fingerprint stops the install before any elevate file", async () => {
    const result = await install(sudoArgs(["-SudoKeyFingerprint", "0".repeat(64)]));
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("does not match");
    expect(existsSync(join(elevateDir(), "elevate.json"))).toBe(false);
    expect(existsSync(join(dir, "app", "bin", "claude-rc-elevate.exe"))).toBe(false);
  });

  test("registers the service and the event source, and -Uninstall removes them and keeps the used tickets", async () => {
    expect((await install(sudoArgs())).code).toBe(0);
    expect((await ps(`(Get-Service -Name '${name}').Name`)).out).toBe(name);
    const source = `HKLM:\\SYSTEM\\CurrentControlSet\\Services\\EventLog\\Application\\${name}`;
    expect((await ps(`Test-Path -LiteralPath '${source}'`)).out).toBe("True");

    const removed = await install([
      "-Uninstall",
      "-ElevateDir",
      elevateDir(),
      "-ElevateServiceName",
      name,
      "-ElevateEventSource",
      name,
    ]);
    expect(removed.code).toBe(0);
    expect((await ps(`[bool](Get-Service -Name '${name}' -ErrorAction SilentlyContinue)`)).out).toBe("False");
    expect((await ps(`Test-Path -LiteralPath '${source}'`)).out).toBe("False");
    expect(existsSync(join(elevateDir(), "elevate.json"))).toBe(false);
    expect(existsSync(join(dir, "app", "bin", "claude-rc-elevate.exe"))).toBe(false);
    expect(existsSync(join(elevateDir(), "used"))).toBe(true);
  });
});
