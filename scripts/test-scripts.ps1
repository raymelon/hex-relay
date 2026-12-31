$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
$script:assertionCount = 0
function Assert-Equal($Name, $Actual, $Expected) { $script:assertionCount += 1; if ($Actual -ne $Expected) { throw "assertion failed: $Name expected=[$Expected] actual=[$Actual]" } }
$externalPrivate = @([pscustomobject]@{ Name='UserRule'; DisplayName='User Private 7443'; Profile='Private'; OwnedByRelay=$false })
$d = Get-FirewallAdoptionDecision $externalPrivate
Assert-Equal 'external-private-disposition' $d.Disposition 'AdoptExternal'
$manifestAdopted = [pscustomobject]@{ firewallOwnedRule='hex-relay TLS 7443 (Private)'; firewallAdoptedExternal=$true }
Assert-Equal 'adopted-not-removed' (Get-FirewallRollbackDecision $manifestAdopted 'uninstall').RemoveFirewall $false
Assert-Equal 'adopted-reason' (Get-FirewallRollbackDecision $manifestAdopted 'rollback').Reason 'adopted-external'
$ownedRule = @([pscustomobject]@{ Name='hex-relay TLS 7443 (Private)'; DisplayName='hex-relay TLS 7443 (Private)'; Profile='Private'; OwnedByRelay=$true })
Assert-Equal 'owned-disposition' (Get-FirewallAdoptionDecision $ownedRule).Disposition 'OwnedRulePresent'
$manifestOwned = [pscustomobject]@{ firewallOwnedRule='hex-relay TLS 7443 (Private)'; firewallAdoptedExternal=$false }
Assert-Equal 'owned-removed-uninstall' (Get-FirewallRollbackDecision $manifestOwned 'uninstall').RemoveFirewall $true
Assert-Equal 'owned-removed-rollback' (Get-FirewallRollbackDecision $manifestOwned 'rollback').RemoveFirewall $true
Assert-Equal 'missing-manifest-no-removal' (Get-FirewallRollbackDecision $null 'uninstall').RemoveFirewall $false
$manifestUnknown = [pscustomobject]@{ firewallOwnedRule='hex-relay TLS 7443 (Private)' }
Assert-Equal 'unknown-ownership-no-removal' (Get-FirewallRollbackDecision $manifestUnknown 'rollback').RemoveFirewall $false
$broad = @([pscustomobject]@{ Name='Broad'; DisplayName='Broad 7443'; Profile='Public, Private'; OwnedByRelay=$false })
Assert-Equal 'broad-not-adopted' (Get-FirewallAdoptionDecision $broad).Disposition 'UnsafeBroad'
Assert-Equal 'no-rules-create-owned' (Get-FirewallAdoptionDecision @()).Disposition 'CreateOwned'
Assert-Equal 'query-unavailable-unknown' (Get-FirewallAdoptionDecision $null).Disposition 'Unknown'
# Custom port names are parameterized, and rollback parses the manifest rule instead of assuming 7443.
$customDecision = Get-FirewallAdoptionDecision @([pscustomobject]@{ Name='hex-relay TLS 9443 (Private)'; DisplayName='hex-relay TLS 9443 (Private)'; Profile='Private'; OwnedByRelay=$true }) -Port 9443
Assert-Equal 'custom-port-owned-disposition' $customDecision.Disposition 'OwnedRulePresent'
Assert-Equal 'custom-port-owned-name' $customDecision.RuleName 'hex-relay TLS 9443 (Private)'
$manifestCustom = [pscustomobject]@{ firewallOwnedRule='hex-relay TLS 9443 (Private)'; firewallAdoptedExternal=$false }
$customRollback = Get-FirewallRollbackDecision $manifestCustom 'uninstall'
Assert-Equal 'custom-port-owned-removed' $customRollback.RemoveFirewall $true
Assert-Equal 'custom-port-rollback-port' $customRollback.Port 9443
$manifestBadName = [pscustomobject]@{ firewallOwnedRule='someone else rule'; firewallAdoptedExternal=$false }
Assert-Equal 'unrecognized-firewall-name-not-removed' (Get-FirewallRollbackDecision $manifestBadName 'uninstall').RemoveFirewall $false
$fwCreateDry = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'install-firewall.ps1') -Action Create -Port 9443 -LocalAddress '192.0.2.10' -DryRun
Assert-Equal 'firewall-create-dryrun-uses-explicit-address' (($fwCreateDry -join ' ') -match 'action=Create .*port=9443 local=192\.0\.2\.10') $true
$fwRemoveDry = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'install-firewall.ps1') -Action Remove -Port 9443 -DryRun
Assert-Equal 'firewall-remove-dryrun-needs-no-address' (($fwRemoveDry -join ' ') -match 'action=Remove .*port=9443 local= ') $true
# Uninstall inventory: only logs is preserved; credentials, TLS, backups, binaries and state are removed.
$fixture = Join-Path ([IO.Path]::GetTempPath()) ('hex-relay-uninstall-test-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $fixture | Out-Null
try {
  foreach ($d in 'logs','backups','tls','tts','bin') { New-Item -ItemType Directory -Path (Join-Path $fixture $d) | Out-Null }
  foreach ($f in 'logs\tray.log','backups\install-old\config.json','tls\server.key','tls\server.crt','tts\known-phrase.wav','bin\hex-relay-tray.exe','config.json','surface-device-token.txt','tray-settings.json','tray-preferences.json','install-manifest.json','relay.pid') { $fp = Join-Path $fixture $f; New-Item -ItemType Directory -Force -Path (Split-Path -Parent $fp) | Out-Null; Set-Content -LiteralPath $fp -Value 'fixture' }
  $items = @(Get-UninstallRemovalItems $fixture)
  Assert-Equal 'logs-preserved' ($items -contains 'logs') $false
  foreach ($mustRemove in 'backups','tls','tts','bin','config.json','surface-device-token.txt','tray-settings.json','tray-preferences.json','install-manifest.json','relay.pid') { Assert-Equal ('inventory-removes-' + $mustRemove) ($items -contains $mustRemove) $true }
  # Dry-run must not alter the fixture.
  $dryOut = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'uninstall.ps1') -DryRun -Root $fixture
  Assert-Equal 'dryrun-exit-zero' $LASTEXITCODE 0
  $drySummary = $dryOut | ConvertFrom-Json
  Assert-Equal 'dryrun-mode' $drySummary.mode 'test-or-dry-run'
  Assert-Equal 'dryrun-preserves-only-logs' (($drySummary.wouldPreserve -join ',') -eq 'logs') $true
  Assert-Equal 'dryrun-reports-removal' (($drySummary.wouldRemove -contains 'config.json') -and ($drySummary.wouldRemove -contains 'surface-device-token.txt') -and ($drySummary.wouldRemove -contains 'bin')) $true
  Assert-Equal 'dryrun-preserves-token-verbatim' ((Get-Content -Raw -LiteralPath (Join-Path $fixture 'surface-device-token.txt')).Trim()) 'fixture'
  Assert-Equal 'dryrun-preserves-logs-verbatim' ((Get-Content -Raw -LiteralPath (Join-Path $fixture 'logs\tray.log')).Trim()) 'fixture'
  Assert-Equal 'dryrun-does-not-delete-token' (Test-Path -LiteralPath (Join-Path $fixture 'surface-device-token.txt')) $true
  Assert-Equal 'dryrun-does-not-delete-logs' (Test-Path -LiteralPath (Join-Path $fixture 'logs\tray.log')) $true
} finally { Remove-Item -LiteralPath $fixture -Recurse -Force -ErrorAction SilentlyContinue }
# Fresh install dry-run must validate inputs without creating config, TLS or token.
$fresh = Join-Path ([IO.Path]::GetTempPath()) ('hex-relay-fresh-test-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $fresh | Out-Null
try {
  $freshOut = (& powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'install.ps1') -DryRun -Root $fresh -ListenHost '192.0.2.10' -HexDiscoveryFile 'dummy-discovery.json') | ConvertFrom-Json
  Assert-Equal 'fresh-dryrun-exit-zero' $LASTEXITCODE 0
  Assert-Equal 'fresh-dryrun-mode' $freshOut.mode 'test-or-dry-run'
  Assert-Equal 'fresh-dryrun-no-token' $freshOut.wouldCreateToken $false
  Assert-Equal 'fresh-dryrun-enables-pairing' $freshOut.wouldEnablePairing $true
  Assert-Equal 'fresh-dryrun-writes-nothing' @(Get-ChildItem -LiteralPath $fresh -Force).Count 0
  $missingOutput = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'install.ps1') -DryRun -Root $fresh 2>&1
  Assert-Equal 'fresh-dryrun-requires-host-settings' ($LASTEXITCODE -ne 0) $true
  $badHostOutput = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'install.ps1') -DryRun -Root $fresh -ListenHost 'not-an-ip' -HexDiscoveryFile 'dummy-discovery.json' 2>&1
  Assert-Equal 'fresh-dryrun-rejects-non-ip-host' ($LASTEXITCODE -ne 0) $true
  $badPortOutput = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'install.ps1') -DryRun -Root $fresh -ListenHost '192.0.2.10' -HexDiscoveryFile 'dummy-discovery.json' -ListenPort 70000 2>&1
  Assert-Equal 'fresh-dryrun-rejects-bad-port' ($LASTEXITCODE -ne 0) $true
  Assert-Equal 'fresh-dryrun-invalid-inputs-write-nothing' @(Get-ChildItem -LiteralPath $fresh -Force).Count 0
} finally { Remove-Item -LiteralPath $fresh -Recurse -Force -ErrorAction SilentlyContinue }
# A pairing-mode runtime has no legacy raw token file and must still pass installer preflight.
$pairing = Join-Path ([IO.Path]::GetTempPath()) ('hex-relay-pairing-test-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path (Join-Path $pairing 'tls') -Force | Out-Null
try {
  Set-Content -LiteralPath (Join-Path $pairing 'tls\server.crt') -Value 'fixture-cert'
  Set-Content -LiteralPath (Join-Path $pairing 'tls\server.key') -Value 'fixture-key'
  Set-Content -LiteralPath (Join-Path $pairing 'config.json') -Value '{"listen":{"host":"192.0.2.10","port":7443},"tls":{"certFile":"tls/server.crt","keyFile":"tls/server.key"},"hexDiscoveryFile":"discovery.json","devices":[],"pairing":{"enabled":true},"allowedModels":["parakeet_unified_en"]}'
  $pairOut = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'install.ps1') -DryRun -Root $pairing
  Assert-Equal 'pairing-preflight-exit-zero' $LASTEXITCODE 0
  $pairSummary = $pairOut | ConvertFrom-Json
  Assert-Equal 'pairing-preflight-enabled' $pairSummary.pairingEnabled $true
  Assert-Equal 'pairing-preflight-not-fresh' $pairSummary.freshProvisionPendingPairing $false
  Assert-Equal 'pairing-preflight-no-legacy-token-needed' $pairSummary.tokenHashValid $null
} finally { Remove-Item -LiteralPath $pairing -Recurse -Force -ErrorAction SilentlyContinue }
Write-Output "script_logic_tests_passed=true cases=$script:assertionCount"  
