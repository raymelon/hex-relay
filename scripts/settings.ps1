param([string]$Root = '', [int]$SetPort = 0)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
$runtime = Get-HexRelayRuntime $Root
$configPath = Join-Path $runtime 'config.json'
$manifestPath = Join-Path $runtime 'install-manifest.json'
if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) { throw 'Hex Relay runtime is not installed: config.json is missing' }

function Read-RawJson([string]$Path) { return (Get-Content -Raw -LiteralPath $Path | ConvertFrom-Json) }
function Write-RawJson([string]$Path, $Value) {
  $tmp = "$Path.tmp.$PID"
  [IO.File]::WriteAllText($tmp, ($Value | ConvertTo-Json -Depth 10), (New-Object Text.UTF8Encoding($false)))
  Move-Item -LiteralPath $tmp -Destination $Path -Force
}
function Test-RelayPort([string]$HostName, [int]$Port) {
  $client = New-Object System.Net.Sockets.TcpClient
  try { $async = $client.BeginConnect($HostName, $Port, $null, $null); if (-not $async.AsyncWaitHandle.WaitOne(300)) { return $false }; $client.EndConnect($async); return $true } catch { return $false } finally { $client.Close() }
}
function Test-PortAvailable([string]$Address, [int]$Port) {
  $listener = $null
  try {
    $listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Parse($Address), $Port)
    $listener.Start(); return $true
  } catch { return $false } finally { if ($null -ne $listener) { $listener.Stop() } }
}
function Set-ManifestFields($Manifest, [hashtable]$Values) {
  foreach ($k in $Values.Keys) { $Manifest | Add-Member -NotePropertyName $k -NotePropertyValue $Values[$k] -Force }
}
function Invoke-FirewallHelper([string]$Action, [int]$Port, [string]$Address) {
  $helper = Join-Path $PSScriptRoot 'install-firewall.ps1'
  $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $helper, '-Action', $Action, '-Port', [string]$Port, '-LocalAddress', $Address)
  $p = Start-Process -FilePath 'powershell.exe' -ArgumentList $argList -Verb RunAs -PassThru -Wait
  return ($p.ExitCode -eq 0)
}

function Set-HexRelayPort([int]$NewPort) {
  $raw = Read-RawJson $configPath
  $oldPort = [int]$raw.listen.port
  $listenHost = [string]$raw.listen.host
  if ($NewPort -lt 1 -or $NewPort -gt 65535) { throw 'Port must be between 1 and 65535.' }
  if ($NewPort -eq $oldPort) { return [pscustomobject]@{ Changed = $false; Port = $oldPort; Url = "https://${listenHost}:${oldPort}"; Message = "Port is already $oldPort." } }
  if (-not (Test-PortAvailable $listenHost $NewPort)) { throw "Port $NewPort is not available on $listenHost. Choose another port." }

  $manifest = $null; if (Test-Path -LiteralPath $manifestPath -PathType Leaf) { $manifest = Read-RawJson $manifestPath }
  $newRuleName = "hex-relay TLS $NewPort (Private)"
  $query = Get-FirewallPortRules -Port $NewPort
  if (-not $query.Available) { throw 'Could not read Windows Firewall rules. Port was not changed.' }
  $privateRules = @($query.Rules | Where-Object { ([string]$_.Profile).Trim() -ieq 'Private' })
  $allRules = @($query.Rules)
  $newAdopted = $false
  if ($privateRules.Count -gt 0) {
    $ours = @($privateRules | Where-Object { $_.OwnedByRelay -eq $true })
    $newAdopted = ($ours.Count -eq 0)
  } elseif ($allRules.Count -gt 0) {
    throw "A non-Private-only firewall rule already covers TCP $NewPort. Change it to Private or remove it before switching ports."
  } else {
    if (-not (Invoke-FirewallHelper 'Create' $NewPort $listenHost)) { throw 'Firewall change was cancelled or failed. Port was not changed.' }
  }

  $oldPortOwned = $false
  if ($null -ne $manifest) {
    $oldRollback = Get-FirewallRollbackDecision $manifest 'uninstall'
    $manifestName = ''; if ($null -ne $manifest.PSObject.Properties['firewallOwnedRule']) { $manifestName = [string]$manifest.firewallOwnedRule }
    if ($oldRollback.Reason -eq 'installer-owned' -and $oldRollback.Port -ne $NewPort -and $manifestName -ne $newRuleName) { $oldPortOwned = $true }
  }

  try {
    $raw.listen.port = $NewPort
    Write-RawJson $configPath $raw
    if ($null -ne $manifest) {
      Set-ManifestFields $manifest @{ firewallOwnedRule = $newRuleName; firewallOwnedPort = $NewPort; firewallAdoptedExternal = $newAdopted; firewallDisposition = $(if ($newAdopted) { 'AdoptExternal' } else { 'OwnedRulePresent' }); configSha256 = (Get-FileSha256 $configPath) }
      Write-RawJson $manifestPath $manifest
    }
  } catch {
    $raw.listen.port = $oldPort; Write-RawJson $configPath $raw
    throw
  }

  if ($oldPortOwned) {
    # Best-effort cleanup of the previous port's installer-owned rule. The new port is already active in config.
    [void](Invoke-FirewallHelper 'Remove' ([int]$oldRollback.Port) $listenHost)
  }

  $trayExe = Join-Path $runtime 'bin\hex-relay-tray.exe'
  $restartMessage = 'Relay is not running; the new port applies on next start.'
  if (Test-Path -LiteralPath $trayExe -PathType Leaf) {
    $before = Invoke-TrayCommand $trayExe '--status'
    if ($before.ExitCode -eq 0) {
      $restart = Invoke-TrayCommand $trayExe '--restart-relay'
      if ($restart.ExitCode -ne 0) { throw 'Port was saved, but relay restart failed. Restart Hex Relay from the tray.' }
      $deadline = (Get-Date).AddSeconds(15); $ready = $false
      do {
        Start-Sleep -Milliseconds 300
        $after = Invoke-TrayCommand $trayExe '--status'
        if ($after.ExitCode -eq 0 -and $after.Output -match ('https?://' + [regex]::Escape($listenHost) + ':' + $NewPort + '\b') -and (Test-RelayPort $listenHost $NewPort)) { $ready = $true; break }
      } while ((Get-Date) -lt $deadline)
      if (-not $ready) { throw "Port $NewPort was saved, but the relay did not report ready on it. Check the tray status and logs." }
      $restartMessage = "Relay restarted on port $NewPort."
    }
  }
  $url = "https://${listenHost}:${NewPort}"
  return [pscustomobject]@{ Changed = $true; Port = $NewPort; Url = $url; Message = ($restartMessage + " Update paired devices to use ${url}/v1 for the OpenAI-compatible Base URL.") }
}

$initial = Read-RawJson $configPath
if ($SetPort -gt 0) {
  $res = Set-HexRelayPort $SetPort
  Write-Output ($res | ConvertTo-Json -Compress)
  exit 0
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
$dark = [Drawing.Color]::FromArgb(13, 23, 40); $panelColor = [Drawing.Color]::FromArgb(23, 38, 59); $mint = [Drawing.Color]::FromArgb(86, 217, 162); $ink = [Drawing.Color]::FromArgb(7, 26, 20); $soft = [Drawing.Color]::FromArgb(183, 201, 220); $gold = [Drawing.Color]::FromArgb(255, 210, 125); $bad = [Drawing.Color]::FromArgb(255, 155, 155)
$form = New-Object Windows.Forms.Form
$form.Text = 'Hex Relay - Settings'; $form.ClientSize = New-Object Drawing.Size(640, 430); $form.StartPosition = 'CenterScreen'; $form.FormBorderStyle = 'FixedDialog'; $form.MaximizeBox = $false; $form.MinimizeBox = $false; $form.BackColor = $dark; $form.ForeColor = [Drawing.Color]::White; $form.Font = New-Object Drawing.Font('Segoe UI', 10); $form.TopMost = $true
$title = New-Object Windows.Forms.Label; $title.Text = 'CONNECTION SETTINGS'; $title.Location = New-Object Drawing.Point(28, 22); $title.AutoSize = $true; $title.Font = New-Object Drawing.Font('Segoe UI', 15, [Drawing.FontStyle]::Bold); $title.ForeColor = $mint
$subtitle = New-Object Windows.Forms.Label; $subtitle.Text = 'Change the host port used by Hex Relay. The client Base URL must use the same port.'; $subtitle.Location = New-Object Drawing.Point(30, 62); $subtitle.Size = New-Object Drawing.Size(580, 26); $subtitle.ForeColor = $soft
$card = New-Object Windows.Forms.Panel; $card.Location = New-Object Drawing.Point(28, 102); $card.Size = New-Object Drawing.Size(584, 176); $card.BackColor = $panelColor
$portLabel = New-Object Windows.Forms.Label; $portLabel.Text = 'Listening port'; $portLabel.Location = New-Object Drawing.Point(22, 18); $portLabel.AutoSize = $true; $portLabel.Font = New-Object Drawing.Font('Segoe UI', 9.5, [Drawing.FontStyle]::Bold)
$portBox = New-Object Windows.Forms.TextBox; $portBox.Text = [string]$initial.listen.port; $portBox.Location = New-Object Drawing.Point(24, 46); $portBox.Size = New-Object Drawing.Size(150, 30); $portBox.Font = New-Object Drawing.Font('Consolas', 12, [Drawing.FontStyle]::Bold); $portBox.BackColor = [Drawing.Color]::FromArgb(7, 20, 34); $portBox.ForeColor = [Drawing.Color]::White; $portBox.BorderStyle = 'FixedSingle'
$urlLabel = New-Object Windows.Forms.Label; $urlLabel.Text = 'Current pairing address'; $urlLabel.Location = New-Object Drawing.Point(22, 90); $urlLabel.AutoSize = $true; $urlLabel.Font = New-Object Drawing.Font('Segoe UI', 9.5, [Drawing.FontStyle]::Bold)
$urlBox = New-Object Windows.Forms.TextBox; $urlBox.Text = ('https://' + [string]$initial.listen.host + ':' + [string]$initial.listen.port + '/pair'); $urlBox.Location = New-Object Drawing.Point(24, 116); $urlBox.Size = New-Object Drawing.Size(532, 30); $urlBox.ReadOnly = $true; $urlBox.Font = New-Object Drawing.Font('Consolas', 11, [Drawing.FontStyle]::Bold); $urlBox.BackColor = [Drawing.Color]::FromArgb(7, 20, 34); $urlBox.ForeColor = $mint; $urlBox.BorderStyle = 'FixedSingle'
$card.Controls.AddRange(@($portLabel, $portBox, $urlLabel, $urlBox))
$note = New-Object Windows.Forms.Label; $note.Text = 'Saving may ask for administrator approval to add the required Private firewall rule. Existing external rules are never removed.'; $note.Location = New-Object Drawing.Point(30, 292); $note.Size = New-Object Drawing.Size(580, 40); $note.ForeColor = $soft; $note.Font = New-Object Drawing.Font('Segoe UI', 9)
$status = New-Object Windows.Forms.Label; $status.Text = 'Ready.'; $status.Location = New-Object Drawing.Point(30, 342); $status.Size = New-Object Drawing.Size(580, 38); $status.ForeColor = $soft; $status.Font = New-Object Drawing.Font('Segoe UI', 9.5, [Drawing.FontStyle]::Bold)
$saveBtn = New-Object Windows.Forms.Button; $saveBtn.Text = 'Save'; $saveBtn.Location = New-Object Drawing.Point(28, 382); $saveBtn.Size = New-Object Drawing.Size(132, 36); $saveBtn.FlatStyle = 'Flat'; $saveBtn.BackColor = $mint; $saveBtn.ForeColor = $ink; $saveBtn.Font = New-Object Drawing.Font('Segoe UI', 10, [Drawing.FontStyle]::Bold)
$closeBtn = New-Object Windows.Forms.Button; $closeBtn.Text = 'Close'; $closeBtn.Location = New-Object Drawing.Point(484, 382); $closeBtn.Size = New-Object Drawing.Size(128, 36); $closeBtn.FlatStyle = 'Flat'; $closeBtn.BackColor = [Drawing.Color]::FromArgb(36, 66, 95); $closeBtn.ForeColor = [Drawing.Color]::White
$form.Controls.AddRange(@($title, $subtitle, $card, $note, $status, $saveBtn, $closeBtn))
$saveBtn.Add_Click({
  $parsed = 0
  if (-not [int]::TryParse($portBox.Text.Trim(), [ref]$parsed) -or $parsed -lt 1 -or $parsed -gt 65535) { $status.ForeColor = $bad; $status.Text = 'Enter a port from 1 to 65535.'; return }
  $saveBtn.Enabled = $false; $closeBtn.Enabled = $false; $status.ForeColor = $gold; $status.Text = 'Applying port change...'; [Windows.Forms.Application]::DoEvents()
  try {
    $result = Set-HexRelayPort $parsed
    $status.ForeColor = $mint; $status.Text = $result.Message
    $urlBox.Text = $result.Url + '/pair'
    $portBox.Text = [string]$result.Port
  } catch { $status.ForeColor = $bad; $status.Text = $_.Exception.Message }
  finally { $saveBtn.Enabled = $true; $closeBtn.Enabled = $true }
})
$closeBtn.Add_Click({ $form.Close() })
[Windows.Forms.Application]::Run($form)
