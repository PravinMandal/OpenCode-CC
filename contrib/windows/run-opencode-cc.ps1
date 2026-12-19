# Start the opencode-cc relay with its env file loaded.
# Register this with Task Scheduler (see docs/setup/WINDOWS.md).
$ErrorActionPreference = "Stop"

$root = Join-Path $env:USERPROFILE ".config\opencode-cc"
$envFile = Join-Path $root "env"

if (Test-Path $envFile) {
  Get-Content $envFile | ForEach-Object {
    $line = $_.Trim()
    if ($line -eq "" -or $line.StartsWith("#")) { return }
    $split = $line.IndexOf("=")
    if ($split -lt 1) { return }
    $name = $line.Substring(0, $split).Trim()
    # Expand %USERPROFILE% and friends: BRIDGE_RESET_SCRIPT is documented with
    # an environment-variable path.
    $value = [Environment]::ExpandEnvironmentVariables($line.Substring($split + 1))
    Set-Item -Path ("Env:" + $name) -Value $value
  }
}

$binary = Join-Path $root "opencode-cc.exe"
if (-not (Test-Path $binary)) {
  $binary = Join-Path $env:USERPROFILE ".local\bin\opencode-cc.exe"
}
if (-not (Test-Path $binary)) {
  throw "opencode-cc.exe not found; expected it in the relay data dir or %USERPROFILE%\.local\bin (run setup-windows.ps1)"
}

& $binary -data $root
