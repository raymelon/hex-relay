Add-Type -AssemblyName System.Drawing
$native = 'using System; using System.Runtime.InteropServices; public static class HexTrayGlyphNative { [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern uint PrivateExtractIcons(string file, int index, int cx, int cy, IntPtr[] icons, int[] ids, uint count, uint flags); [DllImport("user32.dll")] public static extern bool DestroyIcon(IntPtr hIcon); }'
if (-not ('HexTrayGlyphNative' -as [type])) { Add-Type -TypeDefinition $native }
$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
$hexExe = Join-Path $env:APPDATA 'hex\versions\3.9.1\hex.exe'
$assetDir = Join-Path $project 'tray-rs\assets\icons'
$previewDir = Join-Path $project 'icon-previews\assets'
New-Item -ItemType Directory -Force -Path $assetDir,$previewDir | Out-Null

function Get-HexBitmap([int]$Size) {
  $handles = New-Object IntPtr[] 1; $ids = New-Object int[] 1
  $n = [HexTrayGlyphNative]::PrivateExtractIcons($hexExe,0,$Size,$Size,$handles,$ids,1,0)
  if ($n -lt 1) { throw "extract failed $Size" }
  $icon = [System.Drawing.Icon]::FromHandle($handles[0])
  try { $bmp = $icon.ToBitmap(); $copy = New-Object System.Drawing.Bitmap($bmp.Width,$bmp.Height,[System.Drawing.Imaging.PixelFormat]::Format32bppArgb); $g=[System.Drawing.Graphics]::FromImage($copy); $g.CompositingMode=[System.Drawing.Drawing2D.CompositingMode]::SourceCopy; $g.DrawImageUnscaled($bmp,0,0); $g.Dispose(); $bmp.Dispose(); return $copy } finally { $icon.Dispose(); [void][HexTrayGlyphNative]::DestroyIcon($handles[0]) }
}

# Extract the foreground Hex emblem from the app tile: the app icon is a dark rounded tile with a light emblem.
$app256 = Get-HexBitmap 256
$glyph = New-Object System.Drawing.Bitmap(256,256,[System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$minX=999;$minY=999;$maxX=-1;$maxY=-1
for($y=0;$y -lt 256;$y++){
  for($x=0;$x -lt 256;$x++){
    $c=$app256.GetPixel($x,$y)
    $lum=0.299*$c.R+0.587*$c.G+0.114*$c.B
    $fa=($lum-72.0)/(240.0-72.0)
    if($fa -lt 0){$fa=0}; if($fa -gt 1){$fa=1}
    $a=[int][Math]::Round($c.A*$fa)
    if($a -gt 0){ $glyph.SetPixel($x,$y,[System.Drawing.Color]::FromArgb($a,240,240,240)); if($x -lt $minX){$minX=$x}; if($x -gt $maxX){$maxX=$x}; if($y -lt $minY){$minY=$y}; if($y -gt $maxY){$maxY=$y} }
  }
}
$app256.Dispose()
$bw=$maxX-$minX+1; $bh=$maxY-$minY+1
$cropped=$glyph.Clone((New-Object System.Drawing.Rectangle($minX,$minY,$bw,$bh)),[System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$glyph.Dispose()
"glyph_bbox=$minX,$minY..$maxX,$maxY size=${bw}x${bh}"

function New-TrayGlyph([int]$Size, [int]$CropW, [int]$CropH, [System.Drawing.Bitmap]$GlyphCrop) {
  $out=New-Object System.Drawing.Bitmap($Size,$Size,[System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g=[System.Drawing.Graphics]::FromImage($out)
  try {
    $g.Clear([System.Drawing.Color]::Transparent)
    $g.CompositingMode=[System.Drawing.Drawing2D.CompositingMode]::SourceCopy
    $g.InterpolationMode=[System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.PixelOffsetMode=[System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.SmoothingMode=[System.Drawing.Drawing2D.SmoothingMode]::HighQuality
    $dh=[single]$Size; $dw=[single]($CropW * $Size / $CropH); $dx=[single](($Size-$dw)/2)
    $g.DrawImage($GlyphCrop,$dx,0,$dw,$dh)
  } finally { $g.Dispose() }
  return $out
}
function New-GlyphBadge([System.Drawing.Bitmap]$Source, [System.Drawing.Color]$StatusColor) {
  $out=New-Object System.Drawing.Bitmap($Source.Width,$Source.Height,[System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g=[System.Drawing.Graphics]::FromImage($out)
  try {
    $g.Clear([System.Drawing.Color]::Transparent); $g.CompositingMode=[System.Drawing.Drawing2D.CompositingMode]::SourceCopy; $g.DrawImageUnscaled($Source,0,0)
    $g.CompositingMode=[System.Drawing.Drawing2D.CompositingMode]::SourceOver
    $g.SmoothingMode=[System.Drawing.Drawing2D.SmoothingMode]::AntiAlias; $g.PixelOffsetMode=[System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $s=[single]$Source.Width; $cx=$s*0.755; $cy=$s*0.755; $fillR=[Math]::Max(2.0,$s*0.135); $borderR=$fillR+[Math]::Max(0.9,$s*0.04)
    $bb=New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255,16,20,26)); $fb=New-Object System.Drawing.SolidBrush($StatusColor)
    try { $g.FillEllipse($bb,[single]($cx-$borderR),[single]($cy-$borderR),[single]($borderR*2),[single]($borderR*2)); $g.FillEllipse($fb,[single]($cx-$fillR),[single]($cy-$fillR),[single]($fillR*2),[single]($fillR*2)) } finally { $bb.Dispose(); $fb.Dispose() }
  } finally { $g.Dispose() }
  return $out
}

$states=[ordered]@{
  green=[System.Drawing.Color]::FromArgb(255,24,158,84)
  amber=[System.Drawing.Color]::FromArgb(255,200,128,0)
  gray=[System.Drawing.Color]::FromArgb(255,107,114,128)
  red=[System.Drawing.Color]::FromArgb(255,205,55,55)
}
$sizes=16,32,64,128,256
foreach($s in $sizes){
  $base=New-TrayGlyph $s $bw $bh $cropped
  $base.Save((Join-Path $previewDir ("trayglyph-original-{0}.png" -f $s)),[System.Drawing.Imaging.ImageFormat]::Png)
  foreach($name in $states.Keys){
    $b=New-GlyphBadge $base $states[$name]
    $b.Save((Join-Path $previewDir ("trayglyph-{0}-{1}.png" -f $name,$s)),[System.Drawing.Imaging.ImageFormat]::Png); $b.Dispose()
  }
  $base.Dispose()
}
$cropped.Dispose()
function Export-Rgba([System.Drawing.Bitmap]$Bitmap, [string]$Path) {
  $bytes=New-Object byte[] ($Bitmap.Width*$Bitmap.Height*4); $i=0
  for($y=0;$y -lt $Bitmap.Height;$y++){ for($x=0;$x -lt $Bitmap.Width;$x++){ $c=$Bitmap.GetPixel($x,$y); $bytes[$i++]=$c.R; $bytes[$i++]=$c.G; $bytes[$i++]=$c.B; $bytes[$i++]=$c.A } }
  [System.IO.File]::WriteAllBytes($Path,$bytes)
}


# Export 32x32 RGBA assets (the native tray-icon input) from the 32px previews.
$orig32=[System.Drawing.Bitmap]::FromFile((Join-Path $previewDir 'trayglyph-original-32.png'))
Export-Rgba $orig32 (Join-Path $assetDir 'original-32.rgba'); $orig32.Dispose()
foreach($name in $states.Keys){
  $img=[System.Drawing.Bitmap]::FromFile((Join-Path $previewDir ("trayglyph-{0}-32.png" -f $name)))
  Export-Rgba $img (Join-Path $assetDir ("badge-{0}-32.rgba" -f $name)); $img.Dispose()
}
Write-Output ("glyph_export_complete bbox=${bw}x${bh}")

# Style A: tint the actual transparent tray glyph itself (no badge), preserving its alpha silhouette.
$tintPalette = [ordered]@{
  green = @(24, 158, 84)
  amber = @(200, 128, 0)
  gray  = @(107, 114, 128)
  red   = @(205, 55, 55)
}
$originalRgba = [System.IO.File]::ReadAllBytes((Join-Path $assetDir 'original-32.rgba'))
foreach ($name in $tintPalette.Keys) {
  $rgb = $tintPalette[$name]
  $tintBytes = New-Object byte[] 4096
  for ($i = 0; $i -lt 4096; $i += 4) {
    $tintBytes[$i] = [byte]$rgb[0]; $tintBytes[$i + 1] = [byte]$rgb[1]; $tintBytes[$i + 2] = [byte]$rgb[2]; $tintBytes[$i + 3] = $originalRgba[$i + 3]
  }
  [System.IO.File]::WriteAllBytes((Join-Path $assetDir ("tint-{0}-32.rgba" -f $name)), $tintBytes)
  $png = New-Object System.Drawing.Bitmap(32,32,[System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  for ($i = 0; $i -lt 4096; $i += 4) { $png.SetPixel([int](($i / 4) % 32), [int]([Math]::Floor($i / 128)), [System.Drawing.Color]::FromArgb($tintBytes[$i + 3], $tintBytes[$i], $tintBytes[$i + 1], $tintBytes[$i + 2])) }
  $png.Save((Join-Path $previewDir ("trayglyph-tint-{0}-32.png" -f $name)), [System.Drawing.Imaging.ImageFormat]::Png); $png.Dispose()
}
Write-Output 'style_a_tint_assets_exported=true'
