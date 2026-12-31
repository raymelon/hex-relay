param([ValidateSet('Create','Remove')][string]$Action = 'Create', [int]$Port = 7443, [string]$LocalAddress = '', [switch]$DryRun)
$ErrorActionPreference = 'Stop'
$ruleName = "hex-relay TLS $Port (Private)"
$elevated = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if ($DryRun) { Write-Output ("dry_run action=$Action rule=$ruleName port=$Port local=$LocalAddress elevated=$elevated"); exit 0 }
if (-not $elevated) { throw 'install-firewall.ps1 requires elevation (UAC helper only)' }
if ($Port -lt 1 -or $Port -gt 65535) { throw 'invalid firewall port' }
if ($Action -eq 'Create' -and -not ($LocalAddress -match '^\d{1,3}(\.\d{1,3}){3}$')) { throw 'Create requires a valid LocalAddress' }
$existing = @(Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue)
if ($Action -eq 'Create') {
  if ($existing.Count -gt 0) { Write-Output 'firewall_rule_present=true'; exit 0 }
  New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Action Allow -Protocol TCP -LocalPort $Port -LocalAddress $LocalAddress -RemoteAddress LocalSubnet -Profile Private -Description 'hex-relay local TLS endpoint' | Out-Null
  Write-Output 'firewall_rule_created=true'
} else {
  if ($existing.Count -eq 0) { Write-Output 'firewall_rule_present=false'; exit 0 }
  $existing | Remove-NetFirewallRule
  Write-Output 'firewall_rule_removed=true'
}
