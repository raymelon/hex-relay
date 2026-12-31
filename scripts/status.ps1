param([switch]$DryRun, [string]$Root = '')
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
$runtime = Get-HexRelayRuntime $Root
$result = [ordered]@{ app = "Hex Relay - Unofficial/custom app for OpenCode Hex Dictation for remote transcription"; runtime = $runtime; configValid = $false; tlsFilesPresent = $false; tokenHashValid = $false; pairingEnabled = $false; pairedDevices = 0; trayBinaryPresent = $false; firewallPrivatePort = $false; firewallPort = 7443; firewallRules = @(); autostartValue = $null; startupApprovedDisabled = $false; trayStatus = $null }
try {
  $rt = Get-RelayRuntimeConfig $runtime
  $result.configValid = $true; $result.tlsFilesPresent = $true; $result.firewallPort = [int]$rt.Config.listen.port
  $pairingProperty = $rt.Config.PSObject.Properties['pairing']
  $result.pairingEnabled = ($null -ne $pairingProperty -and $null -ne $pairingProperty.Value -and $null -ne $pairingProperty.Value.PSObject.Properties['enabled'] -and $pairingProperty.Value.enabled -eq $true)
  if ($result.pairingEnabled) {
    $result.pairedDevices = @($rt.Config.devices | Where-Object { $_.enabled -eq $true }).Count
    $result.tokenHashValid = $null
  } else {
    $result.tokenHashValid = Test-DeviceTokenHash $runtime $rt.Config
  }
} catch { $result.configError = $_.Exception.Message }
$trayExe = Join-Path $runtime 'bin\hex-relay-tray.exe'; $result.trayBinaryPresent = Test-Path -LiteralPath $trayExe -PathType Leaf
try { $firewallQuery = Get-FirewallPortRules -Port ([int]$result.firewallPort); $result.firewallQueryAvailable = $firewallQuery.Available; if (-not $firewallQuery.Available) { $result.firewallPrivatePort = $null } else { $rules = @($firewallQuery.Rules); $result.firewallRules = @($rules | ForEach-Object { [ordered]@{ name = $_.Name; displayName = $_.DisplayName; profile = $_.Profile; localAddress = $_.LocalAddress; ownedByRelay = $_.OwnedByRelay } }); $result.firewallPrivatePort = Test-HasPrivateOnlyPortRule -Port ([int]$result.firewallPort) } } catch { $result.firewallError = 'firewall query unavailable' }
try { $run = Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'HexRelayTray' -ErrorAction SilentlyContinue; if ($run) { $result.autostartValue = [string]$run.HexRelayTray } } catch {}
try { $approved = Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run' -Name 'HexRelayTray' -ErrorAction SilentlyContinue; if ($approved -and $approved.HexRelayTray -and $approved.HexRelayTray.Length -ge 4) { $result.startupApprovedDisabled = (($approved.HexRelayTray[0] -band 1) -ne 0) } } catch {}
if ($result.trayBinaryPresent -and -not $DryRun) {
  try {
    $trayResult = Invoke-TrayCommand $trayExe '--status'
    if ($trayResult.ExitCode -eq 0 -and $trayResult.Output) { $result.trayStatus = $trayResult.Output }
  } catch {}
}
Write-Output ($result | ConvertTo-Json -Depth 5)
if ($DryRun) { exit 0 }
$credentialReady = if ($result.pairingEnabled) { $result.pairedDevices -ge 1 } else { [bool]$result.tokenHashValid }
$healthy = $result.configValid -and $result.tlsFilesPresent -and $credentialReady -and $result.trayBinaryPresent -and ($result.firewallPrivatePort -ne $false)
if ($healthy) { exit 0 } else { exit 1 }




