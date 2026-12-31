Set-StrictMode -Version Latest
function Get-HexRelayRuntime([string]$Root) {
  $projectRoot = Split-Path -Parent $PSScriptRoot
  if ([string]::IsNullOrWhiteSpace($Root)) { return (Join-Path $projectRoot '.runtime') }
  return $Root
}
function Get-FileSha256([string]$Path) { if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }; return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() }
function Write-AtomicText([string]$Path, [string]$Text) {
  $parent = Split-Path -Parent $Path; if ($parent -and -not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
  $tmp = "$Path.tmp.$PID"; [IO.File]::WriteAllText($tmp, $Text, (New-Object Text.UTF8Encoding($false))); Move-Item -LiteralPath $tmp -Destination $Path -Force
}
function Invoke-TrayCommand([string]$TrayExe, [string]$Argument) {
  # Tray CLI is a GUI-subsystem executable. Start-Process -Wait gives reliable completion, exit code and captured stdout.
  $outFile = Join-Path $env:TEMP ("hex-relay-tray-cli-" + $PID + "-" + [guid]::NewGuid().ToString('N') + ".txt")
  try {
    $process = Start-Process -FilePath $TrayExe -ArgumentList @($Argument) -RedirectStandardOutput $outFile -PassThru -Wait -WindowStyle Hidden
    $text = if (Test-Path -LiteralPath $outFile) { (Get-Content -Raw -LiteralPath $outFile).Trim() } else { '' }
    return [pscustomobject]@{ ExitCode = $process.ExitCode; Output = $text }
  } finally {
    if (Test-Path -LiteralPath $outFile) { Remove-Item -LiteralPath $outFile -Force -ErrorAction SilentlyContinue }
  }
}
function Get-RelayRuntimeConfig([string]$RuntimeDir) {
  $configPath = Join-Path $RuntimeDir 'config.json'; if (-not (Test-Path -LiteralPath $configPath)) { throw 'runtime config missing' }
  $cfg = Get-Content -Raw -LiteralPath $configPath | ConvertFrom-Json
  if (-not $cfg.listen -or -not $cfg.listen.host -or [int]$cfg.listen.port -lt 1 -or [int]$cfg.listen.port -gt 65535) { throw 'invalid listen config' }
  if (-not $cfg.tls -or -not $cfg.tls.certFile -or -not $cfg.tls.keyFile) { throw 'TLS config required' }
  $cert = if ([IO.Path]::IsPathRooted($cfg.tls.certFile)) { $cfg.tls.certFile } else { Join-Path $RuntimeDir $cfg.tls.certFile }
  $key = if ([IO.Path]::IsPathRooted($cfg.tls.keyFile)) { $cfg.tls.keyFile } else { Join-Path $RuntimeDir $cfg.tls.keyFile }
  if (-not (Test-Path -LiteralPath $cert -PathType Leaf) -or -not (Test-Path -LiteralPath $key -PathType Leaf)) { throw 'TLS cert/key missing' }
  return [pscustomobject]@{ Config = $cfg; ConfigPath = $configPath; CertPath = $cert; KeyPath = $key }
}
function Test-DeviceTokenHash([string]$RuntimeDir, $Config) {
  $tokenPath = Join-Path $RuntimeDir 'surface-device-token.txt'; if (-not (Test-Path -LiteralPath $tokenPath -PathType Leaf)) { return $false }
  $token = (Get-Content -Raw -LiteralPath $tokenPath).Trim(); if ([string]::IsNullOrEmpty($token)) { return $false }
  $bytes = [Text.Encoding]::UTF8.GetBytes($token); $sha = [Security.Cryptography.SHA256]::Create(); $hash = ([BitConverter]::ToString($sha.ComputeHash($bytes))).Replace("-","").ToLowerInvariant()
  $device = @($Config.devices | Where-Object { $_.id -eq 'surface' -and $_.enabled -eq $true } | Select-Object -First 1)
  return ($device.Count -eq 1 -and $device[0].tokenSha256.ToLowerInvariant() -eq $hash)
}
function Get-FirewallPortRules([int]$Port = 7443) {
  # Normal-user read through the Windows Firewall COM API. The NetSecurity port-filter cmdlets can deny access.
  try {
    $policy = New-Object -ComObject HNetCfg.FwPolicy2
    $comRules = @($policy.Rules)
  } catch {
    return [pscustomobject]@{ Available = $false; Rules = @() }
  }
  $ownedName = "hex-relay TLS $Port (Private)"
  $result = @()
  foreach ($rule in $comRules) {
    try {
      if ([int]$rule.Protocol -ne 6 -or [int]$rule.Direction -ne 1 -or [int]$rule.Action -ne 1 -or -not [bool]$rule.Enabled) { continue }
      $ports = [string]$rule.LocalPorts
      if ([string]::IsNullOrWhiteSpace($ports)) { continue }
      $matchesPort = $false
      foreach ($part in ($ports -split ',')) {
        $trimmed = $part.Trim()
        if ($trimmed -eq [string]$Port) { $matchesPort = $true; break }
        if ($trimmed -match '^(\d+)-(\d+)$' -and [int]$Matches[1] -le $Port -and [int]$Matches[2] -ge $Port) { $matchesPort = $true; break }
      }
      if (-not $matchesPort) { continue }
      $profileValue = [int]$rule.Profiles
      $profileText = switch ($profileValue) { 1 { 'Domain' } 2 { 'Private' } 4 { 'Public' } 6 { 'Domain, Private' } 10 { 'Domain, Public' } 12 { 'Private, Public' } 14 { 'Domain, Private, Public' } default { [string]$profileValue } }
      $name = [string]$rule.Name
      $result += [pscustomobject]@{ Name = $name; DisplayName = $name; Profile = $profileText; LocalAddress = [string]$rule.LocalAddresses; RemoteAddress = [string]$rule.RemoteAddresses; OwnedByRelay = ($name -eq $ownedName) }
    } catch { continue }
  }
  return [pscustomobject]@{ Available = $true; Rules = @($result) }
}
function Test-HasPrivateOnlyPortRule([int]$Port = 7443) {
  $query = Get-FirewallPortRules -Port $Port
  if (-not $query.Available) { return $null }
  foreach ($r in $query.Rules) { if ($r.Profile -ieq 'Private') { return $true } }
  return $false
}




function Get-FirewallAdoptionDecision($Rules, [int]$Port = 7443) {
  $ruleName = "hex-relay TLS $Port (Private)"
  if ($null -eq $Rules) { return [pscustomobject]@{ Disposition = 'Unknown'; RemoveOnUninstall = $false; RuleName = $ruleName } }
  $list = @($Rules)
  $isOwned = { param($r) $ownedProp = $r.PSObject.Properties['OwnedByRelay']; if ($null -ne $ownedProp -and [bool]$ownedProp.Value -eq $true) { return $true }; $nameProp = $r.PSObject.Properties['Name']; $dispProp = $r.PSObject.Properties['DisplayName']; return (($nameProp -and [string]$nameProp.Value -eq $ruleName) -or ($dispProp -and [string]$dispProp.Value -eq $ruleName)) }
  $privateOnly = @($list | Where-Object { ([string]$_.Profile).Trim() -ieq 'Private' })
  foreach ($r in $privateOnly) { if (& $isOwned $r) { return [pscustomobject]@{ Disposition = 'OwnedRulePresent'; RemoveOnUninstall = $true; RuleName = $ruleName } } }
  if ($privateOnly.Count -gt 0) { return [pscustomobject]@{ Disposition = 'AdoptExternal'; RemoveOnUninstall = $false; RuleName = $ruleName } }
  if ($list.Count -gt 0) { return [pscustomobject]@{ Disposition = 'UnsafeBroad'; RemoveOnUninstall = $false; RuleName = $ruleName } }
  return [pscustomobject]@{ Disposition = 'CreateOwned'; RemoveOnUninstall = $false; RuleName = $ruleName }
}

function Get-FirewallRollbackDecision($Manifest, [string]$Action = 'uninstall') {
  # Only remove the exact installer-owned rule. External/adopted or unknown ownership is never removed.
  if ($null -eq $Manifest) { return [pscustomobject]@{ RemoveFirewall = $false; Reason = 'no-manifest'; Port = $null; RuleName = $null } }
  $nameProp = $Manifest.PSObject.Properties['firewallOwnedRule']
  $ruleName = if ($null -ne $nameProp) { [string]$nameProp.Value } else { '' }
  if ($ruleName -notmatch '^hex-relay TLS (\d{1,5}) \(Private\)$') { return [pscustomobject]@{ RemoveFirewall = $false; Reason = 'rule-not-owned'; Port = $null; RuleName = $ruleName } }
  $rulePort = [int]$Matches[1]
  if ($rulePort -lt 1 -or $rulePort -gt 65535) { return [pscustomobject]@{ RemoveFirewall = $false; Reason = 'rule-not-owned'; Port = $null; RuleName = $ruleName } }
  $adoptedProp = $Manifest.PSObject.Properties['firewallAdoptedExternal']
  if ($null -eq $adoptedProp) { return [pscustomobject]@{ RemoveFirewall = $false; Reason = 'ownership-unknown'; Port = $rulePort; RuleName = $ruleName } }
  if ([bool]$adoptedProp.Value) { return [pscustomobject]@{ RemoveFirewall = $false; Reason = 'adopted-external'; Port = $rulePort; RuleName = $ruleName } }
  if ($Action -eq 'uninstall' -or $Action -eq 'rollback') { return [pscustomobject]@{ RemoveFirewall = $true; Reason = 'installer-owned'; Port = $rulePort; RuleName = $ruleName } }
  return [pscustomobject]@{ RemoveFirewall = $false; Reason = 'unknown-action'; Port = $rulePort; RuleName = $ruleName }
}

function Get-UninstallRemovalItems([string]$RuntimeDir) {
  # Everything the app owns is purged except logs. Never return the logs directory itself.
  if (-not (Test-Path -LiteralPath $RuntimeDir -PathType Container)) { return @() }
  return @(Get-ChildItem -LiteralPath $RuntimeDir -Force | Where-Object { $_.Name -ne 'logs' } | ForEach-Object { $_.Name } | Sort-Object)
}
