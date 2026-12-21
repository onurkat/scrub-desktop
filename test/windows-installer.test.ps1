# Pass the local Windows CLI archive from the packaging step. No downloads.
param([Parameter(Mandatory)][string]$CliArchive)
$ErrorActionPreference = 'Stop'
$installer = (Resolve-Path -LiteralPath "$PSScriptRoot/../packaging/install/install.ps1").Path
$zipFile = (Resolve-Path -LiteralPath $CliArchive).Path
$hash = (Get-FileHash -LiteralPath $zipFile -Algorithm SHA256).Hash
$arch = [Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
$assetName = "scrub-cli-win32-$arch.zip"
$fixture = Join-Path ([IO.Path]::GetTempPath()) ("Scrub [test] " + [Guid]::NewGuid().ToString())
$local = Join-Path $fixture 'AppData/Local'
$binaryPath = Join-Path $local 'ScrubCLI/scrub.exe'
$recordPath = Join-Path $local 'ScrubCLI/install-manifest'
$settingsFile = Join-Path $fixture '.claude/settings.json'
$originalEnv = @{}
$testEnv = @{
  HOME=$fixture; USERPROFILE=$fixture; LOCALAPPDATA=$local
  APPDATA=(Join-Path $fixture 'AppData/Roaming')
  SCRUB_DATA_DIR=(Join-Path $fixture 'data')
  SCRUB_BASE_URL='http://127.0.0.1:1'; SCRUB_VERSION='latest'
}
function Invoke-WebRequest([string]$Uri, [string]$OutFile) {
  if ($Uri -eq "$env:SCRUB_BASE_URL/SHA256SUMS") { [IO.File]::WriteAllText($OutFile, "$hash  $assetName") }
  elseif ($Uri -eq "$env:SCRUB_BASE_URL/$assetName") { [IO.File]::Copy($zipFile, $OutFile) }
  else { throw "Unexpected installer request: $Uri" }
}
try {
  foreach ($key in $testEnv.Keys) {
    $originalEnv[$key] = [Environment]::GetEnvironmentVariable($key)
    [Environment]::SetEnvironmentVariable($key, $testEnv[$key])
  }
  [IO.Directory]::CreateDirectory("$fixture/.claude") | Out-Null
  & $installer -CliOnly
  try {
    & $installer -Version latest -Uninstall -DryRnu
    throw 'The misspelled dry-run flag was ignored'
  } catch [System.Management.Automation.ParameterBindingException] {}
  if (!(Test-Path -LiteralPath $binaryPath)) { throw 'The invalid command changed the installation' }

  $originalRecord = [IO.File]::ReadAllText($recordPath)
  [IO.File]::WriteAllText($binaryPath, 'old version')
  [IO.File]::WriteAllText($settingsFile, 'malformed JSON')
  try {
    & $installer -WithClaudeCode
    throw 'The malformed settings were accepted'
  } catch { if ($_.Exception.Message -ne 'Hook installation failed') { throw } }
  if ([IO.File]::ReadAllText($binaryPath) -ne 'old version' -or
      [IO.File]::ReadAllText($recordPath) -ne $originalRecord -or
      [IO.File]::ReadAllText($settingsFile) -ne 'malformed JSON') { throw 'Failed upgrade changed the prior installation' }

  $legacy = '{"hooks":{"UserPromptSubmit":[{"hooks":[{"type":"command","command":"scrub hook run claude-code"}]}]}}'
  [IO.File]::WriteAllText($settingsFile, $legacy)
  & $installer -WithClaudeCode
  if ((Get-Content -LiteralPath $recordPath) -contains 'hook:claude-code') { throw 'Existing hook claimed by installer' }
  & $installer -Uninstall
  $updated = [IO.File]::ReadAllText($settingsFile) | ConvertFrom-Json
  $handler = $updated.hooks.UserPromptSubmit[0].hooks[0]
  if ($handler.command -ne 'scrub hook run claude-code' -or $handler.onFailure -ne 'block') { throw 'Existing hook lost' }
  Write-Output 'PASS installer literal paths, option errors, rollback and ownership'
} finally {
  foreach ($key in $originalEnv.Keys) { [Environment]::SetEnvironmentVariable($key, $originalEnv[$key]) }
  if (Test-Path -LiteralPath $fixture) { Remove-Item -LiteralPath $fixture -Recurse -Force }
}
