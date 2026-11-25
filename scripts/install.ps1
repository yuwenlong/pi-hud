#Requires -Version 5.1
$ErrorActionPreference = "Stop"

$RepoUrl = if ($env:PI_HUD_REPO_URL) { $env:PI_HUD_REPO_URL } elseif ($env:PI_HUB_REPO_URL) { $env:PI_HUB_REPO_URL } else { "https://github.com/yuwenlong/pi-hud.git" }
$InstallDir = if ($env:PI_HUD_INSTALL_DIR) { $env:PI_HUD_INSTALL_DIR } elseif ($env:PI_HUB_INSTALL_DIR) { $env:PI_HUB_INSTALL_DIR } else { Join-Path $HOME ".pi-hud" }
$ForceReplace = ($args -contains "--force") -or ($args -contains "-f")

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Error "Node.js (>=22.18.0) is required but was not found in PATH."
    exit 1
}

$NodeVersionRaw = (& node -p "process.versions.node" 2>$null)
if ($LASTEXITCODE -ne 0 -or -not $NodeVersionRaw) {
    Write-Error "Failed to detect Node.js version. Node.js (>=22.18.0) is required."
    exit 1
}
$VersionParts = $NodeVersionRaw.Trim().Split('.')
$NodeMajor = 0
$NodeMinor = 0
[void][int]::TryParse($VersionParts[0], [ref]$NodeMajor)
if ($VersionParts.Length -gt 1) {
    [void][int]::TryParse($VersionParts[1], [ref]$NodeMinor)
}
if ($NodeMajor -lt 22 -or ($NodeMajor -eq 22 -and $NodeMinor -lt 18)) {
    Write-Error "Node.js >= 22.18.0 is required (found v$($NodeVersionRaw.Trim()))."
    exit 1
}

$LocalRoot = $null
if ($PSScriptRoot) {
    $CandidateRoot = Split-Path -Parent $PSScriptRoot
    if ((Test-Path -LiteralPath (Join-Path $CandidateRoot "package.json")) -and (Test-Path -LiteralPath (Join-Path $CandidateRoot "bin\pi-hud.mjs"))) {
        $LocalRoot = $CandidateRoot
    }
}

if ($LocalRoot) {
    Write-Host "Using local pi-hud repository at: $LocalRoot" -ForegroundColor Cyan
    & node (Join-Path $LocalRoot "bin\pi-hud.mjs") install @args
    exit $LASTEXITCODE
}

if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    Write-Error "git is required for remote installation."
    exit 1
}

if (Test-Path -LiteralPath (Join-Path $InstallDir ".git")) {
    $Package = $null
    try {
        $Package = Get-Content -LiteralPath (Join-Path $InstallDir "package.json") -Raw -Encoding UTF8 | ConvertFrom-Json
    } catch {
        $Package = $null
    }
    if (($Package.name -notin @("pi-hud", "pi-hub")) -or ("./index.ts" -notin @($Package.pi.extensions))) {
        Write-Error "$InstallDir is not a pi-hud checkout. Set PI_HUD_INSTALL_DIR to a different path."
        exit 1
    }
    Write-Host "Updating existing pi-hud installation at $InstallDir..." -ForegroundColor Cyan
    $DirtyStatus = (& git -C $InstallDir status --porcelain)
    if ($LASTEXITCODE -ne 0) {
        Write-Error "Failed to inspect git status in $InstallDir."
        exit 1
    }
    if (-not $ForceReplace -and ($DirtyStatus -join "").Trim().Length -gt 0) {
        Write-Error "Local modifications detected in $InstallDir. Stash them or re-run with --force to discard."
        exit 1
    }
    $LocalHead = (& git -C $InstallDir rev-parse --verify HEAD)
    if ($LASTEXITCODE -ne 0) {
        Write-Error "Failed to resolve HEAD in $InstallDir."
        exit 1
    }
    & git -C $InstallDir merge-base --is-ancestor $LocalHead refs/remotes/origin/main
    if ($LASTEXITCODE -ne 0) {
        # A previous shallow fetch may have moved origin/main before reset ran.
        $UpstreamTips = (& git -C $InstallDir reflog show --format=%H refs/remotes/origin/main refs/remotes/origin/HEAD)
        if ($LASTEXITCODE -ne 0 -or $LocalHead -cnotin $UpstreamTips) {
            Write-Error "Cannot confirm that origin/main contains all local commits in $InstallDir. Update this checkout manually."
            exit 1
        }
    }
    & git -C $InstallDir fetch --depth 1 origin main
    if ($LASTEXITCODE -ne 0) {
        Write-Error "Failed to fetch origin/main in $InstallDir."
        exit 1
    }
    & git -C $InstallDir reset --hard origin/main
    if ($LASTEXITCODE -ne 0) {
        Write-Error "Failed to reset $InstallDir to origin/main."
        exit 1
    }
} elseif ($null -ne (Get-Item -LiteralPath $InstallDir -Force -ErrorAction SilentlyContinue)) {
    Write-Error "$InstallDir already exists. Run the script from a pi-hud checkout or set PI_HUD_INSTALL_DIR to a different path."
    exit 1
} else {
    Write-Host "Cloning pi-hud to $InstallDir..." -ForegroundColor Cyan
    # Keep local tag refs distinct from installer-owned refs.
    & git clone --depth 1 --no-tags $RepoUrl $InstallDir
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    Set-Content -LiteralPath (Join-Path $InstallDir ".git\pi-hud-managed") -Value "pi-hud" -Encoding Ascii
}

& node (Join-Path $InstallDir "bin\pi-hud.mjs") install @args
exit $LASTEXITCODE
