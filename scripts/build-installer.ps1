# Build DevDeck Windows GUI binary (with icon + VERSIONINFO) and Inno Setup installer.
param(
    [switch]$SkipFrontend,
    [switch]$SkipInstaller,
    [string]$BuildTime
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$PrevGOOS = $env:GOOS
$PrevGOARCH = $env:GOARCH
Push-Location $Root
try {

$Version = (Get-Content -Raw -Encoding UTF8 (Join-Path $Root 'VERSION')).Trim()
if ($Version -notmatch '^\d+\.\d+\.\d+$') {
    throw "Invalid VERSION format '$Version' (expected SemVer X.Y.Z)."
}
$WinVersion = "$Version.0"
if (-not $BuildTime) {
    $BuildTime = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
}

Write-Host "==> Building DevDeck v$Version (build $BuildTime)" -ForegroundColor Cyan

$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

# 1. Sync web/package.json version cleanly without mangling indentation when already matching
$PkgPath = Join-Path $Root 'web\package.json'
$PkgRaw = Get-Content -Raw -Encoding UTF8 $PkgPath
$Pkg = $PkgRaw | ConvertFrom-Json
if ($Pkg.version -ne $Version) {
    $Updated = [regex]::Replace($PkgRaw, '(?m)^(\s{2}"version"\s*:\s*")[^"]+(")', "`${1}$Version`${2}", 1)
    [System.IO.File]::WriteAllText($PkgPath, $Updated, $Utf8NoBom)
    Write-Host "    Synced web/package.json -> $Version"
}

# 2. Generate brand icons (.ico + PWA PNGs)
Write-Host "==> Generating brand icons..." -ForegroundColor Cyan
$PrevEAP = $ErrorActionPreference
try {
    $ErrorActionPreference = 'Continue'
    python -c "import PIL" *> $null
    $PilExit = $LASTEXITCODE
} finally {
    $ErrorActionPreference = $PrevEAP
}
if ($PilExit -ne 0) {
    throw "Python with Pillow is required to generate icons (pip install pillow)."
}
python (Join-Path $Root 'scripts\generate-icon.py')
if ($LASTEXITCODE -ne 0) { throw "Icon generation failed." }

# 3. Generate Windows resource (.syso) with icon + VERSIONINFO via go-winres
Write-Host "==> Embedding Windows icon & version metadata..." -ForegroundColor Cyan
$WinResDir = Join-Path $Root 'build\winres'
New-Item -ItemType Directory -Force -Path $WinResDir | Out-Null
$VersionStrings = @{
    CompanyName = 'DevDeck'
    FileDescription = 'DevDeck Developer Remote Workspace'
    FileVersion = $Version
    InternalName = 'devdeck.exe'
    LegalCopyright = 'Copyright (c) 2026 DevDeck'
    OriginalFilename = 'devdeck.exe'
    ProductName = 'DevDeck'
    ProductVersion = $Version
}
$WinResJson = @{
    RT_GROUP_ICON = @{
        APP = @{
            '0000' = @(
                '../../assets/icon-16.png',
                '../../assets/icon-24.png',
                '../../assets/icon-32.png',
                '../../assets/icon-48.png',
                '../../assets/icon-64.png',
                '../../assets/icon-128.png',
                '../../assets/icon-256.png'
            )
        }
    }
    RT_MANIFEST = @{
        '#1' = @{
            '0409' = @{
                identity = @{
                    name = 'DevDeck'
                    version = $WinVersion
                }
                description = 'DevDeck - Developer Remote Workspace'
                'minimum-os' = 'win10'
                'execution-level' = 'as invoker'
                'ui-access' = $false
                'auto-elevate' = $false
                'dpi-awareness' = 'per monitor v2'
                'long-path-aware' = $true
            }
        }
    }
    RT_VERSION = @{
        '#1' = @{
            '0000' = @{
                fixed = @{
                    file_version = $WinVersion
                    product_version = $WinVersion
                }
                info = @{
                    '0804' = $VersionStrings
                    '0409' = $VersionStrings
                }
            }
        }
    }
}
$WinResPath = Join-Path $WinResDir 'winres.json'
[System.IO.File]::WriteAllText($WinResPath, ($WinResJson | ConvertTo-Json -Depth 10), $Utf8NoBom)

function Find-Tool {
    param(
        [string]$CommandName,
        [string[]]$Candidates
    )
    $Cmd = Get-Command $CommandName -ErrorAction SilentlyContinue
    if ($Cmd) { return $Cmd.Source }
    return ($Candidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1)
}

$WinResCandidates = @()
$GoBin = (go env GOBIN)
if ($LASTEXITCODE -eq 0 -and $GoBin) {
    $WinResCandidates += Join-Path $GoBin 'go-winres.exe'
}
$GoPaths = (go env GOPATH)
if ($LASTEXITCODE -eq 0 -and $GoPaths) {
    foreach ($Gp in ($GoPaths -split ';')) {
        if ($Gp) { $WinResCandidates += Join-Path $Gp 'bin\go-winres.exe' }
    }
}
$WinResBin = Find-Tool -CommandName 'go-winres' -Candidates $WinResCandidates
if (-not $WinResBin) {
    throw "go-winres not found. Install it with: go install github.com/tc-hib/go-winres@latest"
}
& $WinResBin make --in $WinResPath --out (Join-Path $Root 'cmd\devdeck\rsrc') --arch amd64
if ($LASTEXITCODE -ne 0) { throw "go-winres failed." }

# 4. Build frontend bundle
if (-not $SkipFrontend) {
    Write-Host "==> Building frontend..." -ForegroundColor Cyan
    $WebDir = Join-Path $Root 'web'
    if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) {
        throw "pnpm not found. Install pnpm (npm install -g pnpm) before building."
    }
    if (-not (Test-Path (Join-Path $WebDir 'node_modules'))) {
        pnpm --dir $WebDir install --frozen-lockfile
        if ($LASTEXITCODE -ne 0) { throw "Frontend dependency installation failed." }
    }
    pnpm --dir $WebDir run build
    if ($LASTEXITCODE -ne 0) { throw "Frontend build failed." }
} elseif (-not (Test-Path (Join-Path $Root 'web\dist\index.html'))) {
    throw "web\dist\index.html not found; run without -SkipFrontend first."
}

# 5. Build Windows amd64 GUI binary (no black console window)
Write-Host "==> Building devdeck.exe..." -ForegroundColor Cyan
$env:GOOS = 'windows'
$env:GOARCH = 'amd64'
$LdFlags = "-s -w -H=windowsgui -X devdeck/internal/buildinfo.Version=$Version -X devdeck/internal/buildinfo.BuildTime=$BuildTime"
go build -trimpath -ldflags="$LdFlags" -o (Join-Path $Root 'devdeck.exe') .\cmd\devdeck
if ($LASTEXITCODE -ne 0) { throw "Go build failed." }

# 6. Build Inno Setup installer
if (-not $SkipInstaller) {
    Write-Host "==> Building Windows installer..." -ForegroundColor Cyan
    $Iscc = Find-Tool -CommandName 'ISCC.exe' -Candidates @(
        "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe",
        "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe",
        "$env:ProgramFiles\Inno Setup 6\ISCC.exe"
    )
    if (-not $Iscc) {
        throw "Inno Setup 6 (ISCC.exe) not found."
    }
    & $Iscc "/DAppVersion=$Version" (Join-Path $Root 'installer\devdeck.iss')
    if ($LASTEXITCODE -ne 0) { throw "Inno Setup compilation failed." }
    $InstallerPath = Join-Path $Root "dist\DevDeck-Setup-$Version.exe"
    Write-Host "==> Installer ready: $InstallerPath" -ForegroundColor Green
}
} finally {
    if ($null -eq $PrevGOOS) { Remove-Item Env:GOOS -ErrorAction SilentlyContinue } else { $env:GOOS = $PrevGOOS }
    if ($null -eq $PrevGOARCH) { Remove-Item Env:GOARCH -ErrorAction SilentlyContinue } else { $env:GOARCH = $PrevGOARCH }
    Pop-Location
}
