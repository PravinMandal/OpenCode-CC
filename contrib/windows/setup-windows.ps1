# Install the OpenCode-CC Windows stack from a GitHub clone of this repo.
#
# The agent runs this for you. It asks for ONLY these values, then writes
# everything itself:
#   1. One or more OpenCode Zen API keys (any number: 1, 2, 3, 5, ...)
#   2. Telegram bot token + chat id (optional; enables phone IP-reset alerts)
#   3. Local router (VansRouter / OmniRouter / CLI Proxy API) base URL, token
#      and local model id (optional; enables local/lfm3-omni-2b)
#
# Non-interactive mode (what an agent usually uses):
#   $env:OPENCODE_CC_KEYS = "oc_sk_key1,oc_sk_key2"      # comma separated
#   $env:TELEGRAM_BOT_TOKEN = "123456:AA..."
#   $env:TELEGRAM_CHAT_ID = "123456789"
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\contrib\windows\setup-windows.ps1
#
# Requires Bun and Node on PATH. Also needs Go to build, UNLESS the release
# binaries already exist in the repo root (opencode-cc.exe / claude-oc.exe).
# Never commits, uploads, or prints your keys.
param(
  [string[]]$ZenKeys,
  [string]$TelegramToken,
  [string]$TelegramChatId,
  [string]$LocalBaseUrl,
  [string]$LocalToken,
  [string]$LocalModelId = "lfm3-omni-2b",
  [switch]$SkipScheduledTask,
  [switch]$SkipTelegram,
  [switch]$SkipLocal,
  [switch]$VerifyOnly
)
$ErrorActionPreference = "Stop"


function ConvertTo-Hashtable($Obj) {
  if ($null -eq $Obj) { return @{} }
  $h = @{}
  foreach ($prop in $Obj.PSObject.Properties) {
    $v = $prop.Value
    if ($v -is [PSCustomObject]) { $h[$prop.Name] = ConvertTo-Hashtable $v }
    elseif ($v -is [System.Array]) {
      $items = @()
      foreach ($i in $v) {
        if ($i -is [PSCustomObject]) { $items += , (ConvertTo-Hashtable $i) } else { $items += $i }
      }
      $h[$prop.Name] = $items
    } else { $h[$prop.Name] = $v }
  }
  return $h
}
function Read-Secret([string]$Prompt) {
  $s = Read-Host -AsSecureString $Prompt
  return [Net.NetworkCredential]::new("", $s).Password
}
function New-RandomToken([int]$Bytes = 24) {
  $b = New-Object byte[] $Bytes
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
  return -join ($b | ForEach-Object { $_.ToString("x2") })
}
function Write-Utf8NoBom([string]$Path, [string]$Text) {
  [IO.File]::WriteAllText($Path, $Text, (New-Object Text.UTF8Encoding $false))
}
function Backup-Once([string]$Path) {
  if (Test-Path $Path) {
    $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
    Copy-Item $Path "$Path.bak-$stamp" -Force
  }
}

$Repo = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$HomeDir = $env:USERPROFILE
$RelayDir = Join-Path $HomeDir ".config\opencode-cc"
$OcDir = Join-Path $HomeDir ".config\opencode"
$IdentityDir = Join-Path $HomeDir ".local\share\opencode-native"
$BinDir = Join-Path $HomeDir ".local\bin"
foreach ($d in @($RelayDir, $OcDir, $IdentityDir, $BinDir)) {
  New-Item -ItemType Directory -Force -Path $d | Out-Null
}

# ---- 1. prerequisites -------------------------------------------------------
foreach ($cmd in @("bun", "node")) {
  if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) {
    throw "Missing '$cmd' on PATH. Install it first (winget install Oven-sh.Bun / OpenJS.NodeJS), then re-run."
  }
}
Write-Host "bun: $(bun --version) | node: $(node --version)"

# ---- 2. collect the only secrets needed ------------------------------------
if (-not $ZenKeys -or $ZenKeys.Count -eq 0) {
  if ($env:OPENCODE_CC_KEYS) {
    $ZenKeys = $env:OPENCODE_CC_KEYS -split "," | ForEach-Object { $_.Trim() } | Where-Object { $_ }
  }
}
if (-not $ZenKeys -or $ZenKeys.Count -eq 0) {
  Write-Host ""
  Write-Host "Paste your OpenCode Zen API key(s). One is enough; more keys = bigger pool."
  Write-Host "Blank line = done. (Input is hidden.)"
  $ZenKeys = @()
  while ($true) {
    $k = (Read-Secret "Zen API key").Trim()
    if (-not $k) { break }
    $ZenKeys += $k
  }
}
$ZenKeys = @($ZenKeys | ForEach-Object { $_.Trim() } | Where-Object { $_ })
if ($ZenKeys.Count -eq 0) { throw "At least one Zen API key is required." }
Write-Host "Using $($ZenKeys.Count) Zen key(s)."

if (-not $TelegramToken) { $TelegramToken = $env:TELEGRAM_BOT_TOKEN }
if (-not $TelegramChatId) { $TelegramChatId = $env:TELEGRAM_CHAT_ID }
if ($SkipTelegram) { $TelegramToken = $null; $TelegramChatId = $null }
if (-not $TelegramToken -and -not $SkipTelegram) {
  $TelegramToken = (Read-Secret "Telegram bot token (blank to skip phone alerts)").Trim()
}
if ($TelegramToken -and -not $TelegramChatId) {
  $TelegramChatId = (Read-Host "Telegram chat id (send your bot a message first, blank = auto-detect)").Trim()
  if (-not $TelegramChatId) {
    try {
      $updates = Invoke-RestMethod "https://api.telegram.org/bot$TelegramToken/getUpdates" -TimeoutSec 20
      $found = $updates.result | ForEach-Object { $_.message.chat.id } | Where-Object { $_ } | Select-Object -Unique
      if ($found.Count -eq 1) { $TelegramChatId = [string]$found[0] }
    } catch { Write-Warning "Telegram auto-detect failed: $_" }
  }
}

if (-not $LocalBaseUrl) { $LocalBaseUrl = $env:CLAUDE_OC_LOCAL_BASE }
if (-not $LocalToken) { $LocalToken = $env:CLAUDE_OC_LOCAL_TOKEN }
if ($SkipLocal) { $LocalBaseUrl = $null; $LocalToken = $null }
if (-not $LocalBaseUrl -and -not $SkipLocal) {
  $LocalBaseUrl = (Read-Host "Local router base URL, e.g. http://127.0.0.1:8788 (VansRouter/OmniRouter/CPA), blank to skip local model").Trim()
}
if ($LocalBaseUrl -and -not $LocalToken) {
  $LocalToken = (Read-Secret "Local router token (blank if none)").Trim()
}

# ---- 3. build or copy binaries ---------------------------------------------
function Ensure-Binary([string]$Name, [string]$BuildArgs) {
  $dest = Join-Path $BinDir $Name
  $prebuilt = Join-Path $Repo $Name
  if (Test-Path $prebuilt) {
    Copy-Item $prebuilt $dest -Force
    Write-Host "copied prebuilt $Name"
    return $dest
  }
  if (-not (Get-Command go -ErrorAction SilentlyContinue)) {
    throw "Missing $Name and no Go toolchain. Install Go (winget install GoLang.Go) or download the release binary."
  }
  Push-Location $Repo
  try { go build -o $dest $BuildArgs } finally { Pop-Location }
  Write-Host "built $Name"
  return $dest
}
$RelayExe = Ensure-Binary "opencode-cc.exe" "."
$WrapperExe = Ensure-Binary "claude-oc.exe" ".\cmd\claude-oc"

# ---- 4. relay config + env (any key count) ----------------------------------
$PanelToken = New-RandomToken 24
if (Test-Path (Join-Path $RelayDir "config.json")) {
  try {
    $old = Get-Content (Join-Path $RelayDir "config.json") -Raw | ConvertFrom-Json
    if ($old.panel_token) { $PanelToken = $old.panel_token }
  } catch {}
}
$upstreams = @()
for ($i = 0; $i -lt $ZenKeys.Count; $i++) {
  $upstreams += [ordered]@{
    base_url = "https://opencode.ai/inference"
    api_key  = "env:OPENCODE_CC_KEY_$($i + 1)"
    name     = "native-opencode-$($i + 1)"
    enabled  = $true
  }
}
$config = [ordered]@{
  listen_addr       = "127.0.0.1:8787"
  upstream_base     = "https://opencode.ai/inference"
  native_anthropic  = $true
  zen_api_key       = "env:OPENCODE_CC_KEY_1"
  upstreams         = $upstreams
  panel_token       = $PanelToken
  require_api_key   = $true
  default_model     = "deepseek-v4.1-flash-free"
  model_mappings    = @(@{ match = "*"; target = "" })
  bridge_default_effort = "high"
  thinking_budget_mappings = @(
    @{ match = "glm-5.3-flash-free"; field = "reasoning_effort" },
    @{ match = "deepseek-v4.1-flash-free"; field = "reasoning_effort"; low = 1024; medium = 4096; high = 8192; max = 16384 },
    @{ match = "glm-"; field = "thinking"; low = 1024; medium = 4096; high = 8192; max = 16384 },
    @{ match = "kimi-"; field = "thinking_budget"; low = 1024; medium = 4096; high = 8192; max = 16384 },
    @{ match = "moonshot-"; field = "thinking_budget"; low = 1024; medium = 4096; high = 8192; max = 16384 }
  )
}
Backup-Once (Join-Path $RelayDir "config.json")
Write-Utf8NoBom (Join-Path $RelayDir "config.json") (($config | ConvertTo-Json -Depth 8) + "`n")

$envLines = @()
for ($i = 0; $i -lt $ZenKeys.Count; $i++) {
  $envLines += "OPENCODE_CC_KEY_$($i + 1)=$($ZenKeys[$i])"
}
$envLines += @(
  "BRIDGE_MAX_TOOLS=32",
  "BRIDGE_CLIENT_TOOL_EXTRAS=0",
  "BRIDGE_PRUNE_TOOL_RESULTS=1",
  "OPENCODE_CC_BUN=bun"
)
if ($LocalBaseUrl) {
  $envLines += "CLAUDE_OC_LOCAL_BASE=$LocalBaseUrl"
  if ($LocalToken) { $envLines += "CLAUDE_OC_LOCAL_TOKEN=$LocalToken" }
}
if ($TelegramToken) {
  $envLines += @(
    "OPENCODE_RESET_SCRIPT=%USERPROFILE%\.config\opencode\scripts\request-reset-windows.mjs",
    "BRIDGE_RESET_SCRIPT=%USERPROFILE%\.config\opencode\scripts\request-reset-windows.mjs",
    "BRIDGE_NODE=node"
  )
}
$envPath = Join-Path $RelayDir "env"
Backup-Once $envPath
Write-Utf8NoBom $envPath (($envLines -join "`r`n") + "`r`n")
Write-Host "relay config written ($($ZenKeys.Count) upstream(s))"

# ---- 5. free-tier identity captures (public, no keys inside) ----------------
$srcId = Join-Path $Repo "contrib\windows\identity"
if (Test-Path $srcId) {
  Get-ChildItem (Join-Path $srcId "identity*.json") | ForEach-Object {
    Copy-Item $_.FullName (Join-Path $IdentityDir $_.Name) -Force
  }
  Write-Host "identity captures installed"
} else {
  Write-Warning "No bundled identity captures found; OpenCode v2.5.1 would be required to capture one."
}

# ---- 6. scheduled task so the relay starts at logon --------------------------
if (-not $SkipScheduledTask) {
  $launcher = Join-Path (Join-Path $Repo "contrib\windows") "run-opencode-cc.ps1"
  $action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$launcher`""
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
  Register-ScheduledTask -TaskName "opencode-cc" -Action $action -Trigger $trigger -Settings $settings -Description "OpenCode-CC local relay (127.0.0.1:8787)" -Force | Out-Null
  Write-Host "scheduled task 'opencode-cc' registered"
}

# ---- 7. start relay + create the client key ----------------------------------
$health = "http://127.0.0.1:8787/healthz"
$up = $false
try { $up = (Invoke-WebRequest $health -UseBasicParsing -TimeoutSec 3).StatusCode -eq 200 } catch {}
if (-not $up) {
  Start-Process -FilePath "powershell.exe" -ArgumentList @(
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden",
    "-File", (Join-Path (Join-Path $Repo "contrib\windows") "run-opencode-cc.ps1")
  ) | Out-Null
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Seconds 1
    try { if ((Invoke-WebRequest $health -UseBasicParsing -TimeoutSec 3).StatusCode -eq 200) { $up = $true; break } } catch {}
  }
}
if (-not $up) { throw "Relay did not come up. Check: $health" }
Write-Host "relay healthy"

$plainKey = $null
$keyStore = Join-Path $RelayDir "cpa-relay-key.json"
if (Test-Path $keyStore) {
  try { $plainKey = (Get-Content $keyStore -Raw | ConvertFrom-Json).plain_key } catch {}
}
if (-not $plainKey) {
  $body = @{ name = "claude-code" } | ConvertTo-Json
  $resp = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:8787/api/keys" -Headers @{ Authorization = "Bearer $PanelToken" } -ContentType "application/json" -Body $body -TimeoutSec 30
  $plainKey = $resp.plain_key
  Write-Utf8NoBom $keyStore (($resp | ConvertTo-Json -Depth 5) + "`n")
}
if (-not $plainKey) { throw "Could not create a relay client key." }
Write-Host "relay client key ready"

# ---- 8. plugins + reset engine + Telegram config ----------------------------
$pluginsDir = Join-Path $OcDir "plugins"
foreach ($name in @("telegram-usage-alert", "context-prune")) {
  $src = Join-Path $Repo "contrib\opencode\plugins\$name"
  if (Test-Path $src) {
    $dst = Join-Path $pluginsDir $name
    New-Item -ItemType Directory -Force -Path $dst | Out-Null
    Copy-Item (Join-Path $src "*.ts") $dst -Force
  }
}
$scriptsDir = Join-Path $OcDir "scripts"
New-Item -ItemType Directory -Force -Path $scriptsDir | Out-Null
$resetSrc = Join-Path $Repo "scripts\request-reset-windows.mjs"
if (Test-Path $resetSrc) { Copy-Item $resetSrc (Join-Path $scriptsDir "request-reset-windows.mjs") -Force }

if ($TelegramToken) {
  if (-not $TelegramChatId) { throw "Telegram token given but no chat id. Send your bot a message, then re-run." }
  $tg = [ordered]@{
    token            = $TelegramToken
    chatIDs          = @([string]$TelegramChatId)
    message          = "network-reset"
    appendTimestamp  = $false
    cooldownSeconds  = 120
    alertPatterns    = @("free usage limit", "free models work in opencode", "FreeUsageLimitError")
  }
  $tgPath = Join-Path $OcDir "telegram-alert.json"
  Backup-Once $tgPath
  Write-Utf8NoBom $tgPath (($tg | ConvertTo-Json -Depth 6) + "`n")
  Write-Host "Telegram alert configured"

  # Phone reset files (pushed over ADB when a phone is attached). The actual
  # trigger still needs the MacroDroid macro from the quick-start doc:
  #   Notification received (Telegram, text exactly "network-reset")
  #     -> Shell script: /data/local/tmp/opencode-reset.sh   (via Shizuku)
  $phoneDir = Join-Path $Repo "contrib\windows\phone"
  $adbCmd = Get-Command adb -ErrorAction SilentlyContinue
  if ($adbCmd -and (Test-Path $phoneDir)) {
    $serial = (& adb devices | Select-String "device$" | ForEach-Object { ($_ -split "\s+")[0] } | Select-Object -First 1)
    if ($serial) {
      & adb -s $serial push (Join-Path $phoneDir "rish_shizuku.dex") /data/local/tmp/rish_shizuku.dex | Out-Null
      & adb -s $serial push (Join-Path $phoneDir "opencode-reset.sh") /data/local/tmp/opencode-reset.sh | Out-Null
      & adb -s $serial push (Join-Path $phoneDir "shizuku-watchdog.sh") /data/local/tmp/shizuku-watchdog.sh | Out-Null
      & adb -s $serial shell "chmod 755 /data/local/tmp/opencode-reset.sh /data/local/tmp/shizuku-watchdog.sh" | Out-Null
      Write-Host "phone reset files pushed to $serial (MacroDroid macro still required - see quick-start)"
    } else {
      Write-Host "No phone over ADB; phone reset files skipped (push later with adb, see quick-start)."
    }
  }
} else {
  Write-Host "Telegram skipped. Free-limit alerts will appear in the relay log only."
}

# ---- 9. Claude Code settings (merge, never clobber) --------------------------
$claudeDir = Join-Path $HomeDir ".claude"
New-Item -ItemType Directory -Force -Path $claudeDir | Out-Null
$claudeSettingsPath = Join-Path $claudeDir "settings.json"
Backup-Once $claudeSettingsPath
$tmpl = Get-Content (Join-Path $Repo "contrib\windows\templates\claude-settings.json") -Raw | ConvertFrom-Json
$tmpl.env.ANTHROPIC_AUTH_TOKEN = $plainKey
$merged = @{}
if (Test-Path $claudeSettingsPath) {
  try { $parsed = Get-Content $claudeSettingsPath -Raw | ConvertFrom-Json; $merged = ConvertTo-Hashtable $parsed } catch { $merged = @{} }
}
foreach ($k in $tmpl.PSObject.Properties.Name) {
  if ($k -eq "env") {
    if (-not $merged.ContainsKey("env")) { $merged["env"] = @{} }
    foreach ($ek in $tmpl.env.PSObject.Properties.Name) {
      if ($k -eq "env" -and $ek -eq "ANTHROPIC_AUTH_TOKEN" -and $merged["env"].ContainsKey("ANTHROPIC_AUTH_TOKEN")) { continue }
      $merged["env"][$ek] = $tmpl.env.$ek
    }
    if (-not $merged["env"].ContainsKey("ANTHROPIC_AUTH_TOKEN")) { $merged["env"]["ANTHROPIC_AUTH_TOKEN"] = $plainKey }
  } elseif (-not $merged.ContainsKey($k)) {
    $merged[$k] = $tmpl.$k
  }
}
Write-Utf8NoBom $claudeSettingsPath (($merged | ConvertTo-Json -Depth 12) + "`n")
Write-Host "Claude settings merged"

# ---- 10. T3 Code (merge only if settings exist; never clobber) ---------------
$t3Path = Join-Path $HomeDir ".t3\userdata\settings.json"
if (Test-Path $t3Path) {
  Backup-Once $t3Path
  $t3 = ConvertTo-Hashtable (Get-Content $t3Path -Raw | ConvertFrom-Json)
  $inst = ($t3.providerInstances.claudeAgent)
  if (-not $inst) {
    $t3.providerInstances.claudeAgent = @{ driver = "claudeAgent"; displayName = "Claude"; enabled = $true; usageAccess = "allowed"; config = @{} }
    $inst = $t3.providerInstances.claudeAgent
  }
  if (-not $inst.config) { $inst.config = @{} }
  if (-not $inst.config.ContainsKey("binaryPath") -or -not $inst.config["binaryPath"]) {
    $inst.config["binaryPath"] = $WrapperExe
  }
  $custom = Get-Content (Join-Path $Repo "contrib\windows\templates\t3-custom-models.json") -Raw | ConvertFrom-Json
  $existing = @($inst.config["customModels"] | ForEach-Object { $_.slug })
  $mergedModels = @($inst.config["customModels"])
  foreach ($m in $custom) {
    if ($m.slug -notin $existing) { $mergedModels += $m }
  }
  $inst.config["customModels"] = $mergedModels
  Write-Utf8NoBom $t3Path (($t3 | ConvertTo-Json -Depth 20) + "`n")
  Write-Host "T3 Claude provider pointed at claude-oc.exe"
} else {
  Write-Host "T3 settings not found (skipped). If you use T3, re-run after first launch, or set binaryPath manually (see docs/setup/WINDOWS-QUICKSTART.md)."
}

Write-Host ""
if ($VerifyOnly) {
  Write-Host "Verify-only mode: checking Claude models through the relay (no files were changed in this run beyond any earlier install)."
  $claudeCmd = Get-Command claude -ErrorAction SilentlyContinue
  if (-not $claudeCmd) { Write-Warning "claude CLI not on PATH; skipping model checks." }
  else {
    $tests = @(
      @{ Model = "oc/deepseek-v4.1-flash-free"; Expect = "DS-OK" },
      @{ Model = "oc/muse-ember-1.1-free"; Expect = "MUSE-OK" }
    )
    if ($LocalBaseUrl) { $tests += @{ Model = "local/$LocalModelId"; Expect = "LOCAL-OK" } }
    foreach ($t in $tests) {
      Write-Host "--- $($t.Model)"
      $out = & claude --model $t.Model -p "Reply with exactly $($t.Expect)" 2>&1 | Out-String
      Write-Host $out.Trim()
      if ($out -notmatch [regex]::Escape($t.Expect)) { Write-Warning "Expected $($t.Expect) not found for $($t.Model)" }
    }
  }
}

Write-Host "DONE. Verify:"
Write-Host "  claude --model oc/deepseek-v4.1-flash-free -p `"Reply with exactly DS-OK`""
Write-Host "  claude --model oc/muse-ember-1.1-free -p `"Reply with exactly MUSE-OK`""
if ($LocalBaseUrl) {
  Write-Host "  claude --model local/$LocalModelId -p `"Reply with exactly LOCAL-OK`""
}
Write-Host "Reboot test (optional): restart Windows, then run:"
Write-Host "  powershell -NoProfile -ExecutionPolicy Bypass -File .\contrib\windows\setup-windows.ps1 -SkipLocal -SkipTelegram -VerifyOnly"
