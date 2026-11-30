# Installs Cupola for this user on Windows: no elevation, no sign-ins.
#   irm https://getcupola.app/install.ps1 | iex
#
# This script only fetches. It reads the release feed (stable.json, nightly.json or versions/X.json),
# downloads the Windows package, and stops unless the package's SHA-256 is the feed's. Then the package's
# own install.ps1 (scripts/windows/install-host.ps1) checks every file against its cupola-package.json and
# installs into %LOCALAPPDATA%\Programs\Cupola, upgrading an earlier Cupola in place.
#
# A piped script cannot take parameters, so each has an environment variable (CUPOLA_* wins over the older
# WONDER_*): UPDATE_URL, CHANNEL, VERSION, INSTALL_DIR, NO_SERVICE, NO_START, DRY_RUN. -DryRun downloads and
# checks, then stops before installing anything.
param(
  [string]$Feed,
  [string]$Channel,
  [string]$Version,
  [string]$Prefix,
  [switch]$NoService,
  [switch]$NoStart,
  [switch]$DryRun
)
$savedPreference = $ErrorActionPreference
# Run in a child scope so `irm | iex` leaves no variables or functions in the caller's session.
$ErrorActionPreference = 'Stop'
try { & {
# The newest GitHub release holds stable.json and the packages side by side.
$DefaultFeed = 'https://github.com/swaymun/cupola/releases/latest/download'
function Setting([string]$Name) {
  foreach ($prefixName in 'CUPOLA_', 'WONDER_') {
    $value = [Environment]::GetEnvironmentVariable($prefixName + $Name)
    if ($value) { return $value }
  }
}
function Test-On([string]$Name) { (Setting $Name) -in '1', 'true' }
if (-not $Feed) { $Feed = Setting 'UPDATE_URL' }
if (-not $Feed) { $Feed = $DefaultFeed }
if (-not $Channel) { $Channel = if (Setting 'CHANNEL') { Setting 'CHANNEL' } else { 'stable' } }
if ($Channel -cnotin 'stable', 'nightly') { throw 'The channel must be stable or nightly. Nothing installed.' }
if (-not $Version) { $Version = Setting 'VERSION' }
if (-not $Prefix) { $Prefix = Setting 'INSTALL_DIR' }
if (-not $NoService -and (Test-On 'NO_SERVICE')) { $NoService = [switch]$true }
if (-not $NoStart -and (Test-On 'NO_START')) { $NoStart = [switch]$true }
if (-not $DryRun -and (Test-On 'DRY_RUN')) { $DryRun = [switch]$true }
Add-Type -AssemblyName System.Net.Http
Add-Type -AssemblyName System.IO.Compression.FileSystem

function Assert-Url([uri]$Url) {
  if ($Url.UserInfo -or ($Url.Scheme -ne 'https' -and -not ($Url.Scheme -eq 'http' -and $Url.Host -in @('localhost', '127.0.0.1', '[::1]')))) {
    throw "Release URLs must use HTTPS (plain HTTP only from 127.0.0.1): $Url. Nothing installed."
  }
}
# Follows at most five redirects, each checked again; a plain-HTTP redirect off this computer is refused.
function Get-ReleaseFile([uri]$Url, [string]$Path, [long]$MaxBytes = 0) {
  $handler = New-Object System.Net.Http.HttpClientHandler
  $handler.AllowAutoRedirect = $false
  $client = New-Object System.Net.Http.HttpClient($handler)
  $client.Timeout = [TimeSpan]::FromMinutes(10)
  try {
    for ($redirects = 0; $redirects -le 5; $redirects++) {
      Assert-Url $Url
      $response = $client.GetAsync($Url, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
      try {
        if ([int]$response.StatusCode -in @(301, 302, 303, 307, 308)) {
          $Url = New-Object uri($Url, $response.Headers.Location)
          continue
        }
        if (-not $response.IsSuccessStatusCode) { throw "Could not download $Url (HTTP $([int]$response.StatusCode)). Nothing installed." }
        if ($MaxBytes -gt 0 -and $response.Content.Headers.ContentLength -gt $MaxBytes) { throw "$Url is larger than a release manifest can be. Nothing installed." }
        $output = [IO.File]::Create($Path)
        try { $response.Content.CopyToAsync($output).GetAwaiter().GetResult() | Out-Null } finally { $output.Dispose() }
        if ($MaxBytes -gt 0 -and (Get-Item $Path).Length -gt $MaxBytes) { throw "$Url is larger than a release manifest can be. Nothing installed." }
        return
      } finally { $response.Dispose() }
    }
    throw 'Too many release redirects. Nothing installed.'
  } finally { $client.Dispose(); $handler.Dispose() }
}
function Assert-Version([string]$Value) {
  if ($Value -cnotmatch '^[0-9][A-Za-z0-9.+-]{0,63}$') { throw "Invalid release version: $Value. Nothing installed." }
}
if ($Version) {
  Assert-Version $Version
  if ($Feed.TrimEnd('/') -eq $DefaultFeed) { throw "A version needs a feed with versions/$Version.json, which GitHub releases cannot hold. Pin a release with -Feed https://github.com/swaymun/cupola/releases/download/vX.Y.Z (that release's folder)." }
}
$arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'aarch64' } else { 'x86_64' }
$target = "windows-$arch"
$manifestName = if ($Version) { "versions/$Version.json" } else { "$Channel.json" }
$manifestUrl = [uri]($Feed.TrimEnd('/') + '/' + $manifestName)
$stage = Join-Path ([IO.Path]::GetTempPath()) ('cupola-install-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory $stage | Out-Null
try {
  $manifestPath = Join-Path $stage 'release.json'
  try { Get-ReleaseFile $manifestUrl $manifestPath 1048576 }
  catch { throw "Could not read the release manifest $($manifestUrl): $($_.Exception.Message)" }
  $manifest = Get-Content -Raw $manifestPath | ConvertFrom-Json
  Assert-Version $manifest.version
  if ($Version -and $manifest.version -ne $Version) { throw "The manifest does not match the requested version $Version. Nothing installed." }
  $artifact = $manifest.artifacts.$target
  if (-not $artifact) { throw "Cupola $($manifest.version) has no release for $target. Nothing installed." }
  if ($artifact.sha256 -cnotmatch '^[0-9a-f]{64}$') { throw "Cupola $($manifest.version) has no SHA-256 for $target, so it cannot be checked. Nothing installed." }
  $url = New-Object uri($manifestUrl, [string]$artifact.url)
  Assert-Url $url
  Write-Output "Downloading Cupola $($manifest.version) for $target"
  $archive = Join-Path $stage 'release.zip'
  Get-ReleaseFile $url $archive
  $found = (Get-FileHash -Algorithm SHA256 $archive).Hash.ToLowerInvariant()
  if ($found -cne $artifact.sha256) {
    throw "The download's SHA-256 is $found, but the release manifest says $($artifact.sha256). The download is damaged or not Cupola's; nothing installed."
  }
  Write-Output "SHA-256 matches the release manifest ($found)"
  # One folder holding the package; nothing outside it, nothing climbing out, no links.
  $zip = [IO.Compression.ZipFile]::OpenRead($archive)
  try {
    $tops = @($zip.Entries | ForEach-Object { ($_.FullName -split '[/\\]')[0] } | Sort-Object -Unique)
    if ($tops.Count -ne 1 -or $tops[0] -cnotmatch '^[A-Za-z0-9._+-]+$' -or $tops[0] -in '.', '..') { throw 'The package does not hold one release folder. Nothing installed.' }
    foreach ($entry in $zip.Entries) {
      if ($entry.FullName -match '(^[/\\]|(^|[/\\])\.\.([/\\]|$)|:)' -or (($entry.ExternalAttributes -shr 16) -band 0xF000) -eq 0xA000) { throw "Unsafe package entry $($entry.FullName). Nothing installed." }
    }
  } finally { $zip.Dispose() }
  $unpacked = Join-Path $stage 'unpacked'
  [IO.Compression.ZipFile]::ExtractToDirectory($archive, $unpacked)
  $package = Join-Path $unpacked $tops[0]
  foreach ($name in 'install.ps1', 'cupola-package.json') {
    if (-not (Test-Path (Join-Path $package $name) -PathType Leaf)) {
      throw "Cupola $($manifest.version) has no $name in its package (releases before 2.0 do not); nothing installed."
    }
  }
  $choices = @()
  if ($Prefix) { $choices += @('-Prefix', $Prefix) }
  if ($NoService) { $choices += '-NoService' }
  if ($NoStart) { $choices += '-NoStart' }
  if ($DryRun) {
    Write-Output "Dry run: checked $($tops[0]); would run its install.ps1 $($choices -join ' '). Nothing installed."
    return
  }
  $arguments = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $package 'install.ps1'), '-Package', $package) + $choices
  # The package's installer runs in its own PowerShell, the one running this script, and checks every
  # file against cupola-package.json before it replaces anything.
  $shell = [Diagnostics.Process]::GetCurrentProcess().MainModule.FileName
  & $shell @arguments
  if ($LASTEXITCODE -ne 0) { throw "Cupola's installer stopped (exit $LASTEXITCODE)." }
} finally { Remove-Item -Recurse -Force $stage -ErrorAction SilentlyContinue }
} } finally { $ErrorActionPreference = $savedPreference }
