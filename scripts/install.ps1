param([switch]$DryRun, [switch]$DesktopShortcut, [string]$Root = '', [string]$ListenHost = '', [int]$ListenPort = 7443, [string]$HexDiscoveryFile = '')
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
$runtime = Get-HexRelayRuntime $Root
$testMode = (-not [string]::IsNullOrWhiteSpace($Root)) -or $DryRun
$node = Get-Command node -ErrorAction Stop
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
if (-not $testMode -and ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Run install as a normal user; only firewall helper elevates.' }
if ($ListenPort -lt 1 -or $ListenPort -gt 65535) { throw 'invalid ListenPort' }
$configFile = Join-Path $runtime 'config.json'
$freshProvision = -not (Test-Path -LiteralPath $configFile -PathType Leaf)
if ($freshProvision) {
  if ([string]::IsNullOrWhiteSpace($ListenHost) -or [string]::IsNullOrWhiteSpace($HexDiscoveryFile)) { throw 'Fresh install requires -ListenHost and -HexDiscoveryFile; no device token is created during install' }
  $parsedListenHost = $null
  if (-not [System.Net.IPAddress]::TryParse($ListenHost, [ref]$parsedListenHost)) { throw 'ListenHost must be an IP address' }
  if (-not $testMode) {
    if (-not (Test-Path -LiteralPath $runtime -PathType Container)) { New-Item -ItemType Directory -Force -Path $runtime | Out-Null }
    & icacls.exe $runtime /inheritance:r /grant:r "${user}:(OI)(CI)F" /grant:r "SYSTEM:(OI)(CI)F" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'ACL update failed' }
    $openssl = Get-Command openssl -ErrorAction Stop
    $opensslConfig = Join-Path (Split-Path -Parent $openssl.Source) 'openssl.cfg'
    $tlsDir = Join-Path $runtime 'tls'
    New-Item -ItemType Directory -Force -Path $tlsDir | Out-Null
    $previousOpenSslConf = $env:OPENSSL_CONF
    try {
      if (Test-Path -LiteralPath $opensslConfig -PathType Leaf) { $env:OPENSSL_CONF = $opensslConfig } else { Remove-Item Env:OPENSSL_CONF -ErrorAction SilentlyContinue }
      & $openssl.Source req -x509 -newkey rsa:2048 -nodes -keyout (Join-Path $tlsDir 'server.key') -out (Join-Path $tlsDir 'server.crt') -days 36500 -subj '/CN=hex-relay.local' -addext ('subjectAltName=IP:' + $ListenHost + ',IP:127.0.0.1,DNS:hex-relay.local') | Out-Null
      $opensslExit = $LASTEXITCODE
    } finally {
      $env:OPENSSL_CONF = $previousOpenSslConf
    }
    if ($opensslExit -ne 0) { throw 'fresh install: failed to generate TLS certificate and key' }
    $freshConfig = [ordered]@{ listen = [ordered]@{ host = $ListenHost; port = $ListenPort }; tls = [ordered]@{ certFile = 'tls/server.crt'; keyFile = 'tls/server.key' }; hexDiscoveryFile = $HexDiscoveryFile; devices = @(); pairing = [ordered]@{ enabled = $true }; allowedModels = @('parakeet_unified_en') }
    Write-AtomicText $configFile ($freshConfig | ConvertTo-Json -Depth 6)
  }
}
if ($freshProvision -and $testMode) {
  Write-Output ([ordered]@{ mode = 'test-or-dry-run'; runtime = $runtime; freshProvision = $true; wouldCreateConfig = $true; wouldGenerateTls = $true; wouldCreateToken = $false; wouldEnablePairing = $true; listenHost = $ListenHost; listenPort = $ListenPort; hexDiscoveryFile = $HexDiscoveryFile; node = $node.Source; username = $env:USERNAME } | ConvertTo-Json -Compress)
  exit 0
}
$rt = Get-RelayRuntimeConfig $runtime
$pairingProperty = $rt.Config.PSObject.Properties['pairing']
$pairingEnabled = ($null -ne $pairingProperty -and $null -ne $pairingProperty.Value -and $null -ne $pairingProperty.Value.PSObject.Properties['enabled'] -and $pairingProperty.Value.enabled -eq $true)
if (-not $freshProvision -and -not $pairingEnabled -and -not (Test-DeviceTokenHash $runtime $rt.Config)) { throw 'surface token hash does not match config' }
$trayExe = Join-Path $runtime 'bin\hex-relay-tray.exe'
$ready = (Test-Path -LiteralPath $trayExe -PathType Leaf)
$configuredPort = [int]$rt.Config.listen.port
$ownedFirewallRuleName = "hex-relay TLS $configuredPort (Private)"
$fwQuery = Get-FirewallPortRules -Port $configuredPort
$fwRules = @($fwQuery.Rules)
if ($fwQuery.Available) { $fwDecision = Get-FirewallAdoptionDecision -Rules $fwRules -Port $configuredPort } else { $fwDecision = Get-FirewallAdoptionDecision -Rules $null -Port $configuredPort }
$fwPrivate = if ($fwDecision.Disposition -in @('AdoptExternal', 'OwnedRulePresent')) { $true } else { if ($fwDecision.Disposition -eq 'Unknown') { $null } else { $false } }
$tokenHashValid = if ($freshProvision -or $pairingEnabled) { $null } else { $true }
$summary = [ordered]@{ mode = $(if ($testMode) { 'test-or-dry-run' } else { 'live' }); runtime = $runtime; node = $node.Source; configValid = $true; tokenHashValid = $tokenHashValid; pairingEnabled = ($freshProvision -or $pairingEnabled); freshProvisionPendingPairing = $freshProvision; trayBinaryPresent = $ready; firewallPrivatePort = $fwPrivate; firewallDecision = $fwDecision.Disposition; firewallQueryAvailable = $fwQuery.Available; existingFirewallRules = $fwRules.Count; username = $env:USERNAME }
if ($testMode) { Write-Output ($summary | ConvertTo-Json -Compress); exit 0 }
if (-not $ready) {
  if (-not $freshProvision -and -not $pairingEnabled) { throw 'tray binary missing; run scripts\build-tray-rs.ps1 first' }
  & (Join-Path $PSScriptRoot 'build-tray-rs.ps1')
  if (-not (Test-Path -LiteralPath $trayExe -PathType Leaf)) { throw 'install could not build the tray binary' }
  $summary.trayBinaryPresent = $true
}
if (-not $freshProvision -and @($rt.Config.devices).Count -gt 0) {
  # Restricted backup of existing runtime state before reinstall/upgrade (no secret output).
  $backup = Join-Path $runtime ("backups\install-" + (Get-Date -Format 'yyyyMMdd-HHmmss'))
  New-Item -ItemType Directory -Force -Path $backup | Out-Null
  foreach ($f in 'config.json', 'surface-device-token.txt', 'tls\server.crt', 'tls\server.key') {
    $src = Join-Path $runtime $f
    if (Test-Path -LiteralPath $src -PathType Leaf) {
      $dst = Join-Path $backup $f
      New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dst) | Out-Null
      Copy-Item -LiteralPath $src -Destination $dst -Force
    }
  }
}
& icacls.exe $runtime /inheritance:r /grant:r "${user}:(OI)(CI)F" /grant:r "SYSTEM:(OI)(CI)F" | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'ACL update failed' }
foreach ($secret in 'config.json', 'surface-device-token.txt', 'tls\server.key') {
  $p = Join-Path $runtime $secret
  if (Test-Path -LiteralPath $p) {
    & icacls.exe $p /inheritance:r /grant:r "${user}:F" /grant:r "SYSTEM:F" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "ACL update failed for $secret" }
  }
}
$settings = [ordered]@{ nodeExe = $node.Source; projectRoot = (Split-Path -Parent $PSScriptRoot); configPath = (Join-Path $runtime 'config.json'); logDir = (Join-Path $runtime 'logs'); version = '0.1.0' }
Write-AtomicText (Join-Path $runtime 'tray-settings.json') ($settings | ConvertTo-Json)
if ($fwDecision.Disposition -eq 'Unknown') { throw 'firewall rule state unavailable to normal user; verify with elevated helper before live install' }
if ($fwDecision.Disposition -eq 'UnsafeBroad') { throw "a broader non-Private-only TCP $configuredPort firewall rule exists; admin must remediate external rule" }
$adoptedExternal = ($fwDecision.Disposition -eq 'AdoptExternal')
if ($fwDecision.Disposition -eq 'CreateOwned') {
  $helper = Join-Path $PSScriptRoot 'install-firewall.ps1'
  $p = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $helper, '-Action', 'Create', '-LocalAddress', $rt.Config.listen.host, '-Port', [int]$rt.Config.listen.port) -Verb RunAs -PassThru -Wait
  if ($p.ExitCode -ne 0) { throw 'elevated firewall helper failed' }
}
$manifestPath = Join-Path $runtime 'install-manifest.json'
$manifest = [ordered]@{ installedAt = (Get-Date).ToString('o'); trayBinarySha256 = (Get-FileSha256 $trayExe); configSha256 = (Get-FileSha256 $rt.ConfigPath); firewallOwnedRule = $ownedFirewallRuleName; firewallOwnedPort = $configuredPort; firewallAdoptedExternal = $adoptedExternal; firewallDisposition = $fwDecision.Disposition; nodeExe = $node.Source; pairingMode = ($freshProvision -or $pairingEnabled) }
Write-AtomicText $manifestPath ($manifest | ConvertTo-Json)
$setAutostart = Invoke-TrayCommand $trayExe '--set-autostart'
if ($setAutostart.ExitCode -ne 0) { throw 'failed to set HKCU Run HexRelayTray' }
$oldRelayPid = $null
$beforeStart = Invoke-TrayCommand $trayExe '--status'
if ($beforeStart.ExitCode -eq 0 -and $beforeStart.Output -match '\bpid=(\d+)\b') { $oldRelayPid = [int]$Matches[1] }
Start-Process -FilePath 'explorer.exe' -ArgumentList ('"' + $trayExe + '"')
if ($null -ne $oldRelayPid) {
  $restart = Invoke-TrayCommand $trayExe '--restart-relay'
  if ($restart.ExitCode -ne 0) { throw 'failed to restart the existing relay after install' }
}
$status = $null
$statusDeadline = (Get-Date).AddSeconds(20)
do {
  Start-Sleep -Milliseconds 300
  $tryStatus = Invoke-TrayCommand $trayExe '--status'
  if ($tryStatus.ExitCode -eq 0 -and $tryStatus.Output) {
    $status = $tryStatus.Output
    if ($status -match '\brelay=running\b' -and ($null -eq $oldRelayPid -or $status -notmatch ("\bpid=" + $oldRelayPid + "\b"))) { break }
  }
} while ((Get-Date) -lt $statusDeadline)
if ($null -eq $status) { throw 'tray did not become ready after install; see runtime logs' }
if ($status -notmatch '\brelay=running\b') { throw "tray started but relay is not running: $status" }
if ($DesktopShortcut) {
  $desktopDir = [Environment]::GetFolderPath('Desktop')
  $shortcutPath = Join-Path $desktopDir 'Hex Relay.lnk'
  $ws = New-Object -ComObject WScript.Shell
  $shortcut = $ws.CreateShortcut($shortcutPath)
  $shortcut.TargetPath = $trayExe
  $shortcut.WorkingDirectory = (Split-Path -Parent $trayExe)
  $shortcut.IconLocation = ($trayExe + ',0')
  $shortcut.Description = 'Hex Relay - local dictation relay'
  $shortcut.Save()
  $summary['desktopShortcutCreated'] = $true
  $summary['desktopShortcutPath'] = $shortcutPath
}
Write-Output ($summary | ConvertTo-Json -Compress)
Write-Output "install_complete=true status=$status"
