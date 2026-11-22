param(
    [ValidateRange(1024, 65535)][int]$Port = 8765,
    [switch]$SharedBackend
)

$ErrorActionPreference = 'Stop'
if (-not $SharedBackend -and (Get-Command node -ErrorAction SilentlyContinue)) {
    & node (Join-Path $PSScriptRoot 'lib/service-control.mjs') stop $Port
    if ($LASTEXITCODE -eq 0) {
        Write-Output "Codex Link web service stopped (port $Port)."
        return
    }
    if ($LASTEXITCODE -ne 2) { throw 'Could not stop the Codex Link web service.' }
}
$project = Get-Item -LiteralPath $PSScriptRoot
$roots = @($project.FullName)
$alternateName = switch ($project.Name) {
    'codex-link' { 'codex-lan' }
    'codex-lan' { 'codex-link' }
}
if ($alternateName) {
    $alternate = Get-Item -LiteralPath (Join-Path $project.Parent.FullName $alternateName) -ErrorAction SilentlyContinue
    if ($alternate -and (
        ($project.LinkType -eq 'Junction' -and $project.Target -contains $alternate.FullName) -or
        ($alternate.LinkType -eq 'Junction' -and $alternate.Target -contains $project.FullName)
    )) {
        $roots += $alternate.FullName
    }
}
$entryPoints = ($roots | ForEach-Object { [regex]::Escape((Join-Path $_ 'server.mjs')) }) -join '|'
$processes = if ($SharedBackend) {
    $state = Join-Path $PSScriptRoot ('.runtime/web-' + $Port + '.json')
    if (Test-Path -LiteralPath $state -PathType Leaf) {
        (Get-Content -LiteralPath $state -Encoding UTF8 -Raw | ConvertFrom-Json).pid
    }
} else {
    (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue).OwningProcess
}
foreach ($processId in $processes | Where-Object { $_ -is [ValueType] -and $_ -gt 0 } | Select-Object -Unique) {
    $process = Get-CimInstance Win32_Process -Filter "ProcessId=$processId"
    $isProjectBackend = $process.Name -eq 'node.exe' -and
        $process.CommandLine -match ('(?:^|\s)"?(?:' + $entryPoints + ')"?(?:\s|$)')
    if ($isProjectBackend -and (-not $SharedBackend -or $process.CommandLine -match ('(?:^|\s)--port\s+"?' + $Port + '"?(?:\s|$)'))) {
        Stop-Process -Id $processId -ErrorAction Stop
        $running = Get-Process -Id $processId -ErrorAction SilentlyContinue
        if ($running) { Wait-Process -InputObject $running -Timeout 8 -ErrorAction Stop }
        Write-Output "Codex Link stopped (port $Port)."
        return
    }
}
if ($SharedBackend -and $processes -and (Get-Process -Id $processes -ErrorAction SilentlyContinue)) {
    throw 'The running shared backend could not be identified for this project and port.'
}
Write-Output "No Codex Link instance found for this project on port $Port."
