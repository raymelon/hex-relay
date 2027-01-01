param([string]$WiredownVersion = '0.3.0')
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$srcDir = Join-Path $root 'docs\wireframes\src'
$outDir = Join-Path $root 'docs\wireframes\svg'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
Get-ChildItem -LiteralPath $outDir -Filter '*.svg' -File -ErrorAction SilentlyContinue | Remove-Item -Force

foreach ($file in Get-ChildItem -LiteralPath $srcDir -Filter '*.wiredown' -File | Sort-Object Name) {
  & npx.cmd --yes "wiredown@$WiredownVersion" render $file.FullName --out $outDir --format svg | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "wiredown render failed: $($file.Name)" }
}

$utf8 = New-Object Text.UTF8Encoding($false)
$patched = @()
foreach ($svg in Get-ChildItem -LiteralPath $outDir -Filter '*.svg' -File | Sort-Object Name) {
  $raw = Get-Content -Raw -LiteralPath $svg.FullName
  # Dark-look output already has an explicit dark canvas and light currentColor.
  if ($raw.Contains('color="#e9ecef"')) { continue }
  # wiredown's light look is transparent + currentColor. Without an explicit canvas it renders black-on-dark in dark themes.
  if ($raw -notmatch '<svg[^>]*viewBox="([^"]+)"') { throw "missing viewBox: $($svg.Name)" }
  $box = $Matches[1].Trim() -split '\s+'
  if ($box.Count -ne 4) { throw "unexpected viewBox: $($svg.Name)" }
  $raw = $raw -replace '(<svg\b[^>]*?)(\s+role="img")', '$1 color="#1f2328"$2'
  $canvas = '<rect data-wm-canvas="light" x="' + $box[0] + '" y="' + $box[1] + '" width="' + $box[2] + '" height="' + $box[3] + '" fill="#ffffff"/>'
  $raw = [regex]::Replace($raw, '(<title>.*?</title>)', { param($m) $m.Groups[1].Value + $canvas })
  [IO.File]::WriteAllText($svg.FullName, $raw, $utf8)
  $patched += $svg.Name
}
Write-Output ("wireframes_rendered=" + @(Get-ChildItem -LiteralPath $outDir -Filter '*.svg' -File).Count)
Write-Output ("light_wireframes_made_theme_safe=" + $patched.Count + " : " + ($patched -join ', '))
