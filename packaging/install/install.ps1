# Windows CLI installer. The Store desktop app is installed separately with winget.
[CmdletBinding(PositionalBinding=$false)]
param(
  [string]$Version = $(if ($env:SCRUB_VERSION) { $env:SCRUB_VERSION } else { '1.2.1' }),
  [switch]$CliOnly, [switch]$WithClaudeCode, [switch]$Uninstall,
  [switch]$DryRun, [switch]$Help
)
& {
$ErrorActionPreference = 'Stop'
if ($Help) { Write-Output 'Scrub CLI: -Version X.Y.Z|latest -CliOnly -WithClaudeCode -Uninstall -DryRun -Help'; return }
if ($Version -notmatch '^(latest|[0-9]+\.[0-9]+\.[0-9]+)$') { throw 'Invalid version' }
$root = Join-Path $env:LOCALAPPDATA 'ScrubCLI'
$binary = Join-Path $root 'scrub.exe'
$manifest = Join-Path $root 'install-manifest'
$owned = @()
if (Test-Path -LiteralPath $manifest) {
  $owned = @(Get-Content -LiteralPath $manifest)
  foreach ($entry in $owned) { if ($entry -notin @($binary, 'hook:claude-code')) { throw 'Invalid install manifest' } }
}
if ($Uninstall) {
  foreach ($entry in @('hook:claude-code', $binary)) {
    if ($entry -notin $owned) { continue }
    Write-Output "Remove $entry"
    if (!$DryRun) {
      if ($entry -eq 'hook:claude-code') { & $binary hook uninstall claude-code --user; if ($LASTEXITCODE) { throw 'Hook removal failed' } }
      elseif (Test-Path -LiteralPath $entry) { Remove-Item -LiteralPath $entry -Force }
    }
  }
  if ($DryRun) { return }
  if (Test-Path -LiteralPath $manifest) { Remove-Item -LiteralPath $manifest }
  Write-Output 'Scrub CLI uninstalled; settings and mappings preserved.'
  return
}
$arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
if ($arch -notin @('x64','arm64')) { throw 'Unsupported architecture. See https://github.com/onurkat/scrub-desktop#install' }
$base = $env:SCRUB_BASE_URL
if (!$base) { $base = if ($Version -eq 'latest') { 'https://github.com/onurkat/scrub-desktop/releases/latest/download' } else { "https://github.com/onurkat/scrub-desktop/releases/download/v$Version" } }
$uri = [Uri]$base
if (!(($uri.Scheme -eq 'https' -and $uri.Host -eq 'github.com' -and $uri.AbsolutePath.StartsWith('/onurkat/scrub-desktop/releases/')) -or ($env:SCRUB_BASE_URL -and $uri.Scheme -eq 'http' -and $uri.IsLoopback))) { throw 'Only GitHub releases or explicit loopback test servers supported' }
$asset = "scrub-cli-win32-$arch.zip"
Write-Output "Download and verify $base/$asset against SHA256SUMS"
Write-Output "Install $binary; record $manifest"
if ($WithClaudeCode) { Write-Output 'Run scrub hook install claude-code --user' }
if ($DryRun) { return }
$upgrade = Test-Path -LiteralPath $binary
if ($upgrade -and $binary -notin $owned) { throw "Unmanaged destination exists: $binary" }
$stage = Join-Path $root ([Guid]::NewGuid().ToString())
[IO.Directory]::CreateDirectory($stage) | Out-Null
$keepStage = $false
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  Invoke-WebRequest "$base/SHA256SUMS" -OutFile "$stage/SHA256SUMS"
  Invoke-WebRequest "$base/$asset" -OutFile "$stage/$asset"
  $lines = @(Get-Content -LiteralPath "$stage/SHA256SUMS" | Where-Object { $_ -match ('^[a-fA-F0-9]{64}\s+\*?' + [Regex]::Escape($asset) + '$') })
  if ($lines.Count -ne 1) { throw 'Missing or duplicate checksum' }
  if ((Get-FileHash -LiteralPath "$stage/$asset" -Algorithm SHA256).Hash -ne ($lines[0] -split '\s+')[0]) { throw 'Checksum mismatch; nothing installed' }
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $zip = [IO.Compression.ZipFile]::OpenRead("$stage/$asset")
  try { if ($zip.Entries.Count -ne 1 -or $zip.Entries[0].FullName -ne 'scrub.exe') { throw 'Invalid CLI archive' } } finally { $zip.Dispose() }
  Expand-Archive -LiteralPath "$stage/$asset" -DestinationPath "$stage/unpacked"
  $candidate = "$stage/unpacked/scrub.exe"
  $reported = @(& $candidate --version)
  if ($LASTEXITCODE -or $reported.Count -ne 1 -or $reported[0] -notmatch '^[0-9]+\.[0-9]+\.[0-9]+$' -or
      ($Version -ne 'latest' -and $reported[0] -ne $Version)) { throw 'CLI version mismatch' }
  $actual = $reported[0]

  # Keep the old executable and ownership record until optional hook setup succeeds.
  $backup = "$stage/previous.exe"
  $pending = "$stage/install-manifest"
  $addedHook = $false
  if ($upgrade) { [IO.File]::Replace($candidate, $binary, $backup) }
  else { [IO.File]::Move($candidate, $binary) }
  try {
    if ($WithClaudeCode) {
      # Older CLIs also report "installed" when upgrading a user-created hook.
      $hadHook = !$env:USERPROFILE
      if ($env:USERPROFILE) {
        $settings = Join-Path $env:USERPROFILE '.claude/settings.json'
        if (Test-Path -LiteralPath $settings) {
          try {
            $groups = ([IO.File]::ReadAllText($settings) | ConvertFrom-Json).hooks.UserPromptSubmit
            foreach ($group in $groups) {
              foreach ($handler in $group.hooks) {
                if ($handler.type -ceq 'command' -and $handler.command -ceq 'scrub hook run claude-code') { $hadHook = $true }
              }
            }
          } catch { $hadHook = $true } # Never claim ownership when the prior state is uncertain.
        }
      }
      $hookResult = @(& $binary hook install claude-code --user)
      if ($LASTEXITCODE) { throw 'Hook installation failed' }
      $addedHook = !$hadHook -and $hookResult -contains 'Scrub hook installed (user).'
      if ($addedHook) { $owned += 'hook:claude-code' }
      Write-Output $hookResult
    }
    @($owned + $binary | Select-Object -Unique) | Set-Content -LiteralPath $pending -Encoding UTF8
    if (Test-Path -LiteralPath $manifest) { [IO.File]::Replace($pending, $manifest, "$stage/previous-manifest") }
    else { [IO.File]::Move($pending, $manifest) }
  } catch {
    $failure = $_
    $hookRollbackFailed = $false
    if ($addedHook) {
      try {
        & $binary hook uninstall claude-code --user
        $hookRollbackFailed = $LASTEXITCODE -ne 0
      } catch { $hookRollbackFailed = $true }
    }
    try {
      if ($upgrade) { [IO.File]::Replace($backup, $binary, "$stage/failed.exe") }
      else { [IO.File]::Move($binary, "$stage/failed.exe") }
    } catch {
      $keepStage = $true
      throw "Rollback failed. Recovery files retained in $stage"
    }
    if ($hookRollbackFailed) {
      $keepStage = $true
      throw "CLI restored. Hook rollback failed. Recovery files retained in $stage"
    }
    throw $failure
  }
  Write-Output "Scrub $actual is installed"
  Write-Output "Add $root to your user PATH to run scrub from any terminal."
  Write-Output 'Desktop: winget install --id 9PJ0NKMT45S4 --source msstore'
} finally {
  if (!$keepStage) { Remove-Item -LiteralPath $stage -Recurse -Force }
}
}
