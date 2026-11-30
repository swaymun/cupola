# Installs the Cupola host for this user and registers it to start at sign-in. Rerunnable: stops a
# running host first. Signs in to nothing: Tailscale, provider sign-ins and pairing the phone are
# the owner's steps.
#
#   install.ps1 in an unzipped Windows package (cupola-<version>-win-x64, scripts/windows/t3-package.ts)
#       [-Prefix %LOCALAPPDATA%\Programs\Cupola] [-Python <python.exe>] [-NoService] [-NoStart]
#     installs that package: the TypeScript host with its own Node. -Package <folder> names the folder
#     when this script is run from somewhere else.
#
# The install lays out <Prefix>\{node,app,share\wonder}, bin\cupola.cmd and cupola-package.json.
# It upgrades in place over either layout of the Rust host: executables in bin\ (bin\cupola.exe,
# bin\wonderd.exe, share\wonder\*-runtime) or the public installer's (versions\, current-version,
# bin\cupola.cmd and wonderd.cmd). The data folder (%LOCALAPPDATA%\Wonder or WONDER_DATA_DIR) is never
# read or written here, so the host key, paired devices and settings stay.
#
# -Python creates <Prefix>\python (a venv with the screen helper's requirements) for `init --computer`.
#
# Every step that can fail stops the install before anything is replaced or reported as installed:
# the package's files are checked against its manifest and copied beside the installed ones, and
# swapped in only after the running host stopped; a failed swap puts the old files back.
param(
  [string]$Package,
  [string]$Prefix = (Join-Path $env:LOCALAPPDATA 'Programs\Cupola'),
  [string]$Python,
  [switch]$NoService,
  [switch]$NoStart
)
$ErrorActionPreference = 'Stop'

# Native commands do not throw on a nonzero exit; check each one.
# Windows PowerShell 5.1 turns a native command's stderr lines (npm's "notice" about a new npm) into
# terminating errors under -ErrorAction Stop when they are redirected with 2>&1; the exit code decides.
function Invoke-Native([string]$What, [scriptblock]$Command) {
  $saved = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try { & $Command } finally { $ErrorActionPreference = $saved }
  if ($LASTEXITCODE -ne 0) { throw "$What failed (exit $LASTEXITCODE); nothing was reported as installed" }
}

# Stops whichever host an earlier install left running; a missing or failing command is not an error.
function Stop-Command([string]$Installed) {
  if (-not (Test-Path $Installed)) { return }
  $saved = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try { & $Installed stop 2>$null | Out-Null } catch { Write-Verbose "stop with $Installed failed: $_" } finally { $ErrorActionPreference = $saved }
}
function Stop-InstalledHost([string]$BinDir) {
  # A package install's launcher, then the earlier hosts' commands.
  Stop-Command (Join-Path $BinDir 'cupola.cmd')
  foreach ($old in 'cupola.exe', 'wonder.exe', 'wonder-host.exe') {
    Stop-Command (Join-Path $BinDir $old)
  }
}

function Add-UserPath([string]$BinDir) {
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if (($userPath -split ';') -notcontains $BinDir) {
    [Environment]::SetEnvironmentVariable('Path', "$BinDir;$userPath", 'User')
    return $true
  }
  return $false
}

# The data directory `cupola` uses: WONDER_DATA_DIR (relative to here, as the CLI resolves it) or
# %LOCALAPPDATA%\Wonder.
function Get-DataDir {
  if ($env:WONDER_DATA_DIR) {
    [IO.Path]::GetFullPath([IO.Path]::Combine((Get-Location).ProviderPath, $env:WONDER_DATA_DIR))
} else { Join-Path $env:LOCALAPPDATA 'Wonder' }
}

function New-PythonEnvironment([string]$Requirements) {
  if (-not $Python) { return $null }
  $venv = Join-Path $Prefix 'python'
  $venvPython = Join-Path $venv 'Scripts\python.exe'
  if (-not (Test-Path $venvPython)) { Invoke-Native 'creating the Python environment' { & $Python -m venv $venv } }
  Invoke-Native 'installing the screen helper requirements' {
    & $venvPython -m pip install --quiet --disable-pip-version-check -r $Requirements
  }
  $venvPython
}

if (-not $Package -and (Test-Path (Join-Path $PSScriptRoot 'cupola-package.json'))) { $Package = $PSScriptRoot }
if (-not $Package) { throw 'Run install.ps1 from an unzipped Cupola package, or give -Package <folder>.' }
$Prefix = [IO.Path]::GetFullPath($Prefix)
$binDir = Join-Path $Prefix 'bin'

$Package = (Resolve-Path $Package).Path
if ($Prefix.TrimEnd('\') -eq $Package.TrimEnd('\')) { throw 'Unzip the package somewhere else than the installation folder.' }
if ($Prefix -eq $env:USERPROFILE -or $Prefix.Length -lt 8) { throw 'Choose a dedicated installation folder.' }
if ((Test-Path $Prefix) -and ((Get-Item $Prefix).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'The installation folder cannot be a link.' }
$manifestPath = Join-Path $Package 'cupola-package.json'
if (-not (Test-Path $manifestPath)) { throw "$Package is not a Cupola package (no cupola-package.json)." }
$manifest = Get-Content -Raw $manifestPath | ConvertFrom-Json
if ($manifest.schemaVersion -ne 1 -or $manifest.name -ne 'cupola' -or $manifest.target -ne 'windows-x86_64') {
  throw 'This package is not Cupola for Windows x64.'
}
if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { throw 'This package is for x64 Windows; this computer is ARM64.' }
# Every file is the one the package was built with: a partial unzip or a changed file stops here.
$sha = [Security.Cryptography.SHA256]::Create()
try {
  foreach ($entry in $manifest.files.PSObject.Properties) {
    $file = Join-Path $Package ($entry.Name -replace '/', '\')
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "The package is incomplete: $($entry.Name) is missing. Unzip the whole zip again." }
    $stream = [IO.File]::OpenRead($file)
    try { $hash = -join ($sha.ComputeHash($stream) | ForEach-Object { $_.ToString('x2') }) } finally { $stream.Dispose() }
    if ($hash -cne $entry.Value) { throw "The package is damaged: $($entry.Name) does not match cupola-package.json. Download and unzip it again." }
  }
} finally { $sha.Dispose() }

New-Item -ItemType Directory -Force $Prefix | Out-Null
$stage = Join-Path $Prefix '.package-new'
$previous = Join-Path $Prefix '.package-old'
foreach ($leftover in $stage, $previous) { if (Test-Path $leftover) { Remove-Item -Recurse -Force $leftover } }
New-Item -ItemType Directory $stage | Out-Null
$parts = 'node', 'app', 'share'
$swapped = @()
$movedIn = @()
try {
  foreach ($part in $parts) { Copy-Item -Recurse (Join-Path $Package $part) (Join-Path $stage $part) }
  foreach ($file in 'cupola-package.json', 'README.md', 'LICENSE', 'LICENSE-T3-CODE', 'uninstall.ps1') {
    if (Test-Path (Join-Path $Package $file)) { Copy-Item (Join-Path $Package $file) $stage }
  }
  $venvPython = New-PythonEnvironment (Join-Path $Package 'share\wonder\computer-windows\requirements.txt')
  $existingTask = $false
  $saved = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    if (Get-Command schtasks.exe -ErrorAction SilentlyContinue) { & schtasks.exe /Query /TN 'Wonder Host' 2>$null | Out-Null; $existingTask = $LASTEXITCODE -eq 0 }
  } finally { $ErrorActionPreference = $saved }

  # Everything is ready: stop the running host (Rust or TypeScript) and swap the new files in.
  Stop-InstalledHost $binDir
  New-Item -ItemType Directory $previous | Out-Null
  New-Item -ItemType Directory -Force $binDir | Out-Null
  # The Rust host's files, in either layout.
  $retired = @('bin\cupola.exe', 'bin\wonderd.exe', 'bin\wonder.exe', 'bin\wonder-host.exe', 'bin\wonderd.cmd', 'bin\cupola.cmd',
    'versions', 'current-version') + $parts + 'cupola-package.json'
  foreach ($relative in $retired) {
    $installed = Join-Path $Prefix $relative
    if (-not (Test-Path $installed)) { continue }
    $target = Join-Path $previous ($relative -replace '\\', '_')
    # A process that has not exited yet still holds its files; give it a few seconds.
    for ($try = 0; ; $try++) {
      try { Move-Item $installed $target; break } catch { if ($try -ge 20) { throw "Could not replace $installed; is Cupola still running? $_" }; Start-Sleep -Milliseconds 500 }
    }
    $swapped += , @($installed, $target)
  }
  foreach ($part in $parts) { Move-Item (Join-Path $stage $part) (Join-Path $Prefix $part); $movedIn += Join-Path $Prefix $part }
  $launcher = @(
    '@echo off',
    "rem Cupola's host command, written by install.ps1: this installation's Node runs the CLI.",
    'setlocal',
    '"%~dp0..\node\node.exe" "%~dp0..\app\cli.mjs" %*',
    'exit /b %ERRORLEVEL%',
    ''
  ) -join "`r`n"
  [IO.File]::WriteAllText((Join-Path $binDir 'cupola.cmd'), $launcher, [Text.Encoding]::ASCII)
  foreach ($file in Get-ChildItem $stage) { Move-Item -Force $file.FullName (Join-Path $Prefix $file.Name) }
} catch {
  # Take out what was moved in and put back what was moved aside, newest first, so the earlier host still runs.
  foreach ($path in $movedIn) { Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $path }
  [array]::Reverse($swapped)
  foreach ($pair in $swapped) {
    if (Test-Path $pair[0]) { Remove-Item -Recurse -Force $pair[0] }
    Move-Item $pair[1] $pair[0]
  }
  throw
} finally {
  Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $stage
}
Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $previous

if ($venvPython) {
  [Environment]::SetEnvironmentVariable('WONDER_COMPUTER_PYTHON', $venvPython, 'User')
  $env:WONDER_COMPUTER_PYTHON = $venvPython
}
$addedPath = Add-UserPath $binDir
# The public installer's receipt, which its uninstall.ps1 reads; kept, or written for this layout.
$receipt = Join-Path $Prefix 'install.json'
if (-not (Test-Path $receipt)) {
  @{ owner = 'wonder-cli-v1'; prefix = $Prefix; binDir = $binDir; platform = 'windows'; addedPath = [bool]$addedPath } |
    ConvertTo-Json | Set-Content -Encoding UTF8 $receipt
}
$cupola = Join-Path $binDir 'cupola.cmd'
$initialized = Test-Path (Join-Path (Get-DataDir) 'headless\config.json')
# A sign-in task from the earlier host is pointed at this one even with -NoService.
if (-not $NoService -or $existingTask) {
  Invoke-Native 'cupola service install' { & $cupola service install | Out-Null }
  Write-Output 'The Cupola host starts when you sign in to Windows.'
}
Write-Output "Installed Cupola $($manifest.version) in $Prefix (bin is on your PATH for new terminals)."
if ($initialized -and -not $NoStart) { Invoke-Native 'cupola start' { & $cupola start } }
if (-not $initialized) { Write-Output 'Next: cupola init (Tailscale signed in first), then cupola start and cupola pair.' }
