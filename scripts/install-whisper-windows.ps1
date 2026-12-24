# Installs the official whisper.cpp Windows build into %LOCALAPPDATA%\whisper.cpp, where the
# Lecture Companion plugin auto-detects it. Release b5454 (= v1.9.5); checksums are the ones
# GitHub publishes for the release assets.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File install-whisper-windows.ps1          # CPU build (any PC, Intel/AMD or ARM)
#   powershell -NoProfile -ExecutionPolicy Bypass -File install-whisper-windows.ps1 -Cuda    # NVIDIA GPU build (10x+ faster)
#
param(
    [switch]$Cuda
)
$ErrorActionPreference = "Stop"
try { $host.UI.RawUI.WindowTitle = "whisper.cpp installer" } catch { }
$release = "b5454"
# What Windows itself runs on: a program for Intel processors on an ARM computer is told "AMD64" by its environment.
$arch = (Get-ItemProperty "HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Environment").PROCESSOR_ARCHITECTURE
if ($Cuda) {
    $asset = "whisper-bin-win-cuda-12.4.0-x64.zip"   # needs an NVIDIA driver that supports CUDA 12.4 (any 2024+ driver)
    $sha   = "AFEF0B881C500958921C3F5523B50E59EE2EC9B6F5CBD25B324C51ED308A957A"
} elseif ($arch -eq "ARM64") {
    $asset = "whisper-bin-win-cpu-arm64.zip"
    $sha   = "28C37E7B598C3D9BBFEF94F3BD67F2EE6F12B7C86F3DA5EDCF5E4308D615FF6D"
} else {
    $asset = "whisper-bin-x64.zip"
    $sha   = "6BA69E3482D7826214F90A6A9C84CA07782AEC1E1D0C6A7C30C994FD5D816CCB"
}
$url  = "https://github.com/ggml-org/whisper.cpp/releases/download/$release/$asset"
$zip  = Join-Path $env:TEMP $asset
$tmp  = Join-Path $env:TEMP "whisper-unzip"
$dest = Join-Path $env:LOCALAPPDATA "whisper.cpp"

Write-Host "Downloading $url ..."
# Windows' own curl; Invoke-WebRequest, which its own progress display slows down, is for versions without it.
$curl = Join-Path $env:SystemRoot "System32\curl.exe"
if (Test-Path $curl) {
    & $curl --fail --location --retry 3 --output $zip $url
    if ($LASTEXITCODE -ne 0) { throw "The download failed (curl error $LASTEXITCODE). Check the internet connection and run the installer again." }
} else {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $zip
}
$hash = (Get-FileHash $zip -Algorithm SHA256).Hash
if ($hash -ne $sha) { throw "Checksum mismatch: got $hash, expected $sha" }
Write-Host "Checksum OK"

Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
Expand-Archive $zip -DestinationPath $tmp -Force
if (Test-Path $dest) {
    Write-Host "Replacing the existing install in $dest"
    Remove-Item $dest -Recurse -Force
}
New-Item $dest -ItemType Directory -Force | Out-Null
$src = if (Test-Path (Join-Path $tmp "Release")) { Join-Path $tmp "Release" } else { $tmp }
Copy-Item (Join-Path $src "*") $dest -Recurse -Force
Remove-Item $tmp -Recurse -Force
Remove-Item $zip -Force

$exe = Join-Path $dest "whisper-server.exe"
if (-not (Test-Path $exe)) { throw "whisper-server.exe not found in $dest" }
# Show the first lines whisper-server prints (on a GPU build this includes the CUDA device it found).
# Native programs write to stderr, which PowerShell would otherwise report as an error.
$ErrorActionPreference = "Continue"
$banner = & $exe --help 2>&1 | ForEach-Object { "$_" } | Where-Object { $_ -match "\S" } | Select-Object -First 3
$ended = $LASTEXITCODE
Write-Host ""
Write-Host "Installed: $exe"
# STATUS_DLL_NOT_FOUND and STATUS_ENTRYPOINT_NOT_FOUND: Windows could not load what the program is built on.
if ($ended -eq -1073741515 -or $ended -eq -1073741511) {
    Write-Host ""
    Write-Host "One thing is missing: Microsoft's Visual C++ runtime. whisper.cpp does not start without it." -ForegroundColor Yellow
    Write-Host "Install it from Microsoft (the $(if ($arch -eq 'ARM64') { 'ARM64' } else { 'X64' }) one), then press Detect again in Obsidian:"
    Write-Host "  https://learn.microsoft.com/cpp/windows/latest-supported-vc-redist"
} else {
    if ($banner) { Write-Host ""; Write-Host "whisper-server says:"; $banner | ForEach-Object { Write-Host "  $_" } }
    Write-Host ""
    Write-Host "Back in Obsidian, setup goes on by itself (in the settings, click Detect). You can close this window."
}
