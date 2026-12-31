Add-Type -AssemblyName System.Drawing
$nativeSource = 'using System; using System.Runtime.InteropServices; public static class HexTrayIconNative { [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern uint PrivateExtractIcons(string file, int index, int cx, int cy, IntPtr[] icons, int[] ids, uint count, uint flags); [DllImport("user32.dll")] public static extern bool DestroyIcon(IntPtr hIcon); }'
if (-not ('HexTrayIconNative' -as [type])) { Add-Type -TypeDefinition $nativeSource }
$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
$outDir = Join-Path $project 'icon-previews'
$assetDir = Join-Path $outDir 'assets'
New-Item -ItemType Directory -Force -Path $assetDir | Out-Null
$hexExe = Join-Path $env:APPDATA 'hex\versions\3.9.1\hex.exe'
if (-not (Test-Path -LiteralPath $hexExe -PathType Leaf)) { throw 'Hex executable not found' }

function Get-HexBitmap([int]$Size) {
  $handles = New-Object IntPtr[] 1
  $ids = New-Object int[] 1
  $n = [HexTrayIconNative]::PrivateExtractIcons($hexExe, 0, $Size, $Size, $handles, $ids, 1, 0)
  if ($n -lt 1 -or $handles[0] -eq [IntPtr]::Zero) { throw "Could not extract icon at $Size" }
  $icon = [System.Drawing.Icon]::FromHandle($handles[0])
  try {
    $bitmap = $icon.ToBitmap()
    $normalized = New-Object System.Drawing.Bitmap($Size, $Size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($normalized)
    try { $g.CompositingMode = [System.Drawing.Drawing2D.CompositingMode]::SourceCopy; $g.DrawImageUnscaled($bitmap, 0, 0) } finally { $g.Dispose() }
    $bitmap.Dispose()
    return $normalized
  } finally {
    [void][HexTrayIconNative]::DestroyIcon($handles[0])
    $icon.Dispose()
  }
}

function New-CloneBitmap([System.Drawing.Bitmap]$Source) {
  $out = New-Object System.Drawing.Bitmap($Source.Width, $Source.Height, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($out)
  try { $g.CompositingMode = [System.Drawing.Drawing2D.CompositingMode]::SourceCopy; $g.DrawImageUnscaled($Source, 0, 0) } finally { $g.Dispose() }
  return $out
}

function New-TintedBitmap([System.Drawing.Bitmap]$Source, [System.Drawing.Color]$StatusColor) {
  $out = New-Object System.Drawing.Bitmap($Source.Width, $Source.Height, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  for ($y = 0; $y -lt $Source.Height; $y++) {
    for ($x = 0; $x -lt $Source.Width; $x++) {
      $c = $Source.GetPixel($x, $y)
      if ($c.A -eq 0) { continue }
      $lum = 0.299 * $c.R + 0.587 * $c.G + 0.114 * $c.B
      $t = [Math]::Max(0.0, [Math]::Min(1.0, ($lum - 32.0) / 208.0))
      $r = [int][Math]::Round($StatusColor.R * (1.0 - $t) + $c.R * $t)
      $gval = [int][Math]::Round($StatusColor.G * (1.0 - $t) + $c.G * $t)
      $b = [int][Math]::Round($StatusColor.B * (1.0 - $t) + $c.B * $t)
      $out.SetPixel($x, $y, [System.Drawing.Color]::FromArgb($c.A, $r, $gval, $b))
    }
  }
  return $out
}

function New-BadgeBitmap([System.Drawing.Bitmap]$Source, [System.Drawing.Color]$StatusColor) {
  $out = New-CloneBitmap $Source
  $s = [single]$Source.Width
  $g = [System.Drawing.Graphics]::FromImage($out)
  try {
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.CompositingMode = [System.Drawing.Drawing2D.CompositingMode]::SourceOver
    $cx = $s * 0.735
    $cy = $s * 0.735
    $fillR = [Math]::Max(2.1, $s * 0.14)
    $borderR = $fillR + [Math]::Max(0.9, $s * 0.038)
    $borderBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 16, 20, 26))
    $fillBrush = New-Object System.Drawing.SolidBrush($StatusColor)
    try {
      $g.FillEllipse($borderBrush, [single]($cx - $borderR), [single]($cy - $borderR), [single]($borderR * 2), [single]($borderR * 2))
      $g.FillEllipse($fillBrush, [single]($cx - $fillR), [single]($cy - $fillR), [single]($fillR * 2), [single]($fillR * 2))
    } finally { $borderBrush.Dispose(); $fillBrush.Dispose() }
  } finally { $g.Dispose() }
  return $out
}

$states = [ordered]@{
  green = [System.Drawing.Color]::FromArgb(255, 24, 158, 84)
  amber = [System.Drawing.Color]::FromArgb(255, 200, 128, 0)
  gray  = [System.Drawing.Color]::FromArgb(255, 107, 114, 128)
  red   = [System.Drawing.Color]::FromArgb(255, 205, 55, 55)
}
$sizes = 16, 32, 64, 128, 256
$sources = @{}
foreach ($s in $sizes) { $sources[$s] = Get-HexBitmap $s }
foreach ($s in $sizes) {
  $orig = New-CloneBitmap $sources[$s]
  $orig.Save((Join-Path $assetDir ("original-{0}.png" -f $s)), [System.Drawing.Imaging.ImageFormat]::Png)
  $orig.Dispose()
  foreach ($name in $states.Keys) {
    $color = $states[$name]
    $tinted = New-TintedBitmap $sources[$s] $color
    $tinted.Save((Join-Path $assetDir ("tint-{0}-{1}.png" -f $name, $s)), [System.Drawing.Imaging.ImageFormat]::Png); $tinted.Dispose()
    $badge = New-BadgeBitmap $sources[$s] $color
    $badge.Save((Join-Path $assetDir ("badge-{0}-{1}.png" -f $name, $s)), [System.Drawing.Imaging.ImageFormat]::Png); $badge.Dispose()
  }
}
foreach ($s in $sizes) { $sources[$s].Dispose() }

$width = 1260; $height = 952; $header = 100; $cellW = 400; $cellH = 202; $marginX = 30
$sheet = New-Object System.Drawing.Bitmap($width, $height, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($sheet)
$g.Clear([System.Drawing.Color]::FromArgb(255, 18, 21, 26))
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::NearestNeighbor
$g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::Half
$g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
try {
  $white = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 238, 242, 247))
  $muted = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 160, 170, 184))
  $darkCard = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 30, 34, 40))
  $lightCard = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 242, 244, 247))
  $titleFont = New-Object System.Drawing.Font('Segoe UI', 18, [System.Drawing.FontStyle]::Bold)
  $subFont = New-Object System.Drawing.Font('Segoe UI', 9.5)
  $colFont = New-Object System.Drawing.Font('Segoe UI', 11, [System.Drawing.FontStyle]::Bold)
  $rowFont = New-Object System.Drawing.Font('Segoe UI', 9, [System.Drawing.FontStyle]::Bold)
  $g.DrawString('Hex Relay tray icon previews', $titleFont, $white, 30, 18)
  $g.DrawString('Custom/unofficial app. Source: icon embedded in installed hex.exe. Each card shows 96px preview plus actual 32px and 16px. Left = dark taskbar, right = light taskbar.', $subFont, $muted, 32, 54)

  $styles = @('original', 'tint', 'badge')
  $titles = @('Original Hex icon (reference)', 'A - Tinted tile (entire icon preserved)', 'B - Original tile + status dot')
  for ($c = 0; $c -lt 3; $c++) {
    $g.DrawString($titles[$c], $colFont, $white, ($marginX + $c * $cellW + 10), 78)
  }
  $rowNames = @('green', 'amber', 'gray', 'red')
  $rowLabels = @('Healthy / running', 'Starting / waiting', 'Idle / stopped', 'Fault / error')
  for ($r = 0; $r -lt 4; $r++) {
    $state = $rowNames[$r]
    for ($c = 0; $c -lt 3; $c++) {
      $style = $styles[$c]
      $x = $marginX + $c * $cellW
      $y = $header + $r * $cellH
      $label = if ($c -eq 0) { "$($rowLabels[$r]) (reference)" } else { $rowLabels[$r] }
      $g.DrawString($label, $rowFont, $white, ($x + 10), ($y + 4))
      $cardY = $y + 28
      $g.FillRectangle($darkCard, $x + 10, $cardY, 182, 164)
      $g.FillRectangle($lightCard, $x + 204, $cardY, 182, 164)
      $baseName = if ($style -eq 'original') { 'original' } else { "{0}-{1}" -f $style, $state }
      $img128 = [System.Drawing.Image]::FromFile((Join-Path $assetDir ($baseName + '-128.png')))
      $img32 = [System.Drawing.Image]::FromFile((Join-Path $assetDir ($baseName + '-32.png')))
      $img16 = [System.Drawing.Image]::FromFile((Join-Path $assetDir ($baseName + '-16.png')))
      try {
        foreach ($cardX in @(($x + 10), ($x + 204))) {
          $g.DrawImage($img128, ($cardX + 43), ($cardY + 7), 96, 96)
          $g.DrawImage($img32, ($cardX + 38), ($cardY + 116), 32, 32)
          $g.DrawImage($img16, ($cardX + 115), ($cardY + 124), 16, 16)
        }
      } finally { $img128.Dispose(); $img32.Dispose(); $img16.Dispose() }
    }
  }
  $g.DrawString('A: status color replaces the dark tile while preserving the white Hex emblem, shading, and alpha.   B: original Hex tile untouched; small status dot = green healthy, amber starting, gray idle, red fault.', $subFont, $muted, 32, 910)
} finally {
  $g.Dispose()
}
$sheetPath = Join-Path $outDir 'hex-relay-tray-icon-previews.png'
$sheet.Save($sheetPath, [System.Drawing.Imaging.ImageFormat]::Png)
$sheet.Dispose()
Get-ChildItem -LiteralPath $outDir -File | Select-Object Name,Length
$assetCount = @(Get-ChildItem -LiteralPath $assetDir -File).Count
"asset_png_count=$assetCount"
