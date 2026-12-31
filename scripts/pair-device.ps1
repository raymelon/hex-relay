param([string]$Root = '', [int]$LifetimeSeconds = 600, [ValidateSet('', 'allow', 'deny')][string]$TestDecision = '')
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
$runtime = Get-HexRelayRuntime $Root
if (-not (Test-Path -LiteralPath $runtime -PathType Container)) { throw 'Hex Relay runtime is not installed' }
$configPath = Join-Path $runtime 'config.json'
if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) { throw 'Hex Relay runtime is not installed: config.json is missing' }
$config = Get-Content -Raw -LiteralPath $configPath | ConvertFrom-Json
$pairingProperty = $config.PSObject.Properties['pairing']
if ($null -eq $pairingProperty -or $null -eq $pairingProperty.Value -or $pairingProperty.Value.enabled -ne $true) { throw 'Pairing is not enabled in this runtime config' }
if ($LifetimeSeconds -lt 30 -or $LifetimeSeconds -gt 600) { throw 'LifetimeSeconds must be between 30 and 600' }
$listenHost = [string]$config.listen.host
$listenPort = [int]$config.listen.port
$displayHost = if ($listenHost -eq '0.0.0.0' -or $listenHost -eq '::') { '<host>' } else { $listenHost }
$pairUrl = 'https://{0}:{1}/pair' -f $displayHost, $listenPort
$alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
$files = @{ state = Join-Path $runtime 'pairing-state.json'; pending = Join-Path $runtime 'pairing-pending.json'; decision = Join-Path $runtime 'pairing-decision.json'; result = Join-Path $runtime 'pairing-result.json' }

function Write-JsonFile([string]$Path, $Value) {
  $tmp = "$Path.tmp.$PID"
  [IO.File]::WriteAllText($tmp, ($Value | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding($false)))
  Move-Item -LiteralPath $tmp -Destination $Path -Force
}
function Reset-HandshakeFiles {
  foreach ($k in 'state', 'pending', 'decision', 'result') { if (Test-Path -LiteralPath $files[$k]) { Remove-Item -LiteralPath $files[$k] -Force -ErrorAction SilentlyContinue } }
}
function New-PairingCode {
  $bytes = New-Object byte[] 6
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  $raw = -join ($bytes | ForEach-Object { $alphabet[$_ % $alphabet.Length] })
  $sha = [Security.Cryptography.SHA256]::Create()
  try { $hash = ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::ASCII.GetBytes($raw)))).Replace('-', '').ToLowerInvariant() } finally { $sha.Dispose() }
  return [pscustomobject]@{ Code = ($raw.Substring(0, 3) + '-' + $raw.Substring(3, 3)); Hash = $hash }
}
function Now-Ms { return [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }

# Headless driver used only by automated tests. Normal tray launches use the GUI below.
if ($TestDecision -ne '') {
  try {
    while ($true) {
      Reset-HandshakeFiles
      $pair = New-PairingCode
      $nowMs = Now-Ms; $expiresAt = $nowMs + ($LifetimeSeconds * 1000)
      Write-JsonFile $files.state ([ordered]@{ codeHash = $pair.Hash; expiresAt = $expiresAt; createdAt = $nowMs })
      Write-Output ('Pairing code: ' + $pair.Code)
      Write-Output ('Pairing URL: ' + $pairUrl)
      $decisionId = $null
      while ((Now-Ms) -lt $expiresAt) {
        if (Test-Path -LiteralPath $files.pending) {
          $pending = $null; try { $pending = Get-Content -Raw -LiteralPath $files.pending | ConvertFrom-Json } catch { Start-Sleep -Milliseconds 50; continue }
          if ($pending -and $pending.requestId) {
            $decisionId = [string]$pending.requestId
            Write-JsonFile $files.decision ([ordered]@{ requestId = $decisionId; allow = ($TestDecision -eq 'allow'); decidedAt = (Now-Ms) })
            break
          }
        }
        Start-Sleep -Milliseconds 50
      }
      if (-not $decisionId) { continue }
      $deadline = (Now-Ms) + 15000
      while ((Now-Ms) -lt $deadline) {
        if (Test-Path -LiteralPath $files.result) {
          $result = $null; try { $result = Get-Content -Raw -LiteralPath $files.result | ConvertFrom-Json } catch { Start-Sleep -Milliseconds 50; continue }
          if ($result -and $result.requestId -eq $decisionId) {
            if ($result.ok) { Write-Output ('Paired: ' + $result.name); exit 0 }
            Write-Output 'Pairing was denied.'; exit 1
          }
        }
        Start-Sleep -Milliseconds 50
      }
    }
  } finally { Reset-HandshakeFiles }
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
$dark = [Drawing.Color]::FromArgb(13, 23, 40); $panelColor = [Drawing.Color]::FromArgb(23, 38, 59); $mint = [Drawing.Color]::FromArgb(86, 217, 162); $ink = [Drawing.Color]::FromArgb(7, 26, 20); $gold = [Drawing.Color]::FromArgb(255, 210, 125); $soft = [Drawing.Color]::FromArgb(183, 201, 220)
$form = New-Object Windows.Forms.Form
$form.Text = 'Hex Relay - Pair a Device'; $form.ClientSize = New-Object Drawing.Size(590, 555); $form.StartPosition = 'CenterScreen'; $form.FormBorderStyle = 'FixedDialog'; $form.MaximizeBox = $false; $form.MinimizeBox = $false; $form.BackColor = $dark; $form.ForeColor = [Drawing.Color]::White; $form.Font = New-Object Drawing.Font('Segoe UI', 10); $form.TopMost = $true

function New-Label([string]$Text, [int]$X, [int]$Y, [int]$W, [int]$H, [single]$Size = 10, [Drawing.FontStyle]$Style = [Drawing.FontStyle]::Regular, $Color = $soft) {
  $l = New-Object Windows.Forms.Label; $l.Text = $Text; $l.Location = New-Object Drawing.Point($X, $Y); $l.Size = New-Object Drawing.Size($W, $H); $l.Font = New-Object Drawing.Font('Segoe UI', $Size, $Style); $l.ForeColor = $Color; $l.BackColor = [Drawing.Color]::Transparent; return $l
}
$titleLabel = New-Label 'HEX RELAY' 32 22 520 30 15 ([Drawing.FontStyle]::Bold) $mint
$subLabel = New-Label 'Pair a device on your local network' 32 53 520 24 10.5 ([Drawing.FontStyle]::Regular) $soft
$codeCaption = New-Label 'PAIRING CODE' 32 95 520 20 9 ([Drawing.FontStyle]::Bold) $soft
$codeLabel = New-Label '--- ---' 28 112 530 88 46 ([Drawing.FontStyle]::Bold) $gold
$codeLabel.Font = New-Object Drawing.Font('Consolas', 46, [Drawing.FontStyle]::Bold)
$expiryLabel = New-Label '' 32 205 520 24 10 ([Drawing.FontStyle]::Regular) $soft

$approvalPanel = New-Object Windows.Forms.Panel; $approvalPanel.Location = New-Object Drawing.Point(28, 242); $approvalPanel.Size = New-Object Drawing.Size(532, 112); $approvalPanel.BackColor = $panelColor; $approvalPanel.Visible = $false
$promptLabel = New-Label '' 18 14 496 44 11.5 ([Drawing.FontStyle]::Bold) $gold; $promptLabel.Parent = $approvalPanel
$allowBtn = New-Object Windows.Forms.Button; $allowBtn.Text = 'Allow'; $allowBtn.Location = New-Object Drawing.Point(244, 64); $allowBtn.Size = New-Object Drawing.Size(132, 36); $allowBtn.FlatStyle = 'Flat'; $allowBtn.BackColor = $mint; $allowBtn.ForeColor = $ink; $allowBtn.Font = New-Object Drawing.Font('Segoe UI', 10, [Drawing.FontStyle]::Bold); $allowBtn.Parent = $approvalPanel
$denyBtn = New-Object Windows.Forms.Button; $denyBtn.Text = 'Deny'; $denyBtn.Location = New-Object Drawing.Point(386, 64); $denyBtn.Size = New-Object Drawing.Size(128, 36); $denyBtn.FlatStyle = 'Flat'; $denyBtn.BackColor = [Drawing.Color]::FromArgb(70, 48, 62); $denyBtn.ForeColor = [Drawing.Color]::FromArgb(255, 190, 190); $denyBtn.Font = New-Object Drawing.Font('Segoe UI', 10, [Drawing.FontStyle]::Bold); $denyBtn.Parent = $approvalPanel

$urlLabel = New-Label 'On the device being paired, open this address in a web browser:' 32 300 526 24 10 ([Drawing.FontStyle]::Regular) ([Drawing.Color]::White)
$urlBox = New-Object Windows.Forms.TextBox; $urlBox.Text = $pairUrl; $urlBox.Location = New-Object Drawing.Point(32, 329); $urlBox.Size = New-Object Drawing.Size(526, 30); $urlBox.ReadOnly = $true; $urlBox.BorderStyle = 'FixedSingle'; $urlBox.BackColor = [Drawing.Color]::FromArgb(7, 20, 34); $urlBox.ForeColor = $mint; $urlBox.Font = New-Object Drawing.Font('Consolas', 12, [Drawing.FontStyle]::Bold)
$copyUrlBtn = New-Object Windows.Forms.Button; $copyUrlBtn.Text = 'Copy address'; $copyUrlBtn.Location = New-Object Drawing.Point(32, 367); $copyUrlBtn.Size = New-Object Drawing.Size(132, 34); $copyUrlBtn.FlatStyle = 'Flat'; $copyUrlBtn.BackColor = [Drawing.Color]::FromArgb(36, 66, 95); $copyUrlBtn.ForeColor = [Drawing.Color]::White
$hintLabel = New-Label 'Use https:// exactly - http:// will not work on this port. Enter the code in the browser, then approve the device here. This window stays open and replaces the code automatically.' 32 414 526 58 9.5 ([Drawing.FontStyle]::Regular) $soft
$statusLabel = New-Label 'Waiting for a device...' 32 493 526 38 10.5 ([Drawing.FontStyle]::Bold) $soft
$form.Controls.AddRange(@($titleLabel, $subLabel, $codeCaption, $codeLabel, $expiryLabel, $approvalPanel, $urlLabel, $urlBox, $copyUrlBtn, $hintLabel, $statusLabel))

$script:expiresAt = 0; $script:pendingRequestId = $null; $script:decisionRequestId = $null; $script:resultDeadline = 0; $script:paired = $false
function Show-NewCode([string]$Message = '') {
  Reset-HandshakeFiles
  $pair = New-PairingCode; $nowMs = Now-Ms
  $script:expiresAt = $nowMs + ($LifetimeSeconds * 1000)
  Write-JsonFile $files.state ([ordered]@{ codeHash = $pair.Hash; expiresAt = $script:expiresAt; createdAt = $nowMs })
  $script:pendingRequestId = $null; $script:decisionRequestId = $null; $script:resultDeadline = 0
  $codeLabel.Text = $pair.Code; $form.Text = 'Hex Relay - Pair Device - ' + $pair.Code
  $approvalPanel.Visible = $false
  if ($Message) { $statusLabel.ForeColor = $gold; $statusLabel.Text = $Message } else { $statusLabel.ForeColor = $soft; $statusLabel.Text = 'Waiting for a device...' }
}

$timer = New-Object Windows.Forms.Timer; $timer.Interval = 200
$timer.Add_Tick({
  if ($script:paired -or $script:formClosed) { return }
  $nowMs = Now-Ms
  $remaining = [Math]::Max(0, [Math]::Ceiling(($script:expiresAt - $nowMs) / 1000))
  $mins = [Math]::Floor($remaining / 60); $secs = $remaining % 60
  if ($script:decisionRequestId) { $expiryLabel.Text = 'Finishing pairing...' } else { $expiryLabel.Text = ('Code refreshes in {0}:{1:d2} - this window stays open' -f $mins, $secs) }

  if (-not $script:decisionRequestId) {
    if ($script:pendingRequestId) {
      if (-not (Test-Path -LiteralPath $files.pending)) { Show-NewCode 'The request timed out. A fresh code is ready.'; return }
    } elseif ($nowMs -ge $script:expiresAt) {
      Show-NewCode 'Code expired. A fresh code is ready.'; return
    } elseif (Test-Path -LiteralPath $files.pending) {
      try {
        $pending = Get-Content -Raw -LiteralPath $files.pending | ConvertFrom-Json
        if ($pending -and $pending.requestId) {
          $script:pendingRequestId = [string]$pending.requestId
          $promptLabel.Text = 'Allow "' + $pending.deviceName + '" to pair with this host?'
          $allowBtn.Enabled = $true; $denyBtn.Enabled = $true; $approvalPanel.Visible = $true
          $statusLabel.ForeColor = $gold; $statusLabel.Text = 'Device is requesting approval.'
        }
      } catch {}
    }
  }

  if ($script:decisionRequestId -and (Test-Path -LiteralPath $files.result)) {
    try {
      $result = Get-Content -Raw -LiteralPath $files.result | ConvertFrom-Json
      if ($result -and $result.requestId -eq $script:decisionRequestId) {
        if ($result.ok) {
          $script:paired = $true; $approvalPanel.Visible = $false; $statusLabel.ForeColor = $mint
          $statusLabel.Text = 'Paired: ' + $result.name + '. The API key is shown once in the device browser.'
          $closeTimer.Start()
        } else {
          Show-NewCode 'Pairing was denied. A fresh code is ready.'
        }
      }
    } catch {}
  } elseif ($script:decisionRequestId -and $nowMs -ge $script:resultDeadline) {
    Show-NewCode 'No enrollment completed. A fresh code is ready.'
  }
})
$closeTimer = New-Object Windows.Forms.Timer; $closeTimer.Interval = 2200
$closeTimer.Add_Tick({ $closeTimer.Stop(); $timer.Stop(); $form.Close() })
$allowBtn.Add_Click({
  if (-not $script:pendingRequestId -or $script:decisionRequestId) { return }
  $script:decisionRequestId = $script:pendingRequestId
  Write-JsonFile $files.decision ([ordered]@{ requestId = $script:decisionRequestId; allow = $true; decidedAt = (Now-Ms) })
  $script:resultDeadline = (Now-Ms) + 15000; $allowBtn.Enabled = $false; $denyBtn.Enabled = $false
  $statusLabel.ForeColor = $mint; $statusLabel.Text = 'Approved. Waiting for the device to finish pairing...'
})
$denyBtn.Add_Click({
  if (-not $script:pendingRequestId -or $script:decisionRequestId) { return }
  $script:decisionRequestId = $script:pendingRequestId
  Write-JsonFile $files.decision ([ordered]@{ requestId = $script:decisionRequestId; allow = $false; decidedAt = (Now-Ms) })
  $script:resultDeadline = (Now-Ms) + 15000; $allowBtn.Enabled = $false; $denyBtn.Enabled = $false
  $statusLabel.ForeColor = [Drawing.Color]::FromArgb(255, 155, 155); $statusLabel.Text = 'Denied. Finishing...'
})
$copyUrlBtn.Add_Click({ try { [Windows.Forms.Clipboard]::SetText($pairUrl); $copyUrlBtn.Text = 'Copied' } catch { $copyUrlBtn.Text = 'Select manually' } })
$form.Add_Shown({ $form.Activate(); $form.BringToFront(); $timer.Start() })
$form.Add_FormClosed({ $script:formClosed = $true; $timer.Stop(); $closeTimer.Stop(); Reset-HandshakeFiles })
$script:formClosed = $false
try { Show-NewCode; [Windows.Forms.Application]::Run($form) } finally { $timer.Stop(); $closeTimer.Stop(); Reset-HandshakeFiles }
