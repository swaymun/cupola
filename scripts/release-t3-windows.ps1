# Builds Cupola's Windows package (the TypeScript host) from a clean committed checkout. Unsigned;
# publishes nothing. Runs under PowerShell 7 on a Linux Boat box or on Windows.
#
#   pwsh scripts/release-t3-windows.ps1 -Version 0.9.0 [-NodeZip node-v26.12.1-win-x64.zip]
#        [-ComputerHelper wonder-computer-helper.exe -ComputerHelperBuild <verified WebRTC build folder>]
#
# 1. The pinned Node and pnpm (clients/t3/toolchain.json): on Linux and macOS clients/t3/scripts/toolchain.sh
#    downloads and checks them; on Windows they must already be on PATH at those versions.
# 2. `pnpm install --frozen-lockfile` in clients/t3.
# 3. scripts/windows/t3-package.ts: one bundle of T3's server and Cupola's server and CLI, the runtime
#    packages for win32-x64 (node-pty with its ConPTY prebuild) checked against clients/t3/pnpm-lock.yaml,
#    node.exe checked against nodejs.org's SHASUMS256.txt and the digest pinned in that script, and the
#    computer helper (the Python backend, and the native executable when one is given).
# 4. scripts/windows/install-package.test.ps1 against the unzipped result: install, upgrade over both
#    layouts of the Rust host, damaged packages. A failure there fails the release.
# 5. The packaged host's start check (clients/t3/cupola/cli/pack/startCheck.ts): the host is started on a
#    throwaway data folder and a free loopback port, must become ready, and is stopped; a host that does
#    not start fails the release with the host's own error. On Windows it is the unzipped package's own
#    bin\cupola.cmd. A Linux box cannot run node.exe, so there it is the packager's Linux verification
#    stage (`--platform linux-x64`): the same app/*.mjs, compared byte for byte with the package's, with
#    Linux's Node and native packages.
#
# The native computer helper (crates/wonderd/computer-helper, Rust) links a source-built WebRTC SDK. On
# Windows, with LK_CUSTOM_WEBRTC (that SDK's library folder) and WONDER_COMPUTER_BUILD (its verified build
# folder, holding wonder-webrtc-build.json) both set, it is built here: seal-webrtc.py seals the SDK, then
# `cargo +stable-x86_64-pc-windows-msvc build --locked --release` for x86_64-pc-windows-msvc into
# .local/build/computer-helper-release. Anywhere, -ComputerHelper and -ComputerHelperBuild take the
# executable and build folder of such a build. With neither, the package has the Python backend only
# (nativeComputerHelper false).
#
# Output: .local/release/t3-windows-<Version>/cupola-<Version>-win-x64.zip, its .sha256, the feed fragment
# windows-x86_64.json (scripts/prepare-cli-feed.py), and
# package-report.json (sizes, file count, per-step timings).
param(
  [Parameter(Mandatory = $true)][string]$Version,
  [string]$NodeZip,
  [string]$ComputerHelper,
  [string]$ComputerHelperBuild,
  # Development only: package an uncommitted tree. The manifest still names HEAD as the source commit.
  [switch]$AllowDirty
)
$ErrorActionPreference = 'Stop'
if ($Version -cnotmatch '^[0-9][A-Za-z0-9.+-]{0,63}$') { throw 'Invalid version' }
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Set-Location $repo
if (-not $AllowDirty -and (git status --porcelain)) { throw 'Release from a clean committed checkout (or pass -AllowDirty for a development build).' }
$onWindows = [Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT

function Invoke-Checked([string]$What, [scriptblock]$Command) {
  & $Command
  if ($LASTEXITCODE -ne 0) { throw "$What failed (exit $LASTEXITCODE)" }
}

function Format-ShellCommand([string[]]$Words) {
  ($Words | ForEach-Object { "'" + ($_ -replace "'", "'\''") + "'" }) -join ' '
}

# Runs the pinned Node on a script of this checkout: on PATH on Windows, through toolchain.sh elsewhere.
function Invoke-Node([string]$What, [string[]]$Arguments) {
  if ($onWindows) { Invoke-Checked $What { node @Arguments } }
  else {
    $script = 'set -euo pipefail; source clients/t3/scripts/toolchain.sh; t3_use_toolchain clients/t3/toolchain.json >/dev/null; node ' +
      (Format-ShellCommand $Arguments)
    Invoke-Checked $What { bash -c $script }
  }
}

# The native computer helper, built with MSVC against the sealed WebRTC SDK.
if (-not $ComputerHelper -and -not $ComputerHelperBuild -and ($env:LK_CUSTOM_WEBRTC -or $env:WONDER_COMPUTER_BUILD)) {
  if (-not $onWindows) { throw 'Building the native computer helper needs Windows and MSVC; pass -ComputerHelper and -ComputerHelperBuild from that build instead.' }
  if (-not $env:LK_CUSTOM_WEBRTC -or -not $env:WONDER_COMPUTER_BUILD) { throw 'Set both LK_CUSTOM_WEBRTC and WONDER_COMPUTER_BUILD, or neither when no SDK is available' }
  $env:LK_CUSTOM_WEBRTC = py -3 crates/wonderd/computer-helper/seal-webrtc.py --library $env:LK_CUSTOM_WEBRTC
  if ($LASTEXITCODE -ne 0) { throw 'Could not seal the source WebRTC SDK' }
  $helperTarget = Join-Path $repo '.local/build/computer-helper-release'
  Push-Location crates/wonderd/computer-helper
  $savedTarget = $env:CARGO_TARGET_DIR
  try {
    $env:CARGO_TARGET_DIR = $helperTarget
    Invoke-Checked 'MSVC computer helper build' { cargo +stable-x86_64-pc-windows-msvc build --locked --release --target x86_64-pc-windows-msvc --bin wonder-computer-helper }
  } finally { $env:CARGO_TARGET_DIR = $savedTarget; Pop-Location }
  $ComputerHelper = Join-Path $helperTarget 'x86_64-pc-windows-msvc/release/wonder-computer-helper.exe'
  $ComputerHelperBuild = $env:WONDER_COMPUTER_BUILD
}
if ([bool]$ComputerHelper -ne [bool]$ComputerHelperBuild) { throw 'Give both -ComputerHelper and -ComputerHelperBuild, or neither.' }
if (-not $ComputerHelper) { Write-Output 'No native screen-sharing helper given; packaging the Python backend (nativeComputerHelper=false).' }

$out = Join-Path $repo ".local/release/t3-windows-$Version"
$package = @('scripts/windows/t3-package.ts', '--version', $Version, '--out', $out)
if ($NodeZip) { $package += @('--node-zip', (Resolve-Path $NodeZip).Path) }
if ($ComputerHelper) { $package += @('--computer-helper', (Resolve-Path $ComputerHelper).Path, '--computer-helper-build', (Resolve-Path $ComputerHelperBuild).Path) }

$pins = Get-Content -Raw (Join-Path $repo 'clients/t3/toolchain.json') | ConvertFrom-Json
if ($onWindows) {
  $node = (node --version) -replace '^v', ''
  if ($node -ne $pins.node.version) { throw "Put Node $($pins.node.version) on PATH (found $node); clients/t3/toolchain.json pins it." }
  $pnpm = pnpm --version
  if ($pnpm -ne $pins.pnpm.version) { throw "Put pnpm $($pins.pnpm.version) on PATH (found $pnpm); clients/t3/toolchain.json pins it." }
  Push-Location clients/t3
  try { Invoke-Checked 'pnpm install' { pnpm install --frozen-lockfile } } finally { Pop-Location }
  Invoke-Checked 'packaging' { node @package }
} else {
  # toolchain.sh downloads and checks the pinned Node and pnpm, then puts them on PATH for this one shell.
  $script = 'set -euo pipefail; cd clients/t3; source scripts/toolchain.sh; t3_use_toolchain toolchain.json; ' +
    'pnpm install --frozen-lockfile; cd ../..; node ' + (Format-ShellCommand $package)
  Invoke-Checked 'packaging' { bash -c $script }
}

$zip = Join-Path $out "cupola-$Version-win-x64.zip"
$scratch = Join-Path ([IO.Path]::GetTempPath()) ('cupola-release-check-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
try {
  Expand-Archive -Path $zip -DestinationPath $scratch
  $shell = [Diagnostics.Process]::GetCurrentProcess().MainModule.FileName
  Invoke-Checked 'the package install checks' { & $shell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $repo 'scripts/windows/install-package.test.ps1') -Package (Join-Path $scratch "cupola-$Version-win-x64") }

  # The install checks start no host, and a bundle can pass them and still stop on its first line.
  $unzipped = Join-Path $scratch "cupola-$Version-win-x64"
  if ($onWindows) {
    Invoke-Node 'the packaged host start check' @('clients/t3/cupola/cli/pack/startCheck.ts', '--cupola', (Join-Path $unzipped 'bin/cupola.cmd'))
  } else {
    $stage = Join-Path $scratch 'linux-stage'
    Invoke-Node 'the Linux verification stage' @('scripts/windows/t3-package.ts', '--version', $Version, '--out', $stage, '--platform', 'linux-x64')
    $staged = Join-Path $stage "cupola-$Version-linux-x64"
    $chunks = @(Get-ChildItem -File (Join-Path $unzipped 'app') -Filter '*.mjs')
    if ($chunks.Count -eq 0) { throw 'The package has no app/*.mjs' }
    foreach ($chunk in $chunks) {
      $twin = Join-Path $staged "app/$($chunk.Name)"
      if (-not (Test-Path $twin) -or (Get-FileHash $twin).Hash -ne (Get-FileHash $chunk.FullName).Hash) {
        throw "The Linux verification stage's app/$($chunk.Name) is not the package's, so starting it would not check this package."
      }
    }
    Invoke-Node 'the packaged host start check' @('clients/t3/cupola/cli/pack/startCheck.ts', '--cupola', (Join-Path $staged 'bin/cupola'))
    Write-Output "Start check: the Linux verification stage ($($chunks.Count) app/*.mjs files identical to the package's) started, was ready and stopped. node.exe itself was not run on this box."
  }
} finally { Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $scratch }
# The feed fragment (scripts/prepare-cli-feed.py assembles stable.json and versions/<v>.json for root install.ps1).
$sha = ((Get-Content -Raw (Join-Path $out "cupola-$Version-win-x64.zip.sha256")) -split '\s+')[0]
if ($sha -cnotmatch '^[0-9a-f]{64}$') { throw "cupola-$Version-win-x64.zip.sha256 holds no SHA-256" }
[ordered]@{ version = $Version; artifacts = [ordered]@{ 'windows-x86_64' = [ordered]@{ url = "cupola-$Version-win-x64.zip"; sha256 = $sha } } } |
  ConvertTo-Json -Depth 4 | Set-Content -Encoding utf8NoBOM (Join-Path $out 'windows-x86_64.json')
Write-Output "Built $zip ($sha) and its feed fragment windows-x86_64.json. Unsigned; nothing published."
