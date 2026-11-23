#Requires -Version 5.1
$ErrorActionPreference = "Stop"

$InstallDir = if ($env:PI_HUB_INSTALL_DIR -and $env:PI_HUB_INSTALL_DIR.Trim()) {
    $env:PI_HUB_INSTALL_DIR.Trim()
} else {
    Join-Path $HOME ".pi-hub"
}

$CliBin = $null
if ($PSScriptRoot -and (Test-Path -LiteralPath (Join-Path $PSScriptRoot "bin\pi-hub.mjs"))) {
    $CliBin = Join-Path $PSScriptRoot "bin\pi-hub.mjs"
} elseif (Test-Path -LiteralPath (Join-Path $InstallDir "bin\pi-hub.mjs")) {
    $CliBin = Join-Path $InstallDir "bin\pi-hub.mjs"
}

$Purge = ($args -contains "--purge")

$UseNodeCli = $false
if ($CliBin -and (Get-Command node -ErrorAction SilentlyContinue)) {
    $NodeVersionRaw = (& node -p "process.versions.node" 2>$null)
    if ($LASTEXITCODE -eq 0 -and $NodeVersionRaw) {
        $VersionParts = $NodeVersionRaw.Trim().Split('.')
        $NodeMajor = 0
        $NodeMinor = 0
        [void][int]::TryParse($VersionParts[0], [ref]$NodeMajor)
        if ($VersionParts.Length -gt 1) {
            [void][int]::TryParse($VersionParts[1], [ref]$NodeMinor)
        }
        if ($NodeMajor -gt 22 -or ($NodeMajor -eq 22 -and $NodeMinor -ge 18)) {
            $UseNodeCli = $true
        }
    }
}

if ($UseNodeCli) {
    & node $CliBin uninstall @args
    if ($LASTEXITCODE -ne 0) {
        exit $LASTEXITCODE
    }
} else {
    $TargetArg = "both"
    for ($i = 0; $i -lt $args.Count; $i++) {
        $argStr = [string]$args[$i]
        if ($argStr.StartsWith("--target=")) {
            $TargetArg = $argStr.Substring("--target=".Length)
        } elseif ($argStr -eq "--target") {
            if (($i + 1) -lt $args.Count) {
                $i++
                $TargetArg = [string]$args[$i]
            } else {
                $TargetArg = ""
            }
        }
    }

    $TargetLower = $TargetArg.Trim().ToLowerInvariant()
    if ($TargetLower -notin @("auto", "pi", "omp", "both")) {
        Write-Error "Invalid --target `"$TargetArg`". Expected one of: auto, pi, omp, both."
        exit 1
    }

    $RemovePi = $TargetLower -in @("pi", "both", "auto")
    $RemoveOmp = $TargetLower -in @("omp", "both", "auto")

    $PiAgentDir = if ($env:PI_CODING_AGENT_DIR -and $env:PI_CODING_AGENT_DIR.Trim()) {
        $env:PI_CODING_AGENT_DIR.Trim()
    } else {
        Join-Path $HOME ".pi\agent"
    }

    $OmpAgentDir = if ($env:OMP_AGENT_DIR -and $env:OMP_AGENT_DIR.Trim()) {
        $env:OMP_AGENT_DIR.Trim()
    } elseif ($env:OMP_HOME -and $env:OMP_HOME.Trim()) {
        Join-Path $env:OMP_HOME.Trim() "agent"
    } else {
        Join-Path $HOME ".omp\agent"
    }

    $Links = @()
    $DataDirs = @()
    if ($RemovePi) {
        $Links += (Join-Path $PiAgentDir "extensions\pi-hub")
        $DataDirs += (Join-Path $PiAgentDir "pi-hub")
    }
    if ($RemoveOmp) {
        $Links += (Join-Path $OmpAgentDir "extensions\pi-hub")
        $DataDirs += (Join-Path $OmpAgentDir "pi-hub")
    }

    foreach ($Link in $Links) {
        $Item = Get-Item -LiteralPath $Link -Force -ErrorAction SilentlyContinue
        if ($null -ne $Item) {
            $IsReparse = (($Item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)
            if ($IsReparse) {
                if ($Item.PSIsContainer -or (($Item.Attributes -band [System.IO.FileAttributes]::Directory) -ne 0)) {
                    [System.IO.Directory]::Delete($Link, $false)
                } else {
                    $Item.Delete()
                }
            } elseif ($Item.PSIsContainer) {
                [System.IO.Directory]::Delete($Link, $true)
            } else {
                $Item.Delete()
            }
            Write-Host "Removed $Link"
        }
    }

    if ($Purge) {
        if ($env:PI_HUB_DIR -and $env:PI_HUB_DIR.Trim()) {
            $DataDirs += $env:PI_HUB_DIR.Trim()
        }
        foreach ($DataDir in ($DataDirs | Select-Object -Unique)) {
            $DataItem = Get-Item -LiteralPath $DataDir -Force -ErrorAction SilentlyContinue
            if ($null -ne $DataItem) {
                $DataIsReparse = (($DataItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)
                if ($DataIsReparse -and $DataItem.PSIsContainer) {
                    [System.IO.Directory]::Delete($DataDir, $false)
                } elseif ($DataIsReparse) {
                    $DataItem.Delete()
                } else {
                    Remove-Item -LiteralPath $DataDir -Recurse -Force
                }
                Write-Host "Purged $DataDir"
            }
        }
    }
}

if ($Purge) {
    $InstallItem = Get-Item -LiteralPath $InstallDir -Force -ErrorAction SilentlyContinue
    if ($null -ne $InstallItem) {
        $InstallIsReparse = (($InstallItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)
        if ($InstallIsReparse -and $InstallItem.PSIsContainer) {
            [System.IO.Directory]::Delete($InstallDir, $false)
        } elseif ($InstallIsReparse) {
            $InstallItem.Delete()
        } else {
            Remove-Item -LiteralPath $InstallDir -Recurse -Force
        }
        Write-Host "Removed $InstallDir"
    }
}
