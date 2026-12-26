<#
.SYNOPSIS
  Installs claude-rc-launcher as a Windows node service (WinSW) and starts it once the config is ready.

.DESCRIPTION
  Run in an elevated PowerShell (Windows PowerShell 5.1 or PowerShell 7). One line, from the latest release:

    irm https://github.com/kbirger/claude-rc-launcher/releases/latest/download/install.ps1 | iex

  `| iex` cannot take parameters. Use environment variables instead (CLAUDE_RC_RELEASE=v1.2.3, CLAUDE_RC_CLIENT_ONLY=1,
  CLAUDE_RC_NO_CLIENT=1, CLAUDE_RC_NO_SSH_CLIENT=1, CLAUDE_RC_OPEN_FIREWALL=1), or run it as a script block:

    & ([scriptblock]::Create((irm <url>))) -ClientOnly

  A lone install.ps1 (this file, without the files of the release zip next to it) downloads the release zip, checks it
  against SHA256SUMS and runs the install.ps1 inside. From a clone or an unpacked zip it uses the files next to it:

    .\install.ps1 [-Binary <exe>] [-Release v1.2.3] [-Account DOMAIN\user] [-InstallDir <folder>] [-OpenFirewall] [-NoClient] [-NoSshClient]
    .\install.ps1 -ClientOnly [-Release v1.2.3]      only the claude-rc client and the PATH (no node, no service)
    .\install.ps1 -Uninstall

  What it does, in order:
    * Gets claude-rc-launcher-win-x64.exe: -Binary, else .\..\..\dist\, else the GitHub release (the latest, or
      -Release). A download is checked against the SHA256SUMS of the same release.
    * Gets the command-line client the same way (-ClientBinary, else .\..\..\dist\claude-rc.exe, else the release asset
      claude-rc-windows-x64.exe), installs it as <InstallDir>\bin\claude-rc.exe, adds <InstallDir>\bin to the machine
      PATH and records the path in the registry value HKLM\SOFTWARE\claude-rc, Client (the node reads it to find the
      client). Open a new terminal afterwards. -NoClient skips all three. Only administrators can write under
      HKLM\SOFTWARE, so a user cannot make the node run another program. <InstallDir>\bin is locked to SYSTEM and Administrators
      (Users read only): the service account cannot replace a program on the PATH.
    * Checks for the Windows OpenSSH client (version 9.0 or later) in System32\OpenSSH and Program Files\OpenSSH. With no
      client it installs the Windows feature OpenSSH Client. If that fails, it says so and goes on: SSH access for sessions
      stays off. -NoSshClient skips this step. The PATH is never used, because the ssh of Git for Windows cannot use a pipe.
    * Gets WinSW (the Windows service wrapper) v2.12.0 and checks it against a pinned SHA-256.
    * Copies both into <InstallDir>\service, with the launcher script, and writes the WinSW definition next to them.
      The service account gets Modify rights on that folder only: the agent updates its own binary there. The binary is
      written as a new file and moved over the old one, after the service is stopped.
      -InstallDir is the one parent folder (default C:\Program Files\claude-rc). An older install keeps its service in
      C:\Program Files\claude-rc-launcher: when -InstallDir is not given, that folder holds the service and <InstallDir>\service
      does not exist yet, the service stays there. The client still goes to <InstallDir>\bin. The old client
      <InstallDir>\claude-rc.exe is deleted and its PATH entry is replaced by <InstallDir>\bin.
    * Creates <DataDir>\config.toml from node.config.example.toml. An existing config.toml is NEVER changed.
    * Limits <DataDir> (it holds the certificate key) to SYSTEM, Administrators and the service account.
    * Registers the service. WinSW asks for the account and its password: enter -Account and its password.
      The service must run as the account that is signed in to `claude`, because the sign-in and the
      workspace-trust data live in that user's profile. SYSTEM and the built-in service accounts do not work.
    * Starts the service only when config.toml has no placeholders left and has at least one
      [[node_auth.hub_key]] or [[node_auth.secret]]. Otherwise it says what to fill in. Run it again afterwards.

  -Sudo also installs the elevate service, so that sessions can run one command as SYSTEM after the owner approves it
  (claude-rc sudo). It needs -SudoIssuer, -SudoClientId, -SudoApprover (one or more, separated by commas) and the key:
  the key of the issuer, or -SudoKeyFile. The key counts only when its fingerprint matches -SudoKeyFingerprint, or
  when you answer y. -SudoNodeName is the node name in the requests (default: the computer name).
  -SudoDeviceKey <file>[,<file>...] pins the public key (a JWK file) of a phone or another device as a signer, next to
  authentik or instead of it: without -SudoIssuer, -SudoClientId, -SudoApprover and a key, the node has devices only.
  The nth -SudoDeviceFingerprint (64 hex digits) and the nth -SudoDeviceName belong to the nth key. Without
  fingerprints, the install asks for each device. A private key is refused.

    .\install.ps1 -Sudo -SudoIssuer https://auth.example.com/application/o/claude-rc-sudo/ -SudoClientId <id> `
      -SudoApprover owner -SudoKeyFingerprint <the fingerprint that the authentik setup printed>

  What -Sudo does, after the steps above:
    * Gets claude-rc-elevate.exe: -ElevateBinary, else .\..\..\dist\, else the release, and puts it in <InstallDir>\bin.
      Only SYSTEM and Administrators can write there. The service folder is not used: the service account can change it.
    * Writes C:\ProgramData\claude-rc-elevate\elevate.json: the node name, the issuer, the client id, the key, the
      approvers, the session account with its SID, and the folders of the machine PATH that pass the path rule of the
      helper (claude-rc-elevate filter-path). The folder and the file belong to Administrators. The session account may
      read them, and nothing else. The used\ folder, where the service records used tickets, names no session account.
    * Registers the event source claude-rc-elevate and the service claude-rc-elevate (LocalSystem, automatic start),
      and starts it. A second run changes nothing that is already right.
  -Uninstall also removes the elevate service, the event source, the helper and elevate.json. It keeps used\, so a new
  install cannot run a ticket that was already used.

  -OpenFirewall adds an inbound rule for the port in config.toml (Private and Domain networks only).
  -NoService only puts the files in place (for tests); it never changes the machine PATH or the registry value Client,
  unless a test key is given with -PathRegistryKey or -ClientRegistryKey. -ClientRegistryKey names another registry key for the client value (tests only).
  -Uninstall removes the service, the firewall rule and the PATH entry <InstallDir>\bin (and the old <InstallDir> entry, for the default folder),
  and keeps the files, the registry value, the config and the certificate.
#>
[CmdletBinding()]
param(
  [string]$Binary,
  [string]$Release,
  [string]$WinSW,
  [string]$ClientBinary,
  # The one parent folder: bin (the client, on the PATH) and service (the node, WinSW, the launcher script).
  [string]$InstallDir = (Join-Path $env:ProgramFiles 'claude-rc'),
  [string]$DataDir = (Join-Path $env:ProgramData 'claude-rc-launcher'),
  [string]$Account = [Security.Principal.WindowsIdentity]::GetCurrent().Name,
  # The registry key that holds the machine PATH. Only tests give another one.
  [string]$PathRegistryKey = 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Environment',
  # The registry key whose value Client holds the path of the client. The node reads it. Only tests give another one.
  [string]$ClientRegistryKey = 'HKLM:\SOFTWARE\claude-rc',
  # A folder with ssh.exe and ssh-add.exe. It replaces the two Windows OpenSSH folders and turns off the install of the
  # Windows feature. Only tests give one.
  [string]$SshClientDir,
  [switch]$OpenFirewall,
  [switch]$NoClient,
  [switch]$NoSshClient,
  [switch]$ClientOnly,
  [switch]$NoService,
  [switch]$Uninstall,
  # Sudo approval: the elevate service. See the description above.
  [switch]$Sudo,
  [string]$SudoIssuer,
  [string]$SudoClientId,
  [string[]]$SudoApprover,
  [string]$SudoKeyFingerprint,
  [string]$SudoKeyFile,
  # Device signers: the nth fingerprint and name belong to the nth key file.
  [string[]]$SudoDeviceKey,
  [string[]]$SudoDeviceFingerprint,
  [string[]]$SudoDeviceName,
  [string]$SudoNodeName = $env:COMPUTERNAME,
  [string]$ElevateBinary,
  # Only tests give these. The elevate service reads the fixed folder C:\ProgramData\claude-rc-elevate, and it checks
  # every folder of the PATH again when it starts. With -NoService, a test that names -ElevateServiceName gets the
  # service and the event source registered under its names, but never started.
  [string]$ElevateDir = (Join-Path $env:ProgramData 'claude-rc-elevate'),
  [string]$ElevatePath,
  [string]$ElevateServiceName = 'claude-rc-elevate',
  [string]$ElevateEventSource = 'claude-rc-elevate'
)

Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'  # Invoke-WebRequest is much faster without the progress bar
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

# `irm <url> | iex` cannot pass parameters, so the main options can also be given as environment variables:
# CLAUDE_RC_RELEASE=v1.2.3, CLAUDE_RC_CLIENT_ONLY=1, CLAUDE_RC_NO_CLIENT=1, CLAUDE_RC_NO_SSH_CLIENT=1, CLAUDE_RC_OPEN_FIREWALL=1.
# A parameter that is given on the command line always wins.
function Get-EnvFlag([string]$Var) {
  $v = [Environment]::GetEnvironmentVariable($Var)
  return [bool]($v -and ($v -notin @('0', 'false', 'no')))
}
$envRelease = [Environment]::GetEnvironmentVariable('CLAUDE_RC_RELEASE')
if (-not $PSBoundParameters.ContainsKey('Release') -and $envRelease) { $Release = $envRelease; $PSBoundParameters['Release'] = $envRelease }
if (-not $PSBoundParameters.ContainsKey('ClientOnly') -and (Get-EnvFlag 'CLAUDE_RC_CLIENT_ONLY')) { $ClientOnly = [switch]$true; $PSBoundParameters['ClientOnly'] = $ClientOnly }
if (-not $PSBoundParameters.ContainsKey('NoClient') -and (Get-EnvFlag 'CLAUDE_RC_NO_CLIENT')) { $NoClient = [switch]$true; $PSBoundParameters['NoClient'] = $NoClient }
if (-not $PSBoundParameters.ContainsKey('NoSshClient') -and (Get-EnvFlag 'CLAUDE_RC_NO_SSH_CLIENT')) { $NoSshClient = [switch]$true; $PSBoundParameters['NoSshClient'] = $NoSshClient }
if (-not $PSBoundParameters.ContainsKey('OpenFirewall') -and (Get-EnvFlag 'CLAUDE_RC_OPEN_FIREWALL')) { $OpenFirewall = [switch]$true; $PSBoundParameters['OpenFirewall'] = $OpenFirewall }

$Name = 'claude-rc-launcher'
$Repo = 'kbirger/claude-rc-launcher'
$AssetName = 'claude-rc-launcher-win-x64.exe'
$ClientAsset = 'claude-rc-windows-x64.exe'
$DefaultPathKey = 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Environment'
$DefaultClientKey = 'HKLM:\SOFTWARE\claude-rc'
# WinSW v2.12.0 WinSW-x64.exe, from https://github.com/winsw/winsw/releases/tag/v2.12.0 (hash seen on 2026-11-08).
$WinSWUrl = 'https://github.com/winsw/winsw/releases/download/v2.12.0/WinSW-x64.exe'
$WinSWSha256 = '05B82D46AD331CC16BDC00DE5C6332C1EF818DF8CEEFCD49C726553209B3A0DA'
$FirewallRule = 'claude-rc-launcher node'

# The folder of this file, or '' when the script did not start from a file (irm <url> | iex).
$Here = [string](Get-Variable -Name PSScriptRoot -ValueOnly -ErrorAction SilentlyContinue)
$InstallerAsset = 'claude-rc-launcher-win-installer.zip'
$ClientDir = Join-Path $InstallDir 'bin'
$ServiceDir = Join-Path $InstallDir 'service'
# An older install keeps its service in Program Files\claude-rc-launcher. Moving a running service needs an uninstall,
# so a reinstall without -InstallDir keeps it there.
# This applies only while the service is registered there: after -Uninstall a new install uses the new layout.
$OldServiceExe = Join-Path $env:ProgramFiles "claude-rc-launcher\$Name-svc.exe"

# The folder of the program that the registered service runs, or '' when there is no service. The PathName may be
# quoted ("C:\Program Files\x\svc.exe" arg) or not.
function Get-RegisteredServiceDir {
  $cim = Get-CimInstance Win32_Service -Filter "Name='$Name'" -ErrorAction SilentlyContinue
  if (-not $cim -or -not $cim.PathName) { return '' }
  $pn = [string]$cim.PathName
  $exe = if ($pn.StartsWith('"')) { ($pn -split '"')[1] } elseif ($pn -match '^(.*?\.exe)(\s|$)') { $Matches[1] } else { $pn }
  return (Split-Path -Parent $exe)
}
$RegisteredDir = Get-RegisteredServiceDir
if (-not $PSBoundParameters.ContainsKey('InstallDir') -and $RegisteredDir -and
    $RegisteredDir.TrimEnd('\') -ieq (Split-Path -Parent $OldServiceExe).TrimEnd('\') -and
    (Test-Path -LiteralPath $OldServiceExe) -and -not (Test-Path -LiteralPath $ServiceDir)) {
  $ServiceDir = Split-Path -Parent $OldServiceExe
}
# The default parent folder. Only this folder (or one that holds the old client) is taken off the machine PATH.
$DefaultInstallDir = (Join-Path $env:ProgramFiles 'claude-rc').TrimEnd('\')
$SvcExe = Join-Path $ServiceDir "$Name-svc.exe"
$SvcXml = Join-Path $ServiceDir "$Name-svc.xml"
$Dest = Join-Path $ServiceDir "$Name.exe"
$ConfigFile = Join-Path $DataDir 'config.toml'

function Test-Admin {
  $p = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# Uses .NET directly, not Get-FileHash: no module has to load for a security check, and the file is streamed.
function Get-Sha256([string]$Path) {
  $sha = [Security.Cryptography.SHA256]::Create()
  $stream = [IO.File]::OpenRead($Path)
  try { return ([BitConverter]::ToString($sha.ComputeHash($stream)) -replace '-', '') }
  finally { $stream.Dispose(); $sha.Dispose() }
}

function Assert-Executable([string]$Path, [string]$What) {
  $bytes = [IO.File]::ReadAllBytes($Path)
  if ($bytes.Length -lt 2 -or $bytes[0] -ne 0x4D -or $bytes[1] -ne 0x5A) { throw "$What is not a Windows executable: $Path" }
}

function Get-Download([string]$Url, [string]$OutFile) {
  try { Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $OutFile } catch { throw "cannot download ${Url}: $($_.Exception.Message)" }
}

$ReleaseTagPattern = '^v?\d+\.\d+\.\d+(-[A-Za-z0-9.]+)?$'

function Get-ReleaseAsset([string]$Tag, [string]$TempDir, [string]$Asset) {
  # CLAUDE_RC_RELEASE_BASE points at a mirror (or a test server) that serves the release files. It is not needed normally.
  $base = if ($env:CLAUDE_RC_RELEASE_BASE) { $env:CLAUDE_RC_RELEASE_BASE.TrimEnd('/') }
          elseif ($Tag) { "https://github.com/$Repo/releases/download/$Tag" }
          else { "https://github.com/$Repo/releases/latest/download" }
  $bin = Join-Path $TempDir $Asset
  $sums = Join-Path $TempDir 'SHA256SUMS'
  Write-Host "==> Downloading $Asset ($(if ($Tag) { $Tag } else { 'latest' }))"
  Get-Download "$base/$Asset" $bin
  Get-Download "$base/SHA256SUMS" $sums
  $line = Get-Content -LiteralPath $sums | Where-Object { ($_.Trim() -split '\s+')[-1] -eq $Asset } | Select-Object -First 1
  if (-not $line -or ($line.Trim() -split '\s+')[0].ToUpperInvariant() -ne (Get-Sha256 $bin)) {
    throw "the checksum of $Asset does not match SHA256SUMS. Nothing was installed"
  }
  $bin
}

# ---- the machine PATH ---------------------------------------------------------------------------------------
# The PATH is read without expanding %VARIABLES%, and written back as an expandable string, so that entries such as
# %SystemRoot%\system32 stay as they are. An entry that is already there (any case, with or without a final \) is not
# added twice.
function Get-PathEntries([string]$KeyPath) {
  $key = Get-Item -LiteralPath $KeyPath
  $raw = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
  @($raw -split ';' | Where-Object { $_ -ne '' })
}

function Set-PathEntries([string]$KeyPath, [string[]]$Entries) {
  Set-ItemProperty -LiteralPath $KeyPath -Name Path -Value ($Entries -join ';') -Type ExpandString
}

# Returns $true when the PATH changed.
function Add-MachinePath([string]$Dir, [string]$KeyPath) {
  $want = $Dir.TrimEnd('\')
  $entries = @(Get-PathEntries $KeyPath)
  if (@($entries | Where-Object { $_.TrimEnd('\') -ieq $want }).Count -gt 0) { return $false }
  Set-PathEntries $KeyPath @($entries + $Dir)
  return $true
}

function Remove-MachinePath([string]$Dir, [string]$KeyPath) {
  $want = $Dir.TrimEnd('\')
  $entries = @(Get-PathEntries $KeyPath)
  $keep = @($entries | Where-Object { $_.TrimEnd('\') -ine $want })
  if ($keep.Count -eq $entries.Count) { return $false }
  Set-PathEntries $KeyPath $keep
  return $true
}

# ---- the claude-rc client -----------------------------------------------------------------------------------
# -ClientBinary, else dist\claude-rc.exe of a clone, else the release asset (checked against SHA256SUMS).
function Get-ClientSource([string]$TempDir) {
  $path = $ClientBinary
  if (-not $path) {
    $localClient = if ($Here) { Join-Path $Here '..\..\dist\claude-rc.exe' } else { '' }
    $path = if ($localClient -and (Test-Path -LiteralPath $localClient)) { (Resolve-Path -LiteralPath $localClient).Path } else { Get-ReleaseAsset $Release $TempDir $ClientAsset }
  }
  if (-not (Test-Path -LiteralPath $path)) { throw "client binary not found: $path" }
  Assert-Executable $path 'the claude-rc client'
  $path
}

# Records the client path in the registry value Client (REG_SZ) that the node reads. Only administrators can write under
# HKLM\SOFTWARE by default, so no user can make the node run another program. A failure here is a warning: the client is
# installed and the node still finds it by scanning.
function Register-Client([string]$ClientPath) {
  try {
    # A 32-bit PowerShell on 64-bit Windows would write to the 32-bit view, which the node does not read.
    if ($ClientRegistryKey -eq $DefaultClientKey -and [Environment]::Is64BitOperatingSystem -and -not [Environment]::Is64BitProcess) {
      Write-Warning 'the client registry value was not written: this is a 32-bit PowerShell. Run the 64-bit one (the node scans for the client anyway)'
      return
    }
    if (-not (Test-Path -LiteralPath $ClientRegistryKey)) { New-Item -Path $ClientRegistryKey -Force | Out-Null }
    Set-ItemProperty -LiteralPath $ClientRegistryKey -Name Client -Value $ClientPath -Type String
    Write-Host "Registered $ClientPath in $ClientRegistryKey (Client)"
  } catch {
    Write-Warning "cannot write the client registry value $ClientRegistryKey (the client is installed; the node still finds it by scanning): $($_.Exception.Message)"
  }
}

# bin is on the machine PATH and holds the elevate helper, so only SYSTEM and Administrators write there, whatever
# -InstallDir is (even the old service folder, where the service account has Modify rights that bin would inherit).
function Initialize-ClientDir {
  New-Item -ItemType Directory -Force -Path $ClientDir | Out-Null
  & icacls.exe $ClientDir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)RX' | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "icacls failed on $ClientDir" }
}

# The client lives in <InstallDir>\bin. Only administrators can write there, so a program on the PATH cannot be
# replaced by the service account (which can write only to <InstallDir>\service).
function Install-ClientAndPath([string]$Source) {
  $clientDest = Join-Path $ClientDir 'claude-rc.exe'
  # The old layout put the client straight in <InstallDir>. It is deleted, and that folder leaves the PATH. This happens on every run for the default folder, and for another
  # -InstallDir only while the old client is there.
  $oldClient = Join-Path $InstallDir 'claude-rc.exe'
  $hadOldClient = Test-Path -LiteralPath $oldClient
  $dropOldPath = $hadOldClient -or ($InstallDir.TrimEnd('\') -ieq $DefaultInstallDir)
  try {
    Initialize-ClientDir
    Copy-Item -LiteralPath $Source -Destination "$clientDest.new" -Force
    Move-Item -LiteralPath "$clientDest.new" -Destination $clientDest -Force
    Write-Host "Installed $clientDest"
    if ($NoService -and -not $ClientOnly -and $ClientRegistryKey -eq $DefaultClientKey) {
      Write-Host 'The client registry value was not written (-NoService).'
    } else {
      Register-Client $clientDest
    }
  } catch {
    Remove-Item -LiteralPath "$clientDest.new" -Force -ErrorAction SilentlyContinue
    Write-Warning "cannot install $clientDest (is claude-rc running? close it and run this script again): $($_.Exception.Message)"
  }
  if (Test-Path -LiteralPath $clientDest) {
    try {
      if (Test-Path -LiteralPath $oldClient) {
        Remove-Item -LiteralPath $oldClient -Force
        Write-Host "Removed the old client $oldClient"
      }
    } catch {
      Write-Warning "could not remove the old client ${oldClient}: $($_.Exception.Message)"
    }
  }

  $realKey = ($PathRegistryKey -eq $DefaultPathKey)
  if ($realKey -and $NoService -and -not $ClientOnly) {
    Write-Host 'The machine PATH was not changed (-NoService).'
  } elseif (-not (Test-Path -LiteralPath $clientDest)) {
    Write-Warning "the machine PATH was not changed, because $clientDest is not there"
  } elseif ($realKey -and -not (Test-Admin)) {
    Write-Warning 'the machine PATH was not changed: run this in an elevated PowerShell'
  } else {
    $changed = $false
    if ($dropOldPath -and (Remove-MachinePath $InstallDir $PathRegistryKey)) {
      $changed = $true
      Write-Host "Removed $InstallDir from the machine PATH (the client moved to $ClientDir)"
    }
    if (Add-MachinePath $ClientDir $PathRegistryKey) {
      $changed = $true
      Write-Host "Added $ClientDir to the machine PATH. Open a new terminal to use 'claude-rc'."
    } else {
      Write-Host "$ClientDir is already on the machine PATH"
    }
    if ($changed -and $realKey) { Send-EnvironmentChange }
  }
}

# Tells the running programs (Explorer, new terminals) that the environment changed. It never fails the install.
function Send-EnvironmentChange {
  try {
    if (-not ('ClaudeRc.Native' -as [type])) {
      Add-Type -Namespace ClaudeRc -Name Native -MemberDefinition '[DllImport("user32.dll", SetLastError=true, CharSet=CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);'
    }
    $result = [UIntPtr]::Zero
    [void][ClaudeRc.Native]::SendMessageTimeout([IntPtr]0xffff, 0x1A, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$result)
  } catch { }
}

# The problems that keep the service from starting. Empty when config.toml is ready.
function Get-ConfigProblems([string]$Path) {
  # Comments are cut off first, also those after a value. A # inside quotes is not a comment.
  $active = @(Get-Content -LiteralPath $Path | ForEach-Object { ($_ -replace '^((?:[^"''#]|"[^"]*"|''[^'']*'')*)#.*$', '$1').Trim() })
  $problems = @()
  $placeholders = @()
  for ($index = 0; $index -lt $active.Count; $index++) {
    if ($active[$index] -match 'replace-with|example\.com|__SERVICE_USER__') { $placeholders += "      line $($index + 1): $($active[$index])" }
  }
  if ($placeholders.Count -gt 0) { $problems += (@('replace the placeholder values:') + $placeholders) -join [Environment]::NewLine }
  if (-not ($active -match '^\s*\[\[node_auth\.(hub_key|secret)\]\]')) { $problems += 'enable at least one [[node_auth.hub_key]] or [[node_auth.secret]]' }
  $problems
}

function Get-NodeService { Get-Service -Name $Name -ErrorAction SilentlyContinue }

# ---- the Windows OpenSSH client ---------------------------------------------------------------------------
# Sessions use ssh.exe from the Windows OpenSSH client for SSH access. The ssh of Git for Windows comes first on many
# PATH lists and cannot use a named pipe, so only the two Windows OpenSSH folders count. The node runs a deeper test
# at start. This step never stops the install: with no client, SSH access stays off.
$SshMinMajor = 9
function Get-SshClientDirs {
  if ($SshClientDir) { return @($SshClientDir) }
  @((Join-Path $env:SystemRoot 'System32\OpenSSH'), (Join-Path $env:ProgramFiles 'OpenSSH'))
}
# Returns the first folder that has ssh.exe and ssh-add.exe and a version of $SshMinMajor or later. Else $null.
function Find-SshClient {
  foreach ($dir in Get-SshClientDirs) {
    $ssh = Join-Path $dir 'ssh.exe'
    if (-not ((Test-Path -LiteralPath $ssh) -and (Test-Path -LiteralPath (Join-Path $dir 'ssh-add.exe')))) { continue }
    # ssh -V prints to standard error. With the global setting Stop, that text would end the script.
    $ErrorActionPreference = 'Continue'
    $text = ''
    try { $text = (& $ssh -V 2>&1 | Out-String) } catch { $text = '' }
    if ($text -match 'OpenSSH[A-Za-z_]*?_(\d+)\.(\d+)') {
      if ([int]$Matches[1] -ge $SshMinMajor) { return [pscustomobject]@{ Dir = $dir; Version = "$($Matches[1]).$($Matches[2])" } }
      Write-Host "The OpenSSH client in $dir is version $($Matches[1]).$($Matches[2]). The node needs version $SshMinMajor.0 or later."
    }
  }
  $null
}
function Install-SshClient {
  if ($NoSshClient) {
    Write-Host 'Skipping the OpenSSH client check (-NoSshClient). SSH access for sessions stays off unless the client is there.'
    return
  }
  $found = Find-SshClient
  if (-not $found -and -not $SshClientDir) {
    Write-Host '==> Installing the Windows feature OpenSSH Client (this needs Windows Update)'
    # A job with a time limit: without Windows Update (WSUS, no network) the call can wait for a long time.
    # Some machines have no Add-WindowsCapability cmdlet (a stripped image, a missing DISM module). The program
    # dism.exe does the same work and ships with every Windows.
    $job = Start-Job -ScriptBlock {
      $capability = 'OpenSSH.Client~~~~0.0.1.0'
      # PowerShell 7 does not always load the DISM module. It loads through Windows PowerShell with this option.
      if ($PSVersionTable.PSEdition -eq 'Core' -and -not (Get-Command -Name Add-WindowsCapability -ErrorAction SilentlyContinue)) {
        try { Import-Module -Name DISM -UseWindowsPowerShell -ErrorAction Stop } catch { }
      }
      if (Get-Command -Name Add-WindowsCapability -ErrorAction SilentlyContinue) {
        Add-WindowsCapability -Online -Name $capability
      } else {
        $dism = Join-Path $env:SystemRoot 'System32\dism.exe'
        if (-not (Test-Path -LiteralPath $dism)) { throw 'this machine has neither Add-WindowsCapability nor dism.exe' }
        & $dism /Online /Add-Capability "/CapabilityName:$capability" /NoRestart | Out-Null
        # 3010 means that the change worked and a restart is needed.
        if ($LASTEXITCODE -notin @(0, 3010)) { throw "dism.exe ended with exit code $LASTEXITCODE" }
      }
    }
    try {
      if (Wait-Job -Job $job -Timeout 600) {
        $done = Receive-Job -Job $job -ErrorAction Stop
        if ($done -and $done.RestartNeeded) { Write-Host 'Windows asks for a restart to finish the OpenSSH Client.' }
      } else {
        Write-Host 'The install of the OpenSSH Client took more than 10 minutes and was stopped.'
      }
    } catch {
      Write-Host "The install of the OpenSSH Client failed: $($_.Exception.Message)"
    } finally {
      Stop-Job -Job $job -ErrorAction SilentlyContinue
      Remove-Job -Job $job -Force -ErrorAction SilentlyContinue
    }
    $found = Find-SshClient
  }
  if ($found) {
    Write-Host "The Windows OpenSSH client $($found.Version) is in $($found.Dir). SSH access for sessions can be turned on."
  } else {
    Write-Host 'No usable Windows OpenSSH client was found. SSH access for sessions stays off.'
    Write-Host 'Install the Windows feature OpenSSH Client, then restart the service.'
  }
}

# ---- sudo approval: the elevate service ------------------------------------------------------------------------
# The elevate service runs one approved command as SYSTEM. Its program lives in bin, which only SYSTEM and
# Administrators can write, never in the service folder, where the service account has Modify rights.
$ElevateAsset = 'claude-rc-elevate.exe'
$ElevateDest = Join-Path $ClientDir 'claude-rc-elevate.exe'
$ElevateConfig = Join-Path $ElevateDir 'elevate.json'
$ElevateUsedDir = Join-Path $ElevateDir 'used'
$EventSourceKey = "HKLM:\SYSTEM\CurrentControlSet\Services\EventLog\Application\$ElevateEventSource"
$AdminSid = 'S-1-5-32-544'
$SystemSid = 'S-1-5-18'
# With -NoService, the elevate service is registered (not started) only when the tests name their own service.
# Read here: inside a function, $PSBoundParameters holds the parameters of that function.
$ElevateNamedService = $PSBoundParameters.ContainsKey('ElevateServiceName')

# The approvers: -SudoApprover a,b gives a list, and powershell -File gives one text "a,b". Both work.
function Get-Approvers { @(@($SudoApprover) | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ }) }

# The same rules as `claude-rc-launcher elevate install` on Linux. Every value is checked before anything changes.
# The device flags as lists. @(): a single value is not a list in Windows PowerShell 5.1.
function Get-DeviceValues($Values) { @(@($Values) | Where-Object { $null -ne $_ -and "$_" -ne '' }) }

# True when any value of the authentik signer is given. The values come together: a part of them is an error.
function Test-AuthentikGiven {
  [bool]($SudoIssuer -or $SudoClientId -or $SudoKeyFingerprint -or $SudoKeyFile -or @(Get-Approvers).Count -gt 0)
}

# The device flags: the nth fingerprint and name belong to the nth key. A fingerprint list is empty (the install asks
# for each device) or has one fingerprint for each key. A name list is empty or has one name for each key.
function Test-DeviceOptions {
  $keys = @(Get-DeviceValues $SudoDeviceKey)
  $fingerprints = @(Get-DeviceValues $SudoDeviceFingerprint)
  $names = @(Get-DeviceValues $SudoDeviceName)
  if ($keys.Count -eq 0) {
    if ($fingerprints.Count -gt 0) { throw '-SudoDeviceFingerprint needs -SudoDeviceKey' }
    if ($names.Count -gt 0) { throw '-SudoDeviceName needs -SudoDeviceKey' }
    return
  }
  if ($fingerprints.Count -ne 0 -and $fingerprints.Count -ne $keys.Count) {
    throw "-SudoDeviceFingerprint was given $($fingerprints.Count) times and -SudoDeviceKey $($keys.Count): give one fingerprint for each key, or none"
  }
  if ($names.Count -ne 0 -and $names.Count -ne $keys.Count) {
    throw "-SudoDeviceName was given $($names.Count) times and -SudoDeviceKey $($keys.Count): give one name for each key, or none"
  }
  foreach ($fingerprint in $fingerprints) {
    if ($fingerprint.Trim() -notmatch '^[0-9A-Fa-f]{64}$') { throw "-SudoDeviceFingerprint '$fingerprint' must be 64 hex digits" }
  }
  foreach ($name in $names) {
    if ($name.Length -gt 64 -or $name -match '[\x00-\x1f\x7f]') { throw "the device name '$name' is not valid: use 1 to 64 characters without control characters" }
  }
  foreach ($file in $keys) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "the device key file $file does not exist" }
  }
}

function Test-SudoOptions {
  if (-not $SudoNodeName -or $SudoNodeName.Length -gt 64 -or $SudoNodeName -notmatch '^[A-Za-z0-9_.-]+$') {
    throw "-SudoNodeName '$SudoNodeName' is not valid: use letters, digits and . _ - only, up to 64 characters"
  }
  Test-DeviceOptions
  # Without a device, authentik is the signer. With one, the authentik values are all given or none of them is.
  if ((Test-AuthentikGiven) -or @(Get-DeviceValues $SudoDeviceKey).Count -eq 0) { Test-AuthentikOptions }
}

# The same rules as `claude-rc-launcher elevate install` for the authentik values.
function Test-AuthentikOptions {
  if (-not $SudoIssuer -or $SudoIssuer -notmatch '^https://[^\s"'',\\/@?#]+(/[^\s"'',\\?#]*)?$') {
    throw "-SudoIssuer must be an https address without quotes, commas or spaces: '$SudoIssuer'. Without authentik, give -SudoDeviceKey"
  }
  if (-not $SudoClientId -or $SudoClientId.Length -gt 128 -or $SudoClientId -notmatch '^[A-Za-z0-9_.-]+$') {
    throw "-SudoClientId '$SudoClientId' is not valid: use letters, digits and . _ - only, up to 128 characters"
  }
  # @(): a function returns one item as a single value, and Windows PowerShell 5.1 under StrictMode has no .Count on it.
  $approvers = @(Get-Approvers)
  if ($approvers.Count -eq 0) { throw 'at least one approver is needed: -SudoApprover <authentik user>[,<user>...]' }
  foreach ($approver in $approvers) {
    if ($approver.Length -gt 150 -or $approver -notmatch '^[A-Za-z0-9_.@+-]+$') {
      throw "the approver '$approver' is not valid: use letters, digits and . _ @ + - only, up to 150 characters"
    }
  }
  if ($SudoKeyFingerprint -and $SudoKeyFingerprint.Trim() -notmatch '^[0-9A-Fa-f]{64}$') {
    throw '-SudoKeyFingerprint must be the 64 hex digits that the authentik setup printed'
  }
  if ($SudoKeyFile -and -not (Test-Path -LiteralPath $SudoKeyFile -PathType Leaf)) { throw "the key file $SudoKeyFile does not exist" }
}

# A member of a JSON object, or $null. Under Set-StrictMode a missing member would stop the script.
function Get-JsonValue($Object, [string]$Member) {
  if ($null -eq $Object -or $Object -isnot [pscustomobject]) { return $null }
  $property = $Object.PSObject.Properties[$Member]
  if ($property) { return $property.Value }
  return $null
}

# A GET over https that refuses a redirect, so the request cannot leave the address that was checked.
function Get-HttpsJson([string]$Url) {
  try { $response = Invoke-WebRequest -UseBasicParsing -Uri $Url -MaximumRedirection 0 -ErrorAction Stop }
  catch { throw "cannot read ${Url}: $($_.Exception.Message)" }
  if ([int]$response.StatusCode -ne 200) { throw "cannot read ${Url}: the answer is $($response.StatusCode), not 200" }
  $content = $response.Content
  if ($content -is [byte[]]) { $content = [Text.Encoding]::UTF8.GetString($content) }
  try { return ($content | ConvertFrom-Json) } catch { throw "$Url does not answer with JSON" }
}

# The one EC P-256 signing key of a key list (or of a single key), as on Linux.
function Select-SudoKey($Document) {
  $list = Get-JsonValue $Document 'keys'
  $items = if ($null -ne $list) { @($list) } else { @($Document) }
  $keys = @($items | Where-Object {
      $use = Get-JsonValue $_ 'use'
      (Get-JsonValue $_ 'kty') -ceq 'EC' -and (Get-JsonValue $_ 'crv') -ceq 'P-256' -and ($null -eq $use -or $use -ceq 'sig')
    })
  if ($keys.Count -ne 1) {
    throw "the key list must hold exactly one EC P-256 signing key, and it holds $($keys.Count). The authentik setup makes one dedicated key for sudo approval"
  }
  foreach ($member in 'kid', 'x', 'y') {
    $value = Get-JsonValue $keys[0] $member
    if ($value -isnot [string] -or $value -notmatch '^[A-Za-z0-9_.-]+$') { throw "the sudo key has no valid $member" }
  }
  $keys[0]
}

# The key of -SudoKeyFile, else the key of the issuer: its discovery document, then the key set that it names.
function Get-SudoKey {
  if ($SudoKeyFile) {
    try { $document = [IO.File]::ReadAllText($SudoKeyFile) | ConvertFrom-Json } catch { throw "the key file $SudoKeyFile is not JSON" }
    return Select-SudoKey $document
  }
  $discoveryUrl = $SudoIssuer.TrimEnd('/') + '/.well-known/openid-configuration'
  $discovery = Get-HttpsJson $discoveryUrl
  $claimed = Get-JsonValue $discovery 'issuer'
  # The helper compares the iss of a ticket with this issuer as text, so a trailing slash must be the same.
  if ($claimed -cne $SudoIssuer) {
    throw "the issuer of $discoveryUrl is '$claimed', but -SudoIssuer is '$SudoIssuer'. Pass the issuer exactly as the discovery document gives it"
  }
  $authority = ([Uri]$SudoIssuer).Authority
  $jwks = $null
  if (-not [Uri]::TryCreate([string](Get-JsonValue $discovery 'jwks_uri'), [UriKind]::Absolute, [ref]$jwks) -or
      $jwks.Scheme -ne 'https' -or $jwks.UserInfo -or $jwks.Authority -ne $authority) {
    throw "the jwks_uri of $discoveryUrl is not an https address on $authority"
  }
  Select-SudoKey (Get-HttpsJson $jwks.AbsoluteUri)
}

# The fingerprint that the authentik setup prints: the SHA-256 of the compact JSON of crv, kty, x and y, in hex.
function Get-KeyFingerprint($Key) {
  $canonical = '{"crv":"' + $Key.crv + '","kty":"' + $Key.kty + '","x":"' + $Key.x + '","y":"' + $Key.y + '"}'
  $sha = [Security.Cryptography.SHA256]::Create()
  try { return ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($canonical))) -replace '-', '').ToLowerInvariant() }
  finally { $sha.Dispose() }
}

# The key counts only with the fingerprint of -SudoKeyFingerprint or a yes of the person, as on Linux.
function Confirm-SudoKey($Key) {
  $fingerprint = Get-KeyFingerprint $Key
  Write-Host "sudo key fingerprint: $fingerprint"
  if ($SudoKeyFingerprint) {
    $given = $SudoKeyFingerprint.Trim().ToLowerInvariant()
    if ($given -ne $fingerprint) { throw "the key fingerprint $fingerprint does not match $given. Nothing was changed." }
    return
  }
  $answer = Read-Host 'Is this the fingerprint that the authentik setup printed? [y/N]'
  if ($answer.Trim() -ne 'y') { throw 'the key was not confirmed. Nothing was changed.' }
}

# A P-256 coordinate: base64url without padding, and exactly 32 bytes. Gives the bytes, or $null.
function ConvertFrom-Coordinate($Value) {
  if ($Value -isnot [string] -or $Value -notmatch '^[A-Za-z0-9_-]{43}$') { return $null }
  $text = $Value.Replace('-', '+').Replace('_', '/') + '='
  $bytes = [Convert]::FromBase64String($text)
  if ($bytes.Length -ne 32) { return $null }
  , $bytes
}

# The public key of a device file: one JWK. A private member, another curve or a point off the curve is an error.
function Read-DeviceKey([string]$File) {
  $text = [IO.File]::ReadAllText($File)
  try { $jwk = $text | ConvertFrom-Json } catch { throw "the device key file $File is not JSON" }
  # PowerShell 7 unrolls a list of one object, so the text decides: it must be one JSON object.
  if ($jwk -isnot [pscustomobject] -or $text.TrimStart() -notmatch '^\{') { throw "the device key file $File must hold one JWK" }
  Get-DeviceKeyOfJwk $jwk $File
}

# The public key of a parsed JWK, for a file of the flags and for a device that elevate.json holds. A private member,
# another curve, a bad coordinate or a point off the curve is an error.
function Get-DeviceKeyOfJwk($Jwk, [string]$File) {
  $jwk = $Jwk
  if ($jwk.PSObject.Properties['d']) { throw "the device key file $File holds a private key. Pass the public key only" }
  if ((Get-JsonValue $jwk 'kty') -cne 'EC' -or (Get-JsonValue $jwk 'crv') -cne 'P-256') { throw "the device key in $File must be an EC public key on P-256" }
  $x = ConvertFrom-Coordinate (Get-JsonValue $jwk 'x')
  $y = ConvertFrom-Coordinate (Get-JsonValue $jwk 'y')
  if ($null -eq $x -or $null -eq $y) { throw "the x or y value of the device key in $File is not a base64url number of 32 bytes" }
  try {
    $point = New-Object Security.Cryptography.ECPoint
    $point.X = $x
    $point.Y = $y
    $parameters = New-Object Security.Cryptography.ECParameters
    $parameters.Curve = [Security.Cryptography.ECCurve]::CreateFromValue('1.2.840.10045.3.1.7')
    $parameters.Q = $point
    $ecdsa = [Security.Cryptography.ECDsa]::Create()
    try { $ecdsa.ImportParameters($parameters) } finally { $ecdsa.Dispose() }
  } catch { throw "the device key in $File is not on the P-256 curve" }
  [pscustomobject]@{ crv = 'P-256'; kty = 'EC'; x = (Get-JsonValue $jwk 'x'); y = (Get-JsonValue $jwk 'y') }
}

# The devices of -SudoDeviceKey: read, each confirmed with its fingerprint of -SudoDeviceFingerprint or a yes of the
# person, as on Linux. The approver is the only authentik approver, else the name of the device.
function Get-SudoDevices {
  $keys = @(Get-DeviceValues $SudoDeviceKey)
  $fingerprints = @(Get-DeviceValues $SudoDeviceFingerprint)
  $names = @(Get-DeviceValues $SudoDeviceName)
  # @(if ...) keeps a list: a value that an if branch gives is not wrapped, so one approver would be a string and none $null.
  $approvers = @(if ($SudoIssuer) { Get-Approvers })
  $now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  $devices = @()
  for ($index = 0; $index -lt $keys.Count; $index++) {
    $key = Read-DeviceKey $keys[$index]
    $fingerprint = Get-KeyFingerprint $key
    $kid = 'd-' + $fingerprint.Substring(0, 16)
    if (@($devices | Where-Object { $_.Kid -eq $kid }).Count -gt 0) { throw "the device key $kid was given twice" }
    $name = if ($names.Count -gt 0) { $names[$index] } else { $kid }
    $approver = if ($approvers.Count -eq 1) { $approvers[0] } else { $name }
    $devices += [pscustomobject]@{ Kid = $kid; Name = $name; Approver = $approver; Key = $key; Fingerprint = $fingerprint; AddedAt = $now; ChangedAt = $now }
  }
  for ($index = 0; $index -lt $devices.Count; $index++) {
    $device = $devices[$index]
    Write-Host "device $($device.Name) fingerprint: $($device.Fingerprint)"
    if ($fingerprints.Count -gt 0) {
      $given = $fingerprints[$index].Trim().ToLowerInvariant()
      if ($given -ne $device.Fingerprint) { throw "the fingerprint $($device.Fingerprint) of the device $($device.Name) does not match $given. Nothing was changed." }
      continue
    }
    $answer = Read-Host "Is this the fingerprint of the device $($device.Name)? [y/N]"
    if ($answer.Trim() -ne 'y') { throw "the device $($device.Name) was not confirmed. Nothing was changed." }
  }
  , $devices
}

# A device of an elevate.json that is there, in the shape of Get-SudoDevices, or $null when its shape is wrong.
function ConvertFrom-ExistingDevice($Entry) {
  foreach ($member in 'kid', 'name', 'approver') { if ((Get-JsonValue $Entry $member) -isnot [string]) { return $null } }
  foreach ($member in 'addedAt', 'changedAt') { if (-not (Test-Seconds (Get-JsonValue $Entry $member))) { return $null } }
  # The key gets the check of a key of the flags, and the kid must be the id of the key, as the helper demands.
  $jwk = Get-JsonValue $Entry 'key'
  if ($jwk -isnot [pscustomobject]) { return $null }
  try { $key = Get-DeviceKeyOfJwk $jwk 'the file' } catch { return $null }
  if ($Entry.kid -cne ('d-' + (Get-KeyFingerprint $key).Substring(0, 16))) { return $null }
  [pscustomobject]@{
    Kid = $Entry.kid; Name = $Entry.name; Approver = $Entry.approver; Key = $key
    AddedAt = [long]$Entry.addedAt; ChangedAt = [long]$Entry.changedAt
  }
}

# A time in seconds: a whole number that is not negative. A boolean or a fraction is not one.
function Test-Seconds($Value) { ($Value -is [int] -or $Value -is [long]) -and $Value -ge 0 }

# The state that the install writes (ruling R26): the devices and the removed list of an elevate.json that is there
# stay. A device of the flags is added, and one with the kid of a kept device replaces it: the new name and approver
# count, the old addedAt stays and changedAt is now. A file that cannot be read stops the install, before any change.
function Merge-ElevateState($Added) {
  $kept = @()
  $removed = @()
  if (Test-Path -LiteralPath $ElevateConfig) {
    try { $old = [IO.File]::ReadAllText($ElevateConfig) | ConvertFrom-Json } catch { $old = $null }
    if ($old -isnot [pscustomobject]) { throw "$ElevateConfig exists and cannot be read. Nothing was changed." }
    # The new file has authentik only from the flags: say so when the file that is there had it.
    $oldIssuer = Get-JsonValue $old 'issuer'
    if ($oldIssuer -is [string] -and $oldIssuer -ne '' -and -not (Test-AuthentikGiven)) {
      Write-Warning 'authentik is removed from this node; pass the authentik flags to keep it'
    }
    foreach ($entry in @(Get-JsonValue $old 'devices')) {
      if ($null -eq $entry) { continue }
      $device = ConvertFrom-ExistingDevice $entry
      if ($null -eq $device) { throw "$ElevateConfig exists and cannot be read: a device has a wrong shape. Nothing was changed." }
      if (@($kept | Where-Object { $_.Kid -eq $device.Kid }).Count -gt 0) { throw "$ElevateConfig exists and cannot be read: two devices have the same kid. Nothing was changed." }
      $kept += $device
    }
    foreach ($mark in @(Get-JsonValue $old 'removed')) {
      if ($null -eq $mark) { continue }
      $at = Get-JsonValue $mark 'at'
      if ((Get-JsonValue $mark 'kid') -isnot [string] -or -not (Test-Seconds $at)) { throw "$ElevateConfig exists and cannot be read: a removed entry has a wrong shape. Nothing was changed." }
      $removed += [pscustomobject]@{ Kid = $mark.kid; At = [long]$at }
    }
  }
  # A device of the flags is not removed any more: its marker goes, as the helper does when it adds a device.
  $removed = @($removed | Where-Object { $mark = $_; @(@($Added) | Where-Object { $null -ne $_ -and $_.Kid -eq $mark.Kid }).Count -eq 0 })
  $now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  $devices = @()
  foreach ($device in $kept) {
    Write-Host "keeping device $($device.Name) $($device.Kid)"
    $same = @(@($Added) | Where-Object { $null -ne $_ -and $_.Kid -eq $device.Kid })
    if ($same.Count -gt 0) { $device = [pscustomobject]@{ Kid = $device.Kid; Name = $same[0].Name; Approver = $same[0].Approver; Key = $same[0].Key; AddedAt = $device.AddedAt; ChangedAt = $now } }
    $devices += $device
  }
  foreach ($device in @($Added)) {
    if ($null -ne $device -and @($kept | Where-Object { $_.Kid -eq $device.Kid }).Count -eq 0) { $devices += $device }
  }
  [pscustomobject]@{ Devices = $devices; Removed = $removed }
}

# -ElevateBinary, else dist\claude-rc-elevate.exe of a clone, else the release asset (checked against SHA256SUMS).
function Get-ElevateSource([string]$TempDir) {
  $path = $ElevateBinary
  if (-not $path) {
    $local = if ($Here) { Join-Path $Here "..\..\dist\$ElevateAsset" } else { '' }
    $path = if ($local -and (Test-Path -LiteralPath $local)) { (Resolve-Path -LiteralPath $local).Path } else { Get-ReleaseAsset $Release $TempDir $ElevateAsset }
  }
  if (-not (Test-Path -LiteralPath $path)) { throw "elevate helper not found: $path" }
  Assert-Executable $path 'the elevate helper'
  $path
}

# The session account as the helper names it (DOMAIN\name, as Windows spells it) and its SID. The ticket names the
# account in that exact spelling, so a typed .\name or another case would fail only after the owner approved.
function Get-AccountIdentity([string]$Name) {
  try { $sid = (New-Object Security.Principal.NTAccount($Name)).Translate([Security.Principal.SecurityIdentifier]) }
  catch { throw "cannot find the account '$Name': $($_.Exception.Message)" }
  [pscustomobject]@{ Name = $sid.Translate([Security.Principal.NTAccount]).Value; Sid = $sid.Value }
}

# The folders of the machine PATH that pass the path rule. The helper applies the rule (filter-path), so the rule
# exists only in the helper, which checks the same folders again when the service starts.
function Get-ElevatePath([string]$Helper) {
  if ($ElevatePath) { return $ElevatePath }
  $folders = @(Get-PathEntries $PathRegistryKey | ForEach-Object { [Environment]::ExpandEnvironmentVariables($_) } |
      Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Container) })
  # The helper prints each refused folder on standard error. With the global setting Stop, that text would end the script.
  $ErrorActionPreference = 'Continue'
  # The list ends with ';': Windows PowerShell 5.1 quotes an argument with a space, and a final '\' before that quote
  # would escape it. The helper skips the empty entry.
  $lines = @(& $Helper 'filter-path' (($folders -join ';') + ';') 2>&1)
  $code = $LASTEXITCODE
  $kept = ''
  foreach ($line in $lines) {
    if ($line -is [Management.Automation.ErrorRecord]) { Write-Host "  $line" } else { $kept += [string]$line }
  }
  if ($code -ne 0 -or -not $kept.Trim()) { throw "the elevate helper kept no folder of the machine PATH (exit $code)" }
  $kept.Trim()
}

function ConvertTo-JsonText([string]$Text) {
  if ($Text -match '[\x00-\x1f]') { throw "a value for elevate.json holds a control character: $Text" }
  '"' + $Text.Replace('\', '\\').Replace('"', '\"') + '"'
}

# The text of elevate.json. It is built by hand: Windows PowerShell 5.1 turns a list of one item into a single value.
# $Key is the authentik key, or $null for a node with devices only. $Devices are the pinned devices (can be empty).
function Get-ElevateConfigText($Key, $Devices, $Removed, $Identity, [string]$Path) {
  $lines = @('{', "  `"node`": $(ConvertTo-JsonText $SudoNodeName),")
  if ($null -ne $Key) {
    $approvers = (Get-Approvers | ForEach-Object { ConvertTo-JsonText $_ }) -join ', '
    $lines += @(
      "  `"issuer`": $(ConvertTo-JsonText $SudoIssuer),",
      "  `"clientId`": $(ConvertTo-JsonText $SudoClientId),",
      "  `"keys`": [{`"kid`": $(ConvertTo-JsonText $Key.kid), `"kty`": `"EC`", `"crv`": `"P-256`", `"x`": $(ConvertTo-JsonText $Key.x), `"y`": $(ConvertTo-JsonText $Key.y)}],",
      "  `"approvers`": [$approvers],"
    )
  }
  $entries = @(@($Devices) | Where-Object { $null -ne $_ } | ForEach-Object {
      "{`"kid`": $(ConvertTo-JsonText $_.Kid), `"name`": $(ConvertTo-JsonText $_.Name), `"approver`": $(ConvertTo-JsonText $_.Approver), `"key`": {`"crv`": `"P-256`", `"kty`": `"EC`", `"x`": $(ConvertTo-JsonText $_.Key.x), `"y`": $(ConvertTo-JsonText $_.Key.y)}, `"addedAt`": $($_.AddedAt), `"changedAt`": $($_.ChangedAt)}"
    })
  if ($entries.Count -gt 0) { $lines += "  `"devices`": [$($entries -join ', ')]," }
  $marks = @(@($Removed) | Where-Object { $null -ne $_ } | ForEach-Object { "{`"kid`": $(ConvertTo-JsonText $_.Kid), `"at`": $($_.At)}" })
  if ($marks.Count -gt 0) { $lines += "  `"removed`": [$($marks -join ', ')]," }
  $lines += @(
    "  `"path`": $(ConvertTo-JsonText $Path),",
    "  `"accounts`": [{`"name`": $(ConvertTo-JsonText $Identity.Name), `"sid`": $(ConvertTo-JsonText $Identity.Sid)}]",
    '}'
  )
  ($lines -join "`n") + "`n"
}

# Owner Administrators, full control for SYSTEM and Administrators, no inherited entry. $ReadSid, when given, may
# read this one folder or file: the entry is not inherited, so used\ and the files the service writes do not get it.
function Set-ElevateAcl([string]$Path, [string]$ReadSid) {
  $isFolder = Test-Path -LiteralPath $Path -PathType Container
  $acl = if ($isFolder) { New-Object Security.AccessControl.DirectorySecurity } else { New-Object Security.AccessControl.FileSecurity }
  $acl.SetAccessRuleProtection($true, $false)
  $inherit = if ($isFolder) { [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit' } else { [Security.AccessControl.InheritanceFlags]::None }
  foreach ($sid in @($SystemSid, $AdminSid)) {
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier($sid)), 'FullControl', $inherit, 'None', 'Allow')))
  }
  if ($ReadSid) {
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier($ReadSid)), 'ReadAndExecute', 'None', 'None', 'Allow')))
  }
  $acl.SetOwner((New-Object Security.Principal.SecurityIdentifier($AdminSid)))
  # .NET, not Set-Acl: Windows PowerShell started from PowerShell 7 (its PSModulePath) cannot load the module of Set-Acl.
  # In PowerShell 7 (.NET 5 and later), SetAccessControl is an extension method, which PowerShell does not find on the
  # object, so it is called through its static class there.
  $item = if ($isFolder) { New-Object IO.DirectoryInfo $Path } else { New-Object IO.FileInfo $Path }
  if ($item.PSObject.Methods['SetAccessControl']) {
    $item.SetAccessControl($acl)
  } else {
    [IO.FileSystemAclExtensions]::SetAccessControl($item, $acl)
  }
}

# Writes elevate.json when its text changed, then sets the folder, used\ and the file to their access lists.
function Write-ElevateConfig([string]$Text, [string]$ReadSid) {
  New-Item -ItemType Directory -Force -Path $ElevateDir | Out-Null
  Set-ElevateAcl $ElevateDir $ReadSid
  New-Item -ItemType Directory -Force -Path $ElevateUsedDir | Out-Null
  Set-ElevateAcl $ElevateUsedDir ''
  $old = if (Test-Path -LiteralPath $ElevateConfig) { [IO.File]::ReadAllText($ElevateConfig) } else { $null }
  if ($old -ceq $Text) {
    Write-Host "Keeping $ElevateConfig (no change)"
  } else {
    [IO.File]::WriteAllText("$ElevateConfig.new", $Text, (New-Object Text.UTF8Encoding($false)))
    Move-Item -LiteralPath "$ElevateConfig.new" -Destination $ElevateConfig -Force
    Write-Host "Wrote $ElevateConfig"
  }
  Set-ElevateAcl $ElevateConfig $ReadSid
}

# The event source that the service writes the audit records under. The service refuses to run a command without it.
function Register-ElevateEventSource {
  if (-not (Test-Path -LiteralPath $EventSourceKey)) { New-Item -Path $EventSourceKey -Force | Out-Null }
  New-ItemProperty -LiteralPath $EventSourceKey -Name EventMessageFile -Value '%SystemRoot%\System32\EventCreate.exe' -PropertyType ExpandString -Force | Out-Null
  New-ItemProperty -LiteralPath $EventSourceKey -Name TypesSupported -Value 7 -PropertyType DWord -Force | Out-Null
}

# The service runs as LocalSystem and starts with Windows. The program path is quoted: an unquoted path with a space
# would let Windows start C:\Program.exe instead.
function Register-ElevateService {
  $elevateCommand = '"' + $ElevateDest + '" serve'
  $cim = Get-CimInstance Win32_Service -Filter "Name='$ElevateServiceName'" -ErrorAction SilentlyContinue
  if (-not $cim) {
    New-Service -Name $ElevateServiceName -BinaryPathName $elevateCommand -DisplayName 'claude-rc elevate' -StartupType Automatic `
      -Description 'Runs one command as SYSTEM after the owner approved it (claude-rc sudo).' | Out-Null
    Write-Host "Registered the service $ElevateServiceName (LocalSystem)"
    return
  }
  if ($cim.StartName -ne 'LocalSystem') {
    throw "the service $ElevateServiceName runs as $($cim.StartName), not LocalSystem. Run .\install.ps1 -Uninstall, then this script again"
  }
  if ($cim.PathName -ne $elevateCommand -or $cim.StartMode -ne 'Auto') {
    $result = Invoke-CimMethod -InputObject $cim -MethodName Change -Arguments @{ PathName = $elevateCommand; StartMode = 'Automatic' }
    if ($result.ReturnValue -ne 0) { throw "cannot change the service $ElevateServiceName (error $($result.ReturnValue))" }
    Write-Host "Updated the service $ElevateServiceName"
  }
}

# Stops the elevate service so that its program can be replaced. Returns $true when it was running.
function Stop-Elevate {
  $service = Get-Service -Name $ElevateServiceName -ErrorAction SilentlyContinue
  if (-not $service -or $service.Status -eq 'Stopped') { return $false }
  Stop-Service -Name $ElevateServiceName -Force
  $service.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(30))
  return $true
}

function Start-Elevate {
  try {
    Start-Service -Name $ElevateServiceName
    (Get-Service -Name $ElevateServiceName).WaitForStatus('Running', [TimeSpan]::FromSeconds(15))
    Write-Host "$ElevateServiceName is Running."
  } catch {
    Write-Warning "the elevate service did not start. Its reason is in the Application event log, source ${ElevateEventSource}: $($_.Exception.Message)"
  }
}

# The steps of -Sudo after the key is confirmed: the helper, elevate.json, the event source and the service.
# The config text is made first, with the new helper ($Source) for the path rule, so most failures happen while the
# elevate service still runs. A step that fails after the stop still starts the service again in the finally.
function Install-Elevate([string]$Source, $Key, $State) {
  $identity = Get-AccountIdentity $Account
  $configText = Get-ElevateConfigText $Key $State.Devices $State.Removed $identity (Get-ElevatePath $Source)
  $register = (-not $NoService) -or $ElevateNamedService
  [void](Stop-Elevate)
  try {
    Initialize-ClientDir
    if (-not (Test-Path -LiteralPath $ElevateDest) -or (Get-Sha256 $ElevateDest) -ne (Get-Sha256 $Source)) {
      Copy-Item -LiteralPath $Source -Destination "$ElevateDest.new" -Force
      Move-Item -LiteralPath "$ElevateDest.new" -Destination $ElevateDest -Force
      Write-Host "Installed $ElevateDest"
    }
    Write-ElevateConfig $configText $identity.Sid
    if ($register) {
      Register-ElevateEventSource
      Register-ElevateService
    }
  } finally {
    if (-not $NoService -and (Get-Service -Name $ElevateServiceName -ErrorAction SilentlyContinue)) { Start-Elevate }
  }
}

# -Uninstall: the service, the event source, the helper and elevate.json. used\ stays.
function Remove-Elevate {
  if (Get-Service -Name $ElevateServiceName -ErrorAction SilentlyContinue) {
    [void](Stop-Elevate)
    & sc.exe delete $ElevateServiceName | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "sc.exe delete $ElevateServiceName failed (exit $LASTEXITCODE)" }
    Write-Host "Removed the service $ElevateServiceName"
  }
  if (Test-Path -LiteralPath $EventSourceKey) {
    Remove-Item -LiteralPath $EventSourceKey -Recurse -Force
    Write-Host "Removed the event source $ElevateEventSource"
  }
  foreach ($file in @($ElevateDest, $ElevateConfig)) {
    if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -Force; Write-Host "Removed $file" }
  }
  if (Test-Path -LiteralPath $ElevateUsedDir) {
    Write-Host "Kept ${ElevateUsedDir}: it holds the used tickets, so a new install cannot run a ticket again. Delete it by hand if you want it gone."
  }
}

# ---- -Uninstall -------------------------------------------------------------------------------------------
if ($Uninstall) {
  if (-not (Test-Admin)) { throw 'run this in an elevated PowerShell (Run as administrator)' }
  $svc = Get-NodeService
  if ($svc) {
    if ($svc.Status -ne 'Stopped') { Stop-Service -Name $Name -Force; $svc.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(30)) }
    if (-not (Test-Path -LiteralPath $SvcExe)) { throw "the service exists but $SvcExe is missing: remove it with: sc.exe delete $Name" }
    & $SvcExe uninstall
    if ($LASTEXITCODE -ne 0) { throw "winsw uninstall failed (exit $LASTEXITCODE)" }
    Write-Host "Removed the service $Name"
  } else {
    Write-Host "No service named $Name"
  }
  if (Get-NetFirewallRule -DisplayName $FirewallRule -ErrorAction SilentlyContinue) {
    Remove-NetFirewallRule -DisplayName $FirewallRule
    Write-Host "Removed the firewall rule '$FirewallRule'"
  }
  $oldDirs = @($ClientDir)
  if ((Test-Path -LiteralPath (Join-Path $InstallDir 'claude-rc.exe')) -or ($InstallDir.TrimEnd('\') -ieq $DefaultInstallDir)) { $oldDirs += $InstallDir }
  foreach ($dir in $oldDirs) {
    if (Remove-MachinePath $dir $PathRegistryKey) {
      if ($PathRegistryKey -eq $DefaultPathKey) { Send-EnvironmentChange }
      Write-Host "Removed $dir from the machine PATH"
    }
  }
  Remove-Elevate
  Write-Host "Kept: the files in $InstallDir and $ServiceDir, the registry value Client in $ClientRegistryKey, and $DataDir (config, certificate, instance list). Delete them by hand to remove everything."
  return
}

# ---- checks -----------------------------------------------------------------------------------------------
if ($ClientOnly -and $NoClient) { throw '-ClientOnly and -NoClient cannot be used together' }
if ($ClientOnly -and $Sudo) { throw '-ClientOnly and -Sudo cannot be used together: sudo requests need the node' }
if ($ClientOnly) {
  # Only the client, the PATH and the registry value. The machine PATH needs administrator rights.
  if ($PathRegistryKey -eq $DefaultPathKey -and -not (Test-Admin)) { throw 'run this in an elevated PowerShell (Run as administrator)' }
  if ($Release -and $Release -notmatch $ReleaseTagPattern) { throw "invalid release tag: $Release (for example v1.2.3)" }
  $tempClient = Join-Path ([IO.Path]::GetTempPath()) ("$Name-client-" + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tempClient | Out-Null
  try { Install-ClientAndPath (Get-ClientSource $tempClient) } finally { Remove-Item -LiteralPath $tempClient -Recurse -Force -ErrorAction SilentlyContinue }
  return
}

# ---- started without the files next to it: fetch them -------------------------------------------------------
# `irm <url> | iex`, or a lone install.ps1 that was downloaded by itself, has no XML, launcher or example config next to
# it. The release zip has them. It is checked against SHA256SUMS, unpacked, and its own install.ps1 does the work with
# the same options.
$sideFiles = @("$Name.xml", "$Name-run.ps1", 'node.config.example.toml')
$haveSideFiles = $Here -and (@($sideFiles | Where-Object { -not (Test-Path -LiteralPath (Join-Path $Here $_)) }).Count -eq 0)
if (-not $haveSideFiles) {
  if (-not $NoService -and -not (Test-Admin)) { throw 'run this in an elevated PowerShell (Run as administrator)' }
  if ($Release -and $Release -notmatch $ReleaseTagPattern) { throw "invalid release tag: $Release (for example v1.2.3)" }
  $bootTemp = Join-Path ([IO.Path]::GetTempPath()) ("$Name-installer-" + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $bootTemp | Out-Null
  try {
    $zipFile = Get-ReleaseAsset $Release $bootTemp $InstallerAsset
    $unpacked = Join-Path $bootTemp 'installer'
    # Not Expand-Archive: on newer Windows images its module calls a three-argument ExtractToDirectory that the
    # .NET Framework of Windows PowerShell 5.1 does not have, and it fails with "Cannot find an overload".
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [System.IO.Compression.ZipFile]::ExtractToDirectory($zipFile, $unpacked)
    foreach ($f in @('install.ps1') + $sideFiles) {
      if (-not (Test-Path -LiteralPath (Join-Path $unpacked $f))) { throw "$InstallerAsset does not contain $f" }  # also stops a loop
    }
    $forward = @{}
    $inner = Join-Path $unpacked 'install.ps1'
    # An older release has no -NoSshClient or -SshClientDir. Forward only what the inner script declares.
    $declared = (Get-Command -Name $inner).Parameters
    foreach ($k in $PSBoundParameters.Keys) {
      if ($declared.ContainsKey($k)) { $forward[$k] = $PSBoundParameters[$k] }
      elseif ($k -like 'Sudo*' -or $k -like 'Elevate*') { throw "The release $Release has no -$k option. A sudo install needs a newer release" }
      else { Write-Host "The release $Release has no -$k option. It is not used." }
    }
    & $inner @forward
  } finally {
    Remove-Item -LiteralPath $bootTemp -Recurse -Force -ErrorAction SilentlyContinue
  }
  return
}

if (-not $NoService -and -not (Test-Admin)) { throw 'run this in an elevated PowerShell (Run as administrator)' }
if ($Account -match '^(NT AUTHORITY\\|NT SERVICE\\)|^(SYSTEM|LOCAL SERVICE|NETWORK SERVICE)$') {
  throw "the service must run as a user account that is signed in to claude, not '$Account'"
}
$ShortUser = ($Account -split '\\')[-1]
if ($Release -and $Release -notmatch $ReleaseTagPattern) { throw "invalid release tag: $Release (for example v1.2.3)" }
if ($Sudo) {
  # The elevate folder and its access lists need administrator rights, also with -NoService.
  if (-not (Test-Admin)) { throw 'run this in an elevated PowerShell (Run as administrator)' }
  Test-SudoOptions
}

$temp =Join-Path ([IO.Path]::GetTempPath()) ("$Name-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $temp | Out-Null
try {
  # ---- get the files --------------------------------------------------------------------------------------
  if (-not $Binary) {
    $local = Join-Path $Here "..\..\dist\$AssetName"
    $Binary = if (Test-Path -LiteralPath $local) { (Resolve-Path -LiteralPath $local).Path } else { Get-ReleaseAsset $Release $temp $AssetName }
  }
  if (-not (Test-Path -LiteralPath $Binary)) { throw "binary not found: $Binary" }
  Assert-Executable $Binary 'the binary'

  if (-not $NoClient) { $clientSource = Get-ClientSource $temp }

  if (-not $WinSW) {
    $WinSW = Join-Path $temp 'WinSW-x64.exe'
    Write-Host '==> Downloading WinSW v2.12.0'
    Get-Download $WinSWUrl $WinSW
    if ((Get-Sha256 $WinSW) -ne $WinSWSha256) { throw 'WinSW does not match the pinned SHA-256. Nothing was installed' }
  } elseif (-not (Test-Path -LiteralPath $WinSW)) {
    throw "WinSW not found: $WinSW"
  }
  Assert-Executable $WinSW 'WinSW'

  # The sudo key is fetched and confirmed before anything changes: a wrong fingerprint leaves the node as it was.
  if ($Sudo) {
    $elevateSource = Get-ElevateSource $temp
    $sudoKey = $null
    if ($SudoIssuer) {
      $sudoKey = Get-SudoKey
      Confirm-SudoKey $sudoKey
    }
    # The devices are read and confirmed here too, so a wrong fingerprint leaves the node as it was.
    $sudoDevices = Get-SudoDevices
    # The devices and the removed list of an elevate.json that is there stay (ruling R26).
    $sudoState = Merge-ElevateState $sudoDevices
  }

  $template = Join-Path $Here "$Name.xml"
  $example = Join-Path $Here 'node.config.example.toml'
  $launcher = Join-Path $Here "$Name-run.ps1"
  foreach ($f in @($template, $example, $launcher)) {
    if (-not (Test-Path -LiteralPath $f)) { throw "$f missing (run from a full checkout)" }
  }

  # ---- stop the service so its files can be replaced ------------------------------------------------------
  $svc = Get-NodeService
  if ($svc -and -not $NoService) {
    $runsFrom = Get-RegisteredServiceDir
    if ($runsFrom -and $runsFrom.TrimEnd('\') -ine $ServiceDir.TrimEnd('\')) {
      throw "the service runs from $runsFrom, not from $ServiceDir. Give that folder as -InstallDir, or run -Uninstall first and delete it"
    }
  }
  $wasRunning = $false
  if ($svc -and -not $NoService -and $svc.Status -ne 'Stopped') {
    $wasRunning = $true
    Write-Host "==> Stopping $Name"
    Stop-Service -Name $Name -Force
    $svc.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(30))
  }

  # ---- place the files ------------------------------------------------------------------------------------
  New-Item -ItemType Directory -Force -Path $ServiceDir, $DataDir, (Join-Path $DataDir 'logs') | Out-Null
  # Write next to the destination, then move over it, so a failed copy never leaves half a file.
  foreach ($pair in @(@($Binary, $Dest), @($WinSW, $SvcExe))) {
    $tmp = "$($pair[1]).new"
    Copy-Item -LiteralPath $pair[0] -Destination $tmp -Force
    Move-Item -LiteralPath $tmp -Destination $pair[1] -Force
  }
  Write-Host "Installed $Dest"

  $xml = [IO.File]::ReadAllText($template)
  $xml = $xml.Replace('@CONFIG@', [Security.SecurityElement]::Escape($ConfigFile)).Replace('@DATA_DIR@', [Security.SecurityElement]::Escape($DataDir))
  [IO.File]::WriteAllText($SvcXml, $xml, (New-Object Text.UTF8Encoding($false)))
  Write-Host "Wrote $SvcXml"
  Copy-Item -LiteralPath $launcher -Destination (Join-Path $ServiceDir "$Name-run.ps1") -Force
  Write-Host "Installed the launcher script $Name-run.ps1"

  # The agent updates itself: it renames its own .exe and puts the new one in place, so the service account needs to
  # change files in the service folder, and only there (not in <InstallDir> or bin). The inherited permissions stay.
  & icacls.exe $ServiceDir /grant "${Account}:(OI)(CI)M" | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "icacls failed on $ServiceDir (is '$Account' a valid account name?)" }

  if (-not (Test-Path -LiteralPath $ConfigFile)) {
    $conf = [IO.File]::ReadAllText($example).Replace('__SERVICE_USER__', $ShortUser)
    [IO.File]::WriteAllText($ConfigFile, $conf, (New-Object Text.UTF8Encoding($false)))
    Write-Host "Created $ConfigFile (contains no secrets)"
  } else {
    Write-Host "Keeping existing $ConfigFile"
  }

  # The data folder holds the certificate key: only SYSTEM, Administrators and the service account.
  & icacls.exe $DataDir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' "${Account}:(OI)(CI)M" | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "icacls failed on $DataDir (is '$Account' a valid account name?)" }

  # ---- the claude-rc client, and the PATH -----------------------------------------------------------------
  if (-not $NoClient) { Install-ClientAndPath $clientSource }

  # ---- sudo approval: the elevate service -----------------------------------------------------------------
  # A failure here is a warning, as on Linux: the node service must still start again below.
  if ($Sudo) {
    try { Install-Elevate $elevateSource $sudoKey $sudoState }
    catch { Write-Warning "sudo approval was not set up: $($_.Exception.Message). Fix the cause, then run the same install command again." }
  }

  # ---- the Windows OpenSSH client (for SSH access of sessions) --------------------------------------------
  Install-SshClient

  if ($NoService) {
    Write-Host 'Files are in place (-NoService): no service was registered or started.'
    return
  }

  # ---- register the service -------------------------------------------------------------------------------
  if (-not $svc) {
    Write-Host ''
    Write-Host "==> Registering the service. WinSW asks for the account and its password:"
    Write-Host "    enter  $Account  and its Windows password."
    & $SvcExe install /p
    if ($LASTEXITCODE -ne 0) { throw "winsw install failed (exit $LASTEXITCODE)" }
    $start = (Get-CimInstance Win32_Service -Filter "Name='$Name'").StartName
    if ($start -and (($start -split '\\')[-1] -ne $ShortUser)) {
      Write-Warning "the service runs as '$start', not '$Account'. The agent will refuse to start unless instance.service_user matches."
    }
  } else {
    # WinSW 2.x cannot update a registered service. The XML (arguments, logs, stop timeout) is read at each
    # start, so a new XML applies now. The account and the recovery actions are fixed at install time.
    Write-Host "The service is already registered: its account and recovery actions stay as they are."
    Write-Host "To change them, run .\install.ps1 -Uninstall, then this script again."
  }

  # ---- firewall (opt in) ----------------------------------------------------------------------------------
  if ($OpenFirewall) {
    $port = 8443
    $m = Select-String -LiteralPath $ConfigFile -Pattern '^\s*port\s*=\s*(\d+)' | Select-Object -First 1
    if ($m) { $port = [int]$m.Matches[0].Groups[1].Value }
    if (-not (Get-NetFirewallRule -DisplayName $FirewallRule -ErrorAction SilentlyContinue)) {
      New-NetFirewallRule -DisplayName $FirewallRule -Direction Inbound -Action Allow -Protocol TCP -LocalPort $port -Program $Dest -Profile Private, Domain | Out-Null
      Write-Host "Added the firewall rule '$FirewallRule' (TCP $port, Private and Domain networks)"
    } else {
      Write-Host "Keeping the existing firewall rule '$FirewallRule'. If you changed the port, update it by hand."
    }
  }

  # ---- start it, when the config is ready -----------------------------------------------------------------
  $problems = @(Get-ConfigProblems $ConfigFile)
  if ($problems.Count -gt 0) {
    Write-Host ''
    Write-Host "The service is installed but not started. Edit $ConfigFile :"
    $problems | ForEach-Object { Write-Host "  - $_" }
    Write-Host 'Then run the same install command again.'
    return
  }
  Write-Host "==> Starting $Name"
  Start-Service -Name $Name
  (Get-Service -Name $Name).WaitForStatus('Running', [TimeSpan]::FromSeconds(15))
  Start-Sleep -Seconds 3  # a start that fails on bad config exits at once, and WinSW then restarts it
  $state = (Get-Service -Name $Name).Status
  Write-Host "$Name is $state."
  if ($state -ne 'Running') {
    Write-Warning "see $(Join-Path $DataDir 'logs')\$Name-svc.err.log"
  } else {
    Write-Host "Logs: $(Join-Path $DataDir 'logs')"
    Write-Host "Next: copy $(Join-Path $DataDir 'node-cert.pem') to the hub (its ca_file), register the node with 'claude-rc host add', then check it with 'claude-rc hosts'."
  }
} finally {
  Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue
}
