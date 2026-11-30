# Checks install.ps1 (scripts/windows/install-host.ps1) installing an unzipped Cupola package
# (scripts/windows/t3-package.ts): a fresh install, an upgrade over each layout of the Rust host (its
# executables in bin\ and the public installer's), a damaged package, and that the data folder is never touched.
#
#   pwsh -NoProfile -File scripts/windows/install-package.test.ps1 -Package <unzipped cupola-VERSION-win-x64>
#
# Runs every install with -NoService -NoStart in a child PowerShell, with LOCALAPPDATA, the prefix and
# WONDER_DATA_DIR in a temporary folder, and restores the user PATH the installer edits. Runs on
# Windows and under PowerShell 7 on Linux (scripts/windows/package-check). On Linux the earlier hosts'
# executables are shell stand-ins and the package's own node.exe is never run. Exits nonzero on the
# first failed check.
param([Parameter(Mandatory = $true)][string]$Package)
$ErrorActionPreference = 'Stop'
$installer = Join-Path $PSScriptRoot 'install-host.ps1'
$Package = (Resolve-Path $Package).Path
$root = Join-Path ([IO.Path]::GetTempPath()) ('cupola-package-test-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
$savedUserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
$onWindows = [Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT
# The installs run in the same PowerShell as this script: Windows PowerShell 5.1 or PowerShell 7.
$shell = [Diagnostics.Process]::GetCurrentProcess().MainModule.FileName
$failures = 0
function Check([string]$Name, [bool]$Ok, [string]$Detail = '') {
  if ($Ok) { Write-Output "ok   $Name" } else { Write-Output "FAIL $Name $Detail"; $script:failures++ }
}
function P([string]$Base, [string]$Relative) { Join-Path $Base ($Relative -replace '\\', [IO.Path]::DirectorySeparatorChar) }

# The SHA-256 of every file under a folder, by relative path: the data folder before and after.
function Get-Tree([string]$Folder) {
  $out = [ordered]@{}
  if (-not (Test-Path $Folder)) { return $out }
  foreach ($file in Get-ChildItem -Recurse -File -Force $Folder | Sort-Object FullName) {
    $out[$file.FullName.Substring($Folder.Length)] = (Get-FileHash -Algorithm SHA256 $file.FullName).Hash
  }
  $out
}
function Same($Left, $Right) { ($Left | ConvertTo-Json -Compress) -eq ($Right | ConvertTo-Json -Compress) }

# A stand-in for an earlier host's executable: answers `stop` and records that it was asked.
function New-OldExecutable([string]$Path) {
  New-Item -ItemType Directory -Force (Split-Path $Path) | Out-Null
  if ($onWindows) {
    if ($Path.EndsWith('.cmd')) { Set-Content -Encoding ASCII $Path "@echo off`r`necho %* >> `"%~dp0stop-calls.txt`"`r`n" }
    else { Copy-Item "$env:SystemRoot\System32\hostname.exe" $Path }
  } else {
    Set-Content $Path "#!/bin/sh`necho `"`$*`" >> `"`$(dirname `"`$0`")/stop-calls.txt`"`n"
    & chmod +x $Path
  }
}

function Invoke-Install([string]$From, [string]$Prefix, [string]$Data) {
  $command = "`$env:LOCALAPPDATA = '$root'; `$env:WONDER_DATA_DIR = '$Data'; Set-Location '$root'; " +
    "& '$installer' -Package '$From' -Prefix '$Prefix' -NoService -NoStart"
  # Windows PowerShell 5.1 turns a child's stderr under 2>&1 into error records, which 'Stop' would throw:
  # a refused install is an outcome to check, not a failure of this script.
  $ErrorActionPreference = 'Continue'
  $output = & $shell -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command $command 2>&1
  $code = $LASTEXITCODE
  $ErrorActionPreference = 'Stop'
  [pscustomobject]@{ Exit = $code; Output = (($output | ForEach-Object { "$_" }) -join [Environment]::NewLine) }
}

# A data folder the way an earlier host leaves it: settings, host key, a paired device, logs.
function New-DataFolder([string]$Data) {
  New-Item -ItemType Directory -Force (P $Data 'headless'), (P $Data 'logs'), (P $Data 't3') | Out-Null
  Set-Content (P $Data 'headless\config.json') '{"version":1,"tunnel":"none","computer":false}'
  Set-Content (P $Data 'headless\loopback-capability') 'cap-from-the-earlier-host'
  Set-Content (P $Data 'host-key.json') '{"kty":"EC","crv":"P-256","d":"earlier-host-key"}'
  Set-Content (P $Data 'devices.json') '[{"id":"phone","label":"iPhone"}]'
  Set-Content (P $Data 'logs\wonder.log') 'earlier log line'
  Set-Content (P $Data 't3\state.sqlite') 'earlier T3 state'
}

try {
  New-Item -ItemType Directory -Force $root | Out-Null
  $manifest = Get-Content -Raw (Join-Path $Package 'cupola-package.json') | ConvertFrom-Json
  $packagedFiles = @($manifest.files.PSObject.Properties).Count
  Write-Output "package $($manifest.version), $packagedFiles files, on $([Environment]::OSVersion.VersionString)"

  # ---------------------------------------------------------------- fresh install
  $prefix = P $root 'fresh\Cupola'
  $data = P $root 'fresh-data'
  $fresh = Invoke-Install $Package $prefix $data
  Check 'fresh install exits 0' ($fresh.Exit -eq 0) $fresh.Output
  Check 'fresh install is reported with the version' ($fresh.Output -match [regex]::Escape("Installed Cupola $($manifest.version)")) $fresh.Output
  Check 'fresh install asks to initialize' ($fresh.Output -match 'Next: cupola init')
  foreach ($relative in 'node\node.exe', 'app\cli.mjs', 'app\server.mjs', 'app\bin.mjs',
    'app\node_modules\node-pty\prebuilds\win32-x64\conpty.node', 'share\wonder\computer-windows\wonder_computer_windows.py',
    'share\wonder\computer-backends.json', 'cupola-package.json', 'uninstall.ps1', 'README.md', 'LICENSE-T3-CODE') {
    Check "installs $relative" (Test-Path -LiteralPath (P $prefix $relative) -PathType Leaf)
  }
  $installedTree = Get-Tree (P $prefix 'app')
  $packageTree = Get-Tree (P $Package 'app')
  Check 'app\ is the package''s, file for file' (Same $installedTree $packageTree) "$($installedTree.Count) vs $($packageTree.Count)"
  $launcher = [IO.File]::ReadAllBytes((P $prefix 'bin\cupola.cmd'))
  $text = [Text.Encoding]::ASCII.GetString($launcher)
  Check 'bin\cupola.cmd runs this install''s Node with the CLI, CRLF' ($text -match '"%~dp0\.\.\\node\\node\.exe" "%~dp0\.\.\\app\\cli\.mjs" %\*' -and
    $text.Contains("`r`n") -and -not ($text.Replace("`r`n", '').Contains("`n")))
  $receipt = Get-Content -Raw (P $prefix 'install.json') | ConvertFrom-Json
  Check 'install.json receipt for uninstall.ps1' ($receipt.owner -eq 'wonder-cli-v1' -and $receipt.prefix -eq $prefix -and $receipt.platform -eq 'windows')
  Check 'no staging folder is left' (-not (Test-Path (P $prefix '.package-new')) -and -not (Test-Path (P $prefix '.package-old')))
  Check 'the data folder is not created by the installer' (-not (Test-Path $data))
  $again = Invoke-Install $Package $prefix $data
  Check 'reinstalling the same package exits 0' ($again.Exit -eq 0) $again.Output
  Check 'reinstalling keeps app\ identical' (Same (Get-Tree (P $prefix 'app')) $packageTree)

  # ---------------------------------------------------------------- upgrade over the Rust host
  $prefix = P $root 'rust\Cupola'
  $data = P $root 'rust-data'
  New-DataFolder $data
  foreach ($exe in 'cupola.exe', 'wonderd.exe', 'wonder.exe', 'wonder-host.exe') { New-OldExecutable (P $prefix "bin\$exe") }
  New-Item -ItemType Directory -Force (P $prefix 'share\wonder\claude-runtime'), (P $prefix 'share\wonder\acp-runtime') | Out-Null
  Set-Content (P $prefix 'share\wonder\claude-runtime\main.mjs') 'old runtime'
  Set-Content (P $prefix 'bin\keep-me.txt') 'a file the owner put here'
  $before = Get-Tree $data
  $rust = Invoke-Install $Package $prefix $data
  Check 'upgrade over the Rust host exits 0' ($rust.Exit -eq 0) $rust.Output
  if (-not $onWindows) {
    # The shell stand-ins record each call in bin\stop-calls.txt (on Windows they are copies of hostname.exe, which cannot).
    $calls = if (Test-Path (P $prefix 'bin\stop-calls.txt')) { Get-Content (P $prefix 'bin\stop-calls.txt') } else { @() }
    Check 'the running Rust host was asked to stop' (@($calls | Where-Object { $_ -eq 'stop' }).Count -ge 1) "calls: $($calls -join ', ')"
  }
  foreach ($exe in 'cupola.exe', 'wonderd.exe', 'wonder.exe', 'wonder-host.exe') {
    Check "upgrade removes bin\$exe" (-not (Test-Path (P $prefix "bin\$exe")))
  }
  Check 'upgrade removes the Rust host''s runtimes' (-not (Test-Path (P $prefix 'share\wonder\claude-runtime')))
  Check 'upgrade installs the new host' ((Test-Path (P $prefix 'app\cli.mjs')) -and (Test-Path (P $prefix 'bin\cupola.cmd')))
  Check 'upgrade keeps an unrelated file in bin\' (Test-Path (P $prefix 'bin\keep-me.txt'))
  Check 'upgrade does not ask to initialize an initialized data folder' ($rust.Output -notmatch 'Next: cupola init')
  Check 'upgrade over the Rust host leaves the data folder byte for byte' (Same $before (Get-Tree $data)) "$($before.Count) files before"

  # ---------------------------------------------------------------- upgrade over the public installer
  $prefix = P $root 'public\Cupola'
  $data = P $root 'public-data'
  New-DataFolder $data
  New-Item -ItemType Directory -Force (P $prefix 'versions\0.8.0') | Out-Null
  foreach ($exe in 'cupola.exe', 'wonderd.exe') { New-OldExecutable (P $prefix "versions\0.8.0\$exe") }
  [IO.File]::WriteAllText((P $prefix 'current-version'), "0.8.0`r`n")
  New-OldExecutable (P $prefix 'bin\cupola.cmd')
  New-OldExecutable (P $prefix 'bin\wonderd.cmd')
  $publicReceipt = '{"owner":"wonder-cli-v1","prefix":"' + ($prefix -replace '\\', '\\') + '","binDir":"x","platform":"windows","addedPath":true}'
  Set-Content (P $prefix 'install.json') $publicReceipt
  $before = Get-Tree $data
  $public = Invoke-Install $Package $prefix $data
  Check 'upgrade over the public installer exits 0' ($public.Exit -eq 0) $public.Output
  Check 'upgrade removes versions\ and current-version' (-not (Test-Path (P $prefix 'versions')) -and -not (Test-Path (P $prefix 'current-version')))
  Check 'upgrade removes wonderd.cmd' (-not (Test-Path (P $prefix 'bin\wonderd.cmd')))
  Check 'upgrade replaces bin\cupola.cmd with the new launcher' ((Get-Content -Raw (P $prefix 'bin\cupola.cmd')) -match 'app\\cli\.mjs')
  Check 'upgrade keeps the public installer''s receipt (addedPath)' ((Get-Content -Raw (P $prefix 'install.json')).Trim() -eq $publicReceipt)
  Check 'upgrade over the public installer leaves the data folder byte for byte' (Same $before (Get-Tree $data))

  # ---------------------------------------------------------------- a newer package over this one
  $installedBefore = Get-Tree (P $prefix 'node')
  $second = Invoke-Install $Package $prefix $data
  Check 'installing over a package install exits 0' ($second.Exit -eq 0) $second.Output
  Check 'node\ is replaced, not merged' (Same $installedBefore (Get-Tree (P $prefix 'node')))

  # ---------------------------------------------------------------- damaged and incomplete packages
  foreach ($case in @(
      @{ Name = 'a changed file'; Break = { param($copy) Add-Content (P $copy 'app\cli.mjs') '// changed' }; Message = 'The package is damaged: app/cli.mjs' },
      @{ Name = 'a missing file'; Break = { param($copy) Remove-Item (P $copy 'app\server.mjs') }; Message = 'The package is incomplete: app/server.mjs is missing' },
      @{ Name = 'another platform'; Break = { param($copy) $m = Get-Content -Raw (P $copy 'cupola-package.json'); Set-Content (P $copy 'cupola-package.json') ($m -replace '"windows-x86_64"', '"linux-x86_64"') }; Message = 'not Cupola for Windows x64' })) {
    $copy = P $root ('broken-' + ($case.Name -replace ' ', '-'))
    Copy-Item -Recurse $Package $copy
    & $case.Break $copy
    $prefix = P $root ('broken-install-' + ($case.Name -replace ' ', '-'))
    $data = P $root 'broken-data'
    New-DataFolder $data
    New-OldExecutable (P $prefix 'bin\cupola.exe')
    $old = Get-Tree $prefix
    $before = Get-Tree $data
    $broken = Invoke-Install $copy $prefix $data
    Check "$($case.Name) is refused" ($broken.Exit -ne 0 -and $broken.Output -match [regex]::Escape($case.Message)) $broken.Output
    Check "$($case.Name): the earlier install is untouched" (Same $old (Get-Tree $prefix))
    Check "$($case.Name): the data folder is untouched" (Same $before (Get-Tree $data))
    Check "$($case.Name): nothing is reported installed" ($broken.Output -notmatch 'Installed Cupola')
    Remove-Item -Recurse -Force $copy
  }

  # ---------------------------------------------------------------- refusals before anything is copied
  $inside = Invoke-Install $Package $Package (P $root 'x-data')
  Check 'installing into the unzipped folder itself is refused' ($inside.Exit -ne 0 -and $inside.Output -match 'somewhere else than the installation folder')
} finally {
  if ($onWindows) { [Environment]::SetEnvironmentVariable('Path', $savedUserPath, 'User') }
  Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $root
}
if ($failures) { Write-Output "$failures check(s) failed"; exit 1 }
Write-Output 'all install-package checks passed'
