param([uri]$RelayOrigin, [switch]$WithGlass)
$ErrorActionPreference = 'Stop'
if ($RelayOrigin -and ($RelayOrigin.Scheme -ne 'https' -or $RelayOrigin.AbsolutePath -ne '/' -or $RelayOrigin.Query -or $RelayOrigin.UserInfo -or $RelayOrigin.Fragment)) { throw 'Expected an HTTPS relay origin.' }
$root = Split-Path -Parent $PSScriptRoot
$temp = Join-Path ([IO.Path]::GetTempPath()) ('codex-link-package-' + [guid]::NewGuid())
$stage = Join-Path $temp 'files'
$dist = Join-Path $root 'dist'
New-Item -ItemType Directory -Path $stage,$dist,(Join-Path $stage 'runtime') -Force | Out-Null
try {
    & (Join-Path $PSScriptRoot 'build.ps1') -WithGlass:$WithGlass -OutputDirectory $stage
    if ($LASTEXITCODE) { throw 'Desktop build failed.' }
    foreach ($name in @('web','lib','start.ps1','stop.ps1','open-desktop.ps1','server.mjs','package.json','package-lock.json')) {
        Copy-Item -LiteralPath (Join-Path $root $name) -Destination $stage -Recurse
    }
    Copy-Item (Get-Command node.exe).Source (Join-Path $stage 'runtime/node.exe')
    $license = Join-Path (Split-Path (Get-Command node.exe).Source) 'LICENSE'
    if (Test-Path $license) { Copy-Item $license (Join-Path $stage 'runtime/LICENSE') }
    else {
        $version = & node.exe --version
        Invoke-WebRequest -UseBasicParsing -Uri "https://raw.githubusercontent.com/nodejs/node/$version/LICENSE" -OutFile (Join-Path $stage 'runtime/LICENSE')
    }
    Push-Location $stage
    try { & npm.cmd ci --omit=dev --no-audit --no-fund; if ($LASTEXITCODE) { throw 'Dependency installation failed.' } } finally { Pop-Location }
    $distribution = @{}
    if ($RelayOrigin) { $distribution.relayOrigin = $RelayOrigin.GetLeftPart('Authority') }
    # Always replace the previous distribution configuration during upgrades.
    [IO.File]::WriteAllText((Join-Path $stage 'distribution.json'), ($distribution | ConvertTo-Json))
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = Join-Path $temp 'payload.zip'
    [IO.Compression.ZipFile]::CreateFromDirectory($stage,$zip)
    $compiler = Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
    $output = Join-Path $dist 'Codex-Link-Setup.exe'
    & $compiler /nologo /target:winexe /optimize+ /codepage:65001 "/out:$output" "/resource:$zip,payload.zip" "/win32manifest:$(Join-Path $PSScriptRoot 'app.manifest')" "/win32icon:$(Join-Path $PSScriptRoot 'CodexLink.ico')" /reference:System.IO.Compression.dll /reference:System.IO.Compression.FileSystem.dll /reference:System.Windows.Forms.dll /reference:Microsoft.CSharp.dll (Join-Path $PSScriptRoot 'Setup.cs')
    if ($LASTEXITCODE) { throw 'Installer build failed.' }
} finally {
    if ((Split-Path -Parent ([IO.Path]::GetFullPath($temp))).TrimEnd('\') -eq ([IO.Path]::GetTempPath()).TrimEnd('\') -and (Split-Path -Leaf $temp) -like 'codex-link-package-*') { Remove-Item -LiteralPath $temp -Recurse -Force }
}
