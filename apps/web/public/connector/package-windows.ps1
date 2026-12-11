#requires -Version 5.1
<# OFFLINE real WinSW service package. No download, service installation or start occurs by default. #>
[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][string]$InstallRoot,
  [Parameter(Mandatory=$true)][string]$StateRoot,
  [Parameter(Mandatory=$true)][string]$NodeExe,
  [Parameter(Mandatory=$true)][string]$BundleRoot,
  [Parameter(Mandatory=$true)][string]$TrustedPublicKey,
  [Parameter(Mandatory=$true)][string]$WinSwExe,
  [ValidatePattern('^[A-Za-z][A-Za-z0-9]{2,40}$')][string]$ServiceId = 'BMConnector',
  [switch]$RegisterService
)
$ErrorActionPreference = 'Stop'
if ([Environment]::OSVersion.Platform -ne 'Win32NT') { throw 'Windows package preparation requires Windows.' }
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Administrator authority is required to establish protected code/trust/state ownership.' }
if (-not [Environment]::Is64BitOperatingSystem -or ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64' -and $env:PROCESSOR_ARCHITEW6432 -ne 'AMD64')) { throw 'This pinned service-host package targets Windows x64 only.' }
foreach ($value in @($InstallRoot,$StateRoot,$NodeExe,$BundleRoot,$TrustedPublicKey,$WinSwExe)) {
  if (-not [IO.Path]::IsPathRooted($value) -or $value -match '[%"\r\n]' -or $value.StartsWith('\\')) { throw 'Local absolute paths without percent, quotes or control characters are required.' }
}
$InstallRoot = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\')
$StateRoot = [IO.Path]::GetFullPath($StateRoot).TrimEnd('\')
if ($InstallRoot -eq $StateRoot -or $InstallRoot.StartsWith($StateRoot+'\',[StringComparison]::OrdinalIgnoreCase) -or $StateRoot.StartsWith($InstallRoot+'\',[StringComparison]::OrdinalIgnoreCase)) { throw 'Installation and private state must use separate roots.' }
if ((Test-Path -LiteralPath $InstallRoot) -or (Test-Path -LiteralPath $StateRoot)) { throw 'Fresh preparation refuses existing roots. Use the manual update tool for existing installations.' }
$hostFile = Get-Item -LiteralPath $WinSwExe
if ($hostFile.PSIsContainer -or (($hostFile.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)) { throw 'WinSW must be a regular operator-supplied file.' }
# Official winsw/winsw v2.14.2 release asset metadata, verified 2026-12-10. Never resolve a floating latest binary.
$expectedWinSwSha256 = '77bc980a0ad882ada588d7682ad4281fcdf4a540e6dd599e35d3a28d1f622448'
if ($hostFile.Length -ne 18845338 -or (Get-FileHash -LiteralPath $WinSwExe -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expectedWinSwSha256) { throw 'WinSW x64 v2.14.2 identity does not match the approved pin.' }
if ((& $NodeExe --version) -ne 'v24.21.0' -or $LASTEXITCODE -ne 0) { throw 'Pinned Node24.21.0 is required.' }
# Resolve existing junction/symlink parents and compare absent roots case-insensitively BEFORE ACL/file mutations.
$canonicalJson = & $NodeExe (Join-Path $PSScriptRoot 'connector-release.mjs') preflight-roots $InstallRoot $StateRoot
if ($LASTEXITCODE -ne 0) { throw 'Canonical installation/state preflight failed. No package mutation was requested.' }
$canonical = $canonicalJson | ConvertFrom-Json
$InstallRoot = $canonical.install
$StateRoot = $canonical.state
foreach ($value in @($InstallRoot,$StateRoot)) {
  if ($value -match '[%"\r\n]' -or $value.StartsWith('\\')) { throw 'Canonical paths contain unsupported service-host characters.' }
}

if ($RegisterService -and (Get-Service -Name $ServiceId -ErrorAction SilentlyContinue)) { throw 'An existing service will not be replaced.' }
New-Item -ItemType Directory -Path $InstallRoot | Out-Null
New-Item -ItemType Directory -Path $StateRoot | Out-Null
& icacls.exe $InstallRoot '/setowner' '*S-1-5-32-544' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Installation owner setup failed.' }
& icacls.exe $StateRoot '/setowner' '*S-1-5-32-544' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Private state owner setup failed.' }
# Administrators/System control code and trust; LocalService can only read installation and modify its private state.
& icacls.exe $InstallRoot '/inheritance:r' '/grant:r' '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-19:(OI)(CI)RX' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Installation ACL setup failed.' }
& icacls.exe $StateRoot '/inheritance:r' '/grant:r' '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-19:(OI)(CI)M' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Private state ACL setup failed.' }
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'connector-release.mjs') -Destination (Join-Path $InstallRoot 'connector-release.mjs')
Copy-Item -LiteralPath $TrustedPublicKey -Destination (Join-Path $InstallRoot 'trusted-release-key.pem')
$releaseId = & $NodeExe (Join-Path $InstallRoot 'connector-release.mjs') stage $InstallRoot $BundleRoot
if ($LASTEXITCODE -ne 0 -or $releaseId -notmatch '^[a-f0-9]{64}$') { throw 'Signed bundle staging failed.' }
& $NodeExe (Join-Path $InstallRoot 'connector-release.mjs') activate $InstallRoot $releaseId $StateRoot
if ($LASTEXITCODE -ne 0) { throw 'Signed bundle activation failed.' }
Copy-Item -LiteralPath $WinSwExe -Destination (Join-Path $InstallRoot ($ServiceId+'.exe'))
function Escape-Xml([string]$value) { return [Security.SecurityElement]::Escape($value) }
$xmlNode = Escape-Xml $NodeExe
$xmlRoot = Escape-Xml $InstallRoot
$xmlState = Escape-Xml $StateRoot
$config = @"
<service>
  <id>$ServiceId</id>
  <name>Business Management Register Connector</name>
  <description>Read-only register capture using operator-trusted signed releases.</description>
  <executable>$xmlNode</executable>
  <arguments>&quot;$xmlRoot\connector-release.mjs&quot; run &quot;$xmlRoot&quot; &quot;$xmlState&quot;</arguments>
  <workingdirectory>$xmlRoot</workingdirectory>
  <startmode>Manual</startmode>
  <serviceaccount><domain>NT AUTHORITY</domain><user>LocalService</user></serviceaccount>
  <stoptimeout>60sec</stoptimeout>
  <stopparentprocessfirst>true</stopparentprocessfirst>
  <onfailure action="restart" delay="15sec"/>
  <logpath>$xmlState\logs</logpath>
  <log mode="roll"/>
</service>
"@
[IO.File]::WriteAllText((Join-Path $InstallRoot ($ServiceId+'.xml')), $config, (New-Object Text.UTF8Encoding($false)))
if ($RegisterService) {
  & (Join-Path $InstallRoot ($ServiceId+'.exe')) install
  if ($LASTEXITCODE -ne 0) { throw 'WinSW service registration failed. No start was requested.' }
}
Write-Output 'Offline WinSW package prepared. Pairing and service startup require the approved store commissioning step.'
