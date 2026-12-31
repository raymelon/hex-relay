param([switch]$TestOnly)
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$crate = Join-Path $projectRoot 'tray-rs'
Push-Location $projectRoot
try {
  cargo test --manifest-path (Join-Path $crate 'Cargo.toml') --locked
  if ($LASTEXITCODE -ne 0) { throw 'cargo test failed' }
  cargo build --manifest-path (Join-Path $crate 'Cargo.toml') --release --locked --target x86_64-pc-windows-msvc
  if ($LASTEXITCODE -ne 0) { throw 'cargo release build failed' }
  $targetDir = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { Join-Path $projectRoot 'tray-rs\target' }
  $built = Join-Path $targetDir 'x86_64-pc-windows-msvc\release\hex-relay-tray.exe'
  if (-not (Test-Path -LiteralPath $built)) { $built = Join-Path $targetDir 'release\hex-relay-tray.exe' }
  if (-not (Test-Path -LiteralPath $built)) { throw 'built tray executable not found' }
  $hash = (Get-FileHash -LiteralPath $built -Algorithm SHA256).Hash
  $size = (Get-Item -LiteralPath $built).Length
  Write-Output "built=$built bytes=$size sha256=$hash"
  if (-not $TestOnly) {
    $runtimeDir = Join-Path $projectRoot '.runtime'
    $binDir = Join-Path $runtimeDir 'bin'
    New-Item -ItemType Directory -Force -Path $binDir | Out-Null
    $dest = Join-Path $binDir 'hex-relay-tray.exe'
    $temp = "$dest.tmp.$PID"
    Copy-Item -LiteralPath $built -Destination $temp -Force
    Move-Item -LiteralPath $temp -Destination $dest -Force
    Write-Output "installed=$dest"
  }
} finally { Pop-Location }
