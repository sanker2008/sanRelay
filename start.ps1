param(
    [string]$Address = 'auto',
    [ValidateRange(1024, 65535)][int]$Port = 8765,
    [string]$Workspace = $PSScriptRoot,
    [string]$CodexExe = $env:CODEX_LINK_EXECUTABLE,
    [switch]$Background,
    [switch]$RestartSharedBackend
)

$ErrorActionPreference = 'Stop'
function Read-RestartState([string]$file) {
    try { Get-Content -LiteralPath $file -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json }
    catch { return $null }
}

if ($RestartSharedBackend) {
    $previousFile = Join-Path $PSScriptRoot ".runtime/service-$Port.json"
    $previous = Read-RestartState $previousFile
    if ($previous) {
        # Older backends stored just the control token. Recover arguments from
        # this project's running Node process before stopping it for the upgrade.
        $webFile = Join-Path $PSScriptRoot ".runtime/web-$Port.json"
        if (-not $previous.workspace -and ($webState = Read-RestartState $webFile) -and $webState.pid) {
            $backend = Get-CimInstance Win32_Process -Filter ("ProcessId=" + [int]$webState.pid) -ErrorAction SilentlyContinue
            $entry = [regex]::Escape((Join-Path $PSScriptRoot 'server.mjs'))
            $argsPattern = '(?:^|\s)"?' + $entry + '"?\s+--host\s+\S+\s+--port\s+' + $Port +
                '\s+--workspace\s+(?:"(?<workspace>[^"]+)"|(?<workspace>\S+))\s+--codex\s+(?:"(?<exe>[^"]+)"|(?<exe>\S+))\s*$'
            if ($backend.Name -eq 'node.exe' -and $backend.CommandLine -match $argsPattern) {
                $previous = @{ workspace = $Matches.workspace; codexOverride = $Matches.exe }
                $settingsFile = Join-Path $PSScriptRoot '.runtime/settings.json'
                if ((Read-RestartState $settingsFile).codexExe) {
                    $previous.codexOverride = $null
                }
            }
        }
        if (-not $PSBoundParameters.ContainsKey('Workspace') -and $previous.workspace) {
            $Workspace = $previous.workspace
        }
        if (-not $PSBoundParameters.ContainsKey('CodexExe') -and $previous.codexOverride) {
            $CodexExe = $previous.codexOverride
        }
    }
    & (Join-Path $PSScriptRoot 'stop.ps1') -Port $Port -SharedBackend
    for ($attempt = 0; $attempt -lt 20; $attempt++) {
        if (-not (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)) { break }
        Start-Sleep -Milliseconds 150
    }
}

& node (Join-Path $PSScriptRoot 'lib/service-control.mjs') start $Port $Address
if ($LASTEXITCODE -eq 0) { return }
if ($LASTEXITCODE -ne 2) { throw 'Could not start the Codex Link web service.' }

if ($Background) {
    if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) {
        throw "Port $Port is already in use."
    }
    $runtimeDir = Join-Path $PSScriptRoot '.runtime'
    New-Item -ItemType Directory -Path $runtimeDir -Force | Out-Null
    $arguments = @(
        '-NoProfile', '-File', ('"' + $PSCommandPath + '"'), '-Address', $Address,
        '-Port', $Port, '-Workspace', ('"' + (Resolve-Path -LiteralPath $Workspace).ProviderPath + '"')
    )
    if ($CodexExe) { $arguments += @('-CodexExe', ('"' + $CodexExe + '"')) }
    $serverLog = Join-Path $runtimeDir 'server.log'
    $previousInitialPin = $env:CODEX_LINK_INITIAL_PIN
    if (-not (Test-Path -LiteralPath (Join-Path $runtimeDir "pairing-$Port.json")) -and
        (Test-Path -LiteralPath $serverLog)) {
        $startup = Get-Content -LiteralPath $serverLog -Encoding UTF8 -TotalCount 1
        $lastLine = Get-Content -LiteralPath $serverLog -Encoding UTF8 -Tail 1
        if ($startup -match ('http://[0-9.]+:' + $Port + '\s*$') -and
            $lastLine -match '^\D+([0-9]{8})(?:\D.*)?$') {
            $env:CODEX_LINK_INITIAL_PIN = $Matches[1]
        }
    }
    try {
        $launcher = Start-Process -FilePath (Get-Process -Id $PID).Path -ArgumentList $arguments -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru `
            -RedirectStandardOutput $serverLog -RedirectStandardError (Join-Path $runtimeDir 'server-error.log')
    } finally {
        $env:CODEX_LINK_INITIAL_PIN = $previousInitialPin
    }
    Set-Content -LiteralPath (Join-Path $runtimeDir 'launcher.pid') -Value $launcher.Id -Encoding Ascii
    return
}

$codexOverride = $CodexExe
$settingsPath = Join-Path $PSScriptRoot '.runtime/settings.json'
if (-not $CodexExe -and (Test-Path $settingsPath)) {
    $CodexExe = (Get-Content -LiteralPath $settingsPath -Raw -Encoding UTF8 | ConvertFrom-Json).codexExe
}
if (-not $CodexExe) { $CodexExe = $env:CODEX_LAN_EXECUTABLE }

if (-not $CodexExe) {
    try { $package = Get-AppxPackage -Name 'OpenAI.Codex' -ErrorAction Stop | Sort-Object Version -Descending | Select-Object -First 1 }
    catch { $package = $null }
    if ($package) {
        $bundled = Join-Path $package.InstallLocation 'app/resources/codex.exe'
        if (Test-Path -LiteralPath $bundled -PathType Leaf) {
            try {
                & $bundled --version 2>$null | Out-Null
                if ($LASTEXITCODE -eq 0) { $CodexExe = $bundled }
            } catch {
                # Some Store installations allow reading the file but block direct execution.
            }
        }
    }
    if (-not $CodexExe) {
        $command = Get-Command codex.exe -ErrorAction SilentlyContinue
        if ($command) { $CodexExe = $command.Source }
    }
    if (-not $CodexExe) {
        $bin = Join-Path $env:LOCALAPPDATA 'OpenAI/Codex/bin'
        $candidate = Get-ChildItem -Path "$bin/*/codex.exe" -File -ErrorAction SilentlyContinue |
            Sort-Object LastWriteTime -Descending | Select-Object -First 1
        if ($candidate) { $CodexExe = $candidate.FullName }
    }
}

if (-not $CodexExe) {
    throw 'Could not find codex.exe. Pass -CodexExe with the full path to the Codex binary.'
}

$workspacePath = (Resolve-Path -LiteralPath $Workspace).ProviderPath
$serverArgs = @('--host', $Address, '--port', $Port, '--workspace', $workspacePath, '--codex', $CodexExe)
if (-not $codexOverride) { $serverArgs += '--auto-codex' }
& node (Join-Path $PSScriptRoot 'server.mjs') @serverArgs
exit $LASTEXITCODE
