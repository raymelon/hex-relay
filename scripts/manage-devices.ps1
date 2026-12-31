param([string]$Root = '', [switch]$List, [string]$RevokeId = '')
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
$runtime = Get-HexRelayRuntime $Root
$configPath = Join-Path $runtime 'config.json'
if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) { throw 'Hex Relay runtime is not installed: config.json is missing' }

function Read-RawConfig { return (Get-Content -Raw -LiteralPath $configPath | ConvertFrom-Json) }
function Save-RawConfig($Config) {
  $tmp = "$configPath.tmp.$PID"
  [IO.File]::WriteAllText($tmp, ($Config | ConvertTo-Json -Depth 10), (New-Object Text.UTF8Encoding($false)))
  Move-Item -LiteralPath $tmp -Destination $configPath -Force
}
function Get-ConfigDevices($Config) { return @($Config.devices | Where-Object { $null -ne $_ }) }
function Format-DeviceTime($Value) {
  if ($null -eq $Value) { return 'never' }
  if ($Value -is [DateTime]) { return ([DateTimeOffset]$Value).ToLocalTime().ToString('yyyy-MM-dd HH:mm:ss') }
  $text = [string]$Value
  if ([string]::IsNullOrWhiteSpace($text)) { return 'never' }
  try { return [DateTimeOffset]::Parse($text, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind).ToLocalTime().ToString('yyyy-MM-dd HH:mm:ss') } catch { return $text }
}
function Get-OptionalValue($Object, [string]$Name) {
  $property = $Object.PSObject.Properties[$Name]
  if ($null -eq $property) { return $null }
  return $property.Value
}
function Get-DeviceLabel($Device, [int]$Index) {
  $rawName = [string](Get-OptionalValue $Device 'name')
  $name = if (-not [string]::IsNullOrWhiteSpace($rawName)) { $rawName } else { 'Unnamed device' }
  return ('{0}. {1} [{2}] enabled={3} paired={4} last-used={5}' -f $Index, $name, $Device.id, ([string]$Device.enabled).ToLowerInvariant(), (Format-DeviceTime (Get-OptionalValue $Device 'pairedAt')), (Format-DeviceTime (Get-OptionalValue $Device 'lastUsedAt')))
}
function Test-RelayPort([string]$HostName, [int]$Port) {
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $async = $client.BeginConnect($HostName, $Port, $null, $null)
    if (-not $async.AsyncWaitHandle.WaitOne(300)) { return $false }
    $client.EndConnect($async); return $true
  } catch { return $false } finally { $client.Close() }
}
function Restart-RelayIfRunning($RawConfig) {
  $trayExe = Join-Path $runtime 'bin\hex-relay-tray.exe'
  if (-not (Test-Path -LiteralPath $trayExe -PathType Leaf)) { return '' }
  $before = Invoke-TrayCommand $trayExe '--status'
  if ($before.ExitCode -ne 0) { return '' }
  $oldPid = $null; if ($before.Output -match '\bpid=(\d+)\b') { $oldPid = [int]$Matches[1] }
  $restart = Invoke-TrayCommand $trayExe '--restart-relay'
  if ($restart.ExitCode -ne 0) { return 'Relay restart failed; restart Hex Relay manually.' }
  $connectHost = if ([string]$RawConfig.listen.host -eq '0.0.0.0' -or [string]$RawConfig.listen.host -eq '::') { '127.0.0.1' } else { [string]$RawConfig.listen.host }
  $deadline = (Get-Date).AddSeconds(12); $newPid = $null; $ready = $false
  do {
    Start-Sleep -Milliseconds 300
    $after = Invoke-TrayCommand $trayExe '--status'
    if ($after.ExitCode -eq 0 -and $after.Output -match '\bpid=(\d+)\b') { $newPid = [int]$Matches[1] }
    if ($null -ne $newPid -and ($null -eq $oldPid -or $newPid -ne $oldPid) -and (Test-RelayPort $connectHost ([int]$RawConfig.listen.port))) { $ready = $true; break }
  } while ((Get-Date) -lt $deadline)
  if ($ready) { return 'Relay restarted without the revoked credential.' }
  return 'Relay restart was requested but its readiness was not confirmed yet.'
}

$config = Read-RawConfig
$devices = @(Get-ConfigDevices $config)
if ($List) {
  if ($devices.Count -eq 0) { Write-Output 'No paired devices.'; exit 0 }
  for ($i = 0; $i -lt $devices.Count; $i += 1) { Write-Output (Get-DeviceLabel $devices[$i] ($i + 1)) }
  exit 0
}
if (-not [string]::IsNullOrWhiteSpace($RevokeId)) {
  $target = @($devices | Where-Object { $_.id -eq $RevokeId }) | Select-Object -First 1
  if ($null -eq $target) { throw ('No paired device has id ' + $RevokeId) }
  $raw = Read-RawConfig; $raw.devices = @(Get-ConfigDevices $raw | Where-Object { $_.id -ne $target.id }); Save-RawConfig $raw
  Write-Output ('Revoked ' + $target.id + '.')
  $message = Restart-RelayIfRunning $raw; if ($message) { Write-Output $message }
  exit 0
}

# Normal tray launch: GUI only. No terminal window.
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
$dark = [Drawing.Color]::FromArgb(13, 23, 40); $mint = [Drawing.Color]::FromArgb(86, 217, 162); $soft = [Drawing.Color]::FromArgb(183, 201, 220); $gold = [Drawing.Color]::FromArgb(255, 210, 125)
$form = New-Object Windows.Forms.Form
$form.Text = 'Hex Relay - Paired Devices'; $form.ClientSize = New-Object Drawing.Size(700, 430); $form.StartPosition = 'CenterScreen'; $form.FormBorderStyle = 'FixedDialog'; $form.MaximizeBox = $false; $form.MinimizeBox = $false; $form.BackColor = $dark; $form.ForeColor = [Drawing.Color]::White; $form.Font = New-Object Drawing.Font('Segoe UI', 10); $form.TopMost = $true
$heading = New-Object Windows.Forms.Label; $heading.Text = 'PAIRED DEVICES'; $heading.Location = New-Object Drawing.Point(28, 22); $heading.AutoSize = $true; $heading.Font = New-Object Drawing.Font('Segoe UI', 15, [Drawing.FontStyle]::Bold); $heading.ForeColor = $mint
$sub = New-Object Windows.Forms.Label; $sub.Text = 'Each row is one trusted computer. Pairing the same computer again updates its existing row.'; $sub.Location = New-Object Drawing.Point(30, 60); $sub.Size = New-Object Drawing.Size(640, 24); $sub.ForeColor = $soft
$emptyLabel = New-Object Windows.Forms.Label; $emptyLabel.Text = "No devices paired yet.`r`n`r`nUse Pair Device... from the Hex Relay tray menu when you are ready to add one."; $emptyLabel.Location = New-Object Drawing.Point(40, 135); $emptyLabel.Size = New-Object Drawing.Size(620, 100); $emptyLabel.Font = New-Object Drawing.Font('Segoe UI', 12); $emptyLabel.ForeColor = $soft; $emptyLabel.TextAlign = 'MiddleCenter'
$listView = New-Object Windows.Forms.ListView
$listView.Location = New-Object Drawing.Point(28, 96); $listView.Size = New-Object Drawing.Size(644, 240); $listView.View = 'Details'; $listView.FullRowSelect = $true; $listView.MultiSelect = $false; $listView.HideSelection = $false; $listView.BackColor = [Drawing.Color]::FromArgb(23, 38, 59); $listView.ForeColor = [Drawing.Color]::White; $listView.BorderStyle = 'FixedSingle'
[void]$listView.Columns.Add('Device', 190); [void]$listView.Columns.Add('Status', 85); [void]$listView.Columns.Add('Paired', 165); [void]$listView.Columns.Add('Last used', 165)
$status = New-Object Windows.Forms.Label; $status.Location = New-Object Drawing.Point(30, 350); $status.Size = New-Object Drawing.Size(640, 28); $status.ForeColor = $soft
$revokeBtn = New-Object Windows.Forms.Button; $revokeBtn.Text = 'Revoke selected device'; $revokeBtn.Location = New-Object Drawing.Point(28, 384); $revokeBtn.Size = New-Object Drawing.Size(210, 34); $revokeBtn.FlatStyle = 'Flat'; $revokeBtn.BackColor = [Drawing.Color]::FromArgb(92, 48, 62); $revokeBtn.ForeColor = [Drawing.Color]::FromArgb(255, 205, 205); $revokeBtn.Enabled = $false
$pairBtn = New-Object Windows.Forms.Button; $pairBtn.Text = 'Pair a new device'; $pairBtn.Location = New-Object Drawing.Point(252, 384); $pairBtn.Size = New-Object Drawing.Size(190, 34); $pairBtn.FlatStyle = 'Flat'; $pairBtn.BackColor = $mint; $pairBtn.ForeColor = [Drawing.Color]::FromArgb(7, 26, 20); $pairBtn.Font = New-Object Drawing.Font('Segoe UI', 9.5, [Drawing.FontStyle]::Bold)
$closeBtn = New-Object Windows.Forms.Button; $closeBtn.Text = 'Close'; $closeBtn.Location = New-Object Drawing.Point(572, 384); $closeBtn.Size = New-Object Drawing.Size(100, 34); $closeBtn.FlatStyle = 'Flat'; $closeBtn.BackColor = [Drawing.Color]::FromArgb(36, 66, 95); $closeBtn.ForeColor = [Drawing.Color]::White
$form.Controls.AddRange(@($heading, $sub, $emptyLabel, $listView, $status, $revokeBtn, $pairBtn, $closeBtn))

$script:lastListSignature = $null
function Refresh-DeviceList([switch]$Force) {
  $cfg = Read-RawConfig; $items = @(Get-ConfigDevices $cfg)
  $signature = (($items | ForEach-Object { [string]$_.id + '|' + [string](Get-OptionalValue $_ 'name') + '|' + [string]$_.enabled + '|' + [string](Get-OptionalValue $_ 'pairedAt') + '|' + [string](Get-OptionalValue $_ 'lastUsedAt') }) -join "`n")
  if (-not $Force -and $signature -eq $script:lastListSignature) { return }
  $selectedId = if ($listView.SelectedItems.Count -gt 0) { [string]$listView.SelectedItems[0].Tag } else { $null }
  $script:lastListSignature = $signature
  $listView.BeginUpdate()
  try {
    $listView.Items.Clear()
    $emptyLabel.Visible = ($items.Count -eq 0); $listView.Visible = ($items.Count -gt 0)
    foreach ($d in $items) {
      $rawName = [string](Get-OptionalValue $d 'name'); if ([string]::IsNullOrWhiteSpace($rawName)) { $rawName = 'Unnamed device' }
      $item = New-Object Windows.Forms.ListViewItem($rawName)
      [void]$item.SubItems.Add($(if ($d.enabled -eq $true) { 'Trusted' } else { 'Disabled' }))
      [void]$item.SubItems.Add((Format-DeviceTime (Get-OptionalValue $d 'pairedAt')))
      [void]$item.SubItems.Add((Format-DeviceTime (Get-OptionalValue $d 'lastUsedAt')))
      $item.Tag = [string]$d.id; [void]$listView.Items.Add($item)
      if ($null -ne $selectedId -and [string]$d.id -eq $selectedId) { $item.Selected = $true }
    }
  } finally { $listView.EndUpdate() }
  if ($items.Count -eq 0) { $status.Text = ''; $revokeBtn.Enabled = $false; return }
  $status.Text = ('{0} paired device{1}.' -f $items.Count, $(if ($items.Count -eq 1) { '' } else { 's' })); $status.ForeColor = $soft
}
$listView.Add_SelectedIndexChanged({ $revokeBtn.Enabled = ($listView.SelectedItems.Count -gt 0) })
$revokeBtn.Add_Click({
  if ($listView.SelectedItems.Count -eq 0) { return }
  $item = $listView.SelectedItems[0]; $id = [string]$item.Tag
  $answer = [Windows.Forms.MessageBox]::Show(('Revoke "' + $item.Text + '"? Its API key will stop working.'), 'Hex Relay - Revoke device', [Windows.Forms.MessageBoxButtons]::YesNo, [Windows.Forms.MessageBoxIcon]::Warning)
  if ($answer -ne [Windows.Forms.DialogResult]::Yes) { return }
  try {
    $raw = Read-RawConfig; $raw.devices = @(Get-ConfigDevices $raw | Where-Object { $_.id -ne $id }); Save-RawConfig $raw
    $status.ForeColor = $mint; $status.Text = 'Revoked. Restarting relay...'; [Windows.Forms.Application]::DoEvents()
    $message = Restart-RelayIfRunning $raw
    Refresh-DeviceList
    if ($message) { $status.Text = $message }
    $status.ForeColor = if ($message -match 'not confirmed|failed') { $gold } else { $soft }
  } catch { [Windows.Forms.MessageBox]::Show($_.Exception.Message, 'Hex Relay', [Windows.Forms.MessageBoxButtons]::OK, [Windows.Forms.MessageBoxIcon]::Error) | Out-Null }
})
$pairBtn.Add_Click({
  try {
    $pairScript = Join-Path $PSScriptRoot 'pair-device.ps1'
    Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', $pairScript) -WindowStyle Hidden | Out-Null
  } catch { [Windows.Forms.MessageBox]::Show($_.Exception.Message, 'Hex Relay', [Windows.Forms.MessageBoxButtons]::OK, [Windows.Forms.MessageBoxIcon]::Error) | Out-Null }
})
$closeBtn.Add_Click({ $form.Close() })
$refreshTimer = New-Object Windows.Forms.Timer; $refreshTimer.Interval = 500
$refreshTimer.Add_Tick({ try { Refresh-DeviceList } catch {} })
$form.Add_Shown({ Refresh-DeviceList -Force; $refreshTimer.Start(); $form.Activate(); $form.BringToFront() })
$form.Add_FormClosed({ $refreshTimer.Stop(); $refreshTimer.Dispose() })
[Windows.Forms.Application]::Run($form)
