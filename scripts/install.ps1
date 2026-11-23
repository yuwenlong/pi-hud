#Requires -Version 5.1
$ErrorActionPreference = "Stop"

$RepoUrl = if ($env:PI_HUB_REPO_URL) { $env:PI_HUB_REPO_URL } else { "https://github.com/yuwenlong/pi-hub.git" }
$InstallDir = if ($env:PI_HUB_INSTALL_DIR) { $env:PI_HUB_INSTALL_DIR } else { Join-Path $HOME ".pi-hub" }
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
    if ((Test-Path -LiteralPath (Join-Path $CandidateRoot "package.json")) -and (Test-Path -LiteralPath (Join-Path $CandidateRoot "bin\pi-hub.mjs"))) {
        $LocalRoot = $CandidateRoot
    }
}

if ($LocalRoot) {
    Write-Host "Using local pi-hub repository at: $LocalRoot" -ForegroundColor Cyan
    & node (Join-Path $LocalRoot "bin\pi-hub.mjs") install @args
    exit $LASTEXITCODE
}

if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    Write-Error "git is required for remote installation."
    exit 1
}

if (Test-Path -LiteralPath (Join-Path $InstallDir ".git")) {
    Write-Host "Updating existing pi-hub installation at $InstallDir..." -ForegroundColor Cyan
    $DirtyStatus = (& git -C $InstallDir status --porcelain)
    if ($LASTEXITCODE -ne 0) {
        Write-Error "Failed to inspect git status in $InstallDir."
        exit 1
    }
    if (-not $ForceReplace -and ($DirtyStatus -join "").Trim().Length -gt 0) {
        Write-Error "Local modifications detected in $InstallDir. Commit/stash them or re-run with --force to discard."
        exit 1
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
} else {
    $ExistingItem = Get-Item -LiteralPath $InstallDir -Force -ErrorAction SilentlyContinue
    if ($null -ne $ExistingItem) {
        $IsPiHubDir = $false
        $PkgPath = Join-Path $InstallDir "package.json"
        if (Test-Path -LiteralPath $PkgPath) {
            try {
                $PkgObj = Get-Content -LiteralPath $PkgPath -Raw -Encoding UTF8 | ConvertFrom-Json
                if ($PkgObj.name -eq "pi-hub") {
                    $IsPiHubDir = $true
                }
            } catch {
                $IsPiHubDir = $false
            }
        }
        if ($IsPiHubDir -or $ForceReplace) {
            Write-Host "Replacing existing non-git pi-hub directory at $InstallDir..." -ForegroundColor Yellow
            $IsReparse = (($ExistingItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)
            if ($IsReparse) {
                if ($ExistingItem.PSIsContainer -or (($ExistingItem.Attributes -band [System.IO.FileAttributes]::Directory) -ne 0)) {
                    [System.IO.Directory]::Delete($InstallDir, $false)
                } else {
                    $ExistingItem.Delete()
                }
            } else {
                Remove-Item -LiteralPath $InstallDir -Recurse -Force
            }
            & git clone --depth 1 $RepoUrl $InstallDir
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        } else {
            Write-Error "$InstallDir already exists and is not a pi-hub git repository. Remove it manually, set PI_HUB_INSTALL_DIR to another path, or re-run with --force."
            exit 1
        }
    } else {
        Write-Host "Cloning pi-hub to $InstallDir..." -ForegroundColor Cyan
        & git clone --depth 1 $RepoUrl $InstallDir
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
}

& node (Join-Path $InstallDir "bin\pi-hub.mjs") install @args
exit $LASTEXITCODE
