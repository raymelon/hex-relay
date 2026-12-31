param([switch]$DryRun, [string]$Root = '')
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
$runtime = Get-HexRelayRuntime $Root
$testMode = (-not [string]::IsNullOrWhiteSpace($Root)) -or $DryRun
$manifestPath = Join-Path $runtime 'install-manifest.json'
$manifest = $null
if (Test-Path -LiteralPath $manifestPath) { try { $manifest = Get-Content -Raw -LiteralPath $manifestPath | ConvertFrom-Json } catch { $manifest = $null } }
$rollback = Get-FirewallRollbackDecision $manifest 'uninstall'
$owned = [bool]$rollback.RemoveFirewall
$trayExe = Join-Path $runtime 'bin\hex-relay-tray.exe'
$desktopShortcutPath = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Hex Relay.lnk'
$ownsDesktopShortcut = $false
if (Test-Path -LiteralPath $desktopShortcutPath -PathType Leaf) {
  try { $ws = New-Object -ComObject WScript.Shell; $sc = $ws.CreateShortcut($desktopShortcutPath); if ($sc.TargetPath -ieq $trayExe) { $ownsDesktopShortcut = $true } } catch {}
}
$trayExeExists = Test-Path -LiteralPath $trayExe -PathType Leaf
$trayProcesses = @(Get-Process -Name 'hex-relay-tray' -ErrorAction SilentlyContinue)
$trayWasRunning = $trayProcesses.Count -gt 0
$runPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$run = Get-ItemProperty -Path $runPath -ErrorAction SilentlyContinue
$runEntryPresent = [bool]($run -and $run.PSObject.Properties.Name -contains 'HexRelayTray')
$removalItems = @(Get-UninstallRemovalItems $runtime)
$summary = [ordered]@{
  mode = $(if ($testMode) { 'test-or-dry-run' } else { 'live' })
  runtime = $runtime
  wouldStopTray = $trayWasRunning
  wouldRemoveDesktopShortcut = $ownsDesktopShortcut
  wouldRemoveAutostart = $runEntryPresent
  wouldRemoveOwnedFirewall = $owned
  firewallRollbackReason = $rollback.Reason
  wouldRemove = $removalItems
  wouldPreserve = @('logs')
  purgesDeviceCredentialsAndSecrets = $true
}
if ($testMode) { Write-Output ($summary | ConvertTo-Json -Compress -Depth 4); exit 0 }

# 1. Stop the tray gracefully and verify both the tray and its owned relay exited.
$stoppedTray = $false
if ($trayWasRunning) {
  if (-not $trayExeExists) { throw 'uninstall failed: tray is running but its executable is missing; nothing was deleted' }
  $relayPid = $null
  try {
    $statusResult = Invoke-TrayCommand $trayExe '--status'
    if ($statusResult.ExitCode -eq 0 -and $statusResult.Output -match '\bpid=(\d+)\b') { $relayPid = [int]$Matches[1] }
  } catch { $relayPid = $null }
  $exitResult = Invoke-TrayCommand $trayExe '--exit'
  if ($exitResult.ExitCode -ne 0) { throw 'uninstall failed: could not ask tray to exit; nothing was deleted' }
  $deadline = (Get-Date).AddSeconds(12)
  do {
    Start-Sleep -Milliseconds 250
    $trayOwners = @(Get-Process -Name 'hex-relay-tray' -ErrorAction SilentlyContinue)
    $relayOwner = if ($relayPid) { Get-Process -Id $relayPid -ErrorAction SilentlyContinue } else { $null }
  } while (($trayOwners.Count -gt 0 -or $null -ne $relayOwner) -and (Get-Date) -lt $deadline)
  if ($trayOwners.Count -gt 0) { throw 'uninstall failed: tray did not exit; nothing was deleted' }
  if ($null -ne $relayOwner) { throw 'uninstall failed: relay process did not exit; nothing was deleted' }
  $stoppedTray = $true
}
# 2. Remove only this app's HKCU Run value. HexRelayTray is ours; never touch other values.
if ($runEntryPresent) { Remove-ItemProperty -Path $runPath -Name 'HexRelayTray' -ErrorAction Stop }
if ($trayExeExists) {
  $clearResult = Invoke-TrayCommand $trayExe '--clear-autostart'
  if ($clearResult.ExitCode -ne 0) { throw 'uninstall failed: could not clear tray autostart' }
}

# 3. Remove only the exact installer-owned firewall rule. The adopted external rule is never touched.
if ($owned) {
  $helper = Join-Path $PSScriptRoot 'install-firewall.ps1'
  $p = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $helper, '-Action', 'Remove', '-Port', [string]$rollback.Port) -Verb RunAs -PassThru -Wait
  if ($p.ExitCode -ne 0) { throw 'uninstall failed: elevated firewall removal failed' }
}

# 4. Remove only the desktop shortcut created by our installer.
if ($ownsDesktopShortcut -and (Test-Path -LiteralPath $desktopShortcutPath)) { Remove-Item -LiteralPath $desktopShortcutPath -Force -ErrorAction Stop }

# 5. Purge every app-owned runtime item except logs. No silent cleanup errors.
$failed = @()
foreach ($item in $removalItems) {
  $path = Join-Path $runtime $item
  if (-not (Test-Path -LiteralPath $path)) { continue }
  try { Remove-Item -LiteralPath $path -Recurse -Force -ErrorAction Stop } catch { $failed += ($item + ': ' + $_.Exception.Message) }
}
if ($failed.Count -gt 0) { throw ('uninstall incomplete; remaining items: ' + ($failed -join ' | ')) }
$leftovers = @(Get-ChildItem -LiteralPath $runtime -Force -ErrorAction Stop | Where-Object { $_.Name -ne 'logs' })
if ($leftovers.Count -gt 0) { throw ('uninstall incomplete; unexpected runtime items remain: ' + (($leftovers | ForEach-Object Name) -join ', ')) }
$runAfter = Get-ItemProperty -Path $runPath -ErrorAction SilentlyContinue
if ($runAfter -and $runAfter.PSObject.Properties.Name -contains 'HexRelayTray') { throw 'uninstall incomplete: HexRelayTray autostart remains' }
$logs = Join-Path $runtime 'logs'
Write-Output ([ordered]@{ uninstalled = $true; stoppedTray = $stoppedTray; removedRuntimeItems = $removalItems; removedDesktopShortcut = $ownsDesktopShortcut; preserved = @('logs'); logsPresent = (Test-Path -LiteralPath $logs); firewallRemoved = $owned; externalOrUnknownFirewallUntouched = (-not $owned) } | ConvertTo-Json -Compress -Depth 4)
