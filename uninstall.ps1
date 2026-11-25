#Requires -Version 5.1
$ErrorActionPreference = "Stop"

function Resolve-PhysicalDirectory([string]$Directory, [int]$Depth = 0) {
    if (!$Directory -or $Depth -gt 64) { return }
    try {
        $Full = [IO.Path]::GetFullPath($Directory)
        $Parent = Split-Path -Parent $Full
        $Item = Get-Item -LiteralPath $Full -Force -ErrorAction SilentlyContinue
        if ($null -ne $Item -and ($Item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            $Target = @($Item.Target)[0]
            if (!$Target) { return }
            if (![IO.Path]::IsPathRooted($Target)) { $Target = Join-Path $Parent $Target }
            return Resolve-PhysicalDirectory $Target ($Depth + 1)
        }
        if (!$Parent -or $Parent -eq $Full -or $Full -eq [IO.Path]::GetPathRoot($Full)) { return $Full }
        $PhysicalParent = Resolve-PhysicalDirectory $Parent ($Depth + 1)
        if ($PhysicalParent) { return Join-Path $PhysicalParent (Split-Path -Leaf $Full) }
    } catch {
        return
    }
}

function Read-OmpProfile([string]$Value) {
    if (!$Value) { return }
    $Name = $Value.Trim()
    if ($Name -cne "default" -and $Name -cmatch '^[a-z0-9][a-z0-9._-]{0,63}$' -and
        $Name -cnotmatch '(\.$|^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$))') { return $Name }
}

$InstallDir = if ($env:PI_HUD_INSTALL_DIR -and $env:PI_HUD_INSTALL_DIR.Trim()) {
    $env:PI_HUD_INSTALL_DIR.Trim()
} elseif ($env:PI_HUB_INSTALL_DIR -and $env:PI_HUB_INSTALL_DIR.Trim()) {
    $env:PI_HUB_INSTALL_DIR.Trim()
} else {
    Join-Path $HOME ".pi-hud"
}

$CliBin = $null
if ($PSScriptRoot -and (Test-Path -LiteralPath (Join-Path $PSScriptRoot "bin\pi-hud.mjs"))) {
    $CliBin = Join-Path $PSScriptRoot "bin\pi-hud.mjs"
} elseif (Test-Path -LiteralPath (Join-Path $InstallDir "bin\pi-hud.mjs")) {
    $CliBin = Join-Path $InstallDir "bin\pi-hud.mjs"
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

    $OmpConfigName = if ($env:PI_CONFIG_DIR) { $env:PI_CONFIG_DIR } else { ".omp" }
    $OmpProfile = if ($null -ne $env:OMP_PROFILE) { Read-OmpProfile $env:OMP_PROFILE } else { Read-OmpProfile $env:PI_PROFILE }
    $LegacyProfile = Read-OmpProfile $env:PI_PROFILE
    $OmpConfigRoot = Join-Path $HOME $OmpConfigName
    $LegacyAgent = if ($LegacyProfile) { Join-Path $OmpConfigRoot "profiles\$LegacyProfile\agent" }
    $OmpAgentDir = if ($env:OMP_AGENT_DIR -and $env:OMP_AGENT_DIR.Trim()) {
        $env:OMP_AGENT_DIR.Trim()
    } elseif ($env:OMP_HOME -and $env:OMP_HOME.Trim()) {
        Join-Path $env:OMP_HOME.Trim() "agent"
    } elseif ($OmpProfile) {
        Join-Path $OmpConfigRoot "profiles\$OmpProfile\agent"
    } elseif ($env:PI_CODING_AGENT_DIR -and $env:PI_CODING_AGENT_DIR -cne $LegacyAgent) {
        $PiAgentDir
    } else {
        Join-Path $OmpConfigRoot "agent"
    }

    $PiPhysical = Resolve-PhysicalDirectory $PiAgentDir
    $OmpPhysical = Resolve-PhysicalDirectory $OmpAgentDir
    $SharedAgentDir = !$PiPhysical -or !$OmpPhysical -or $PiPhysical -eq $OmpPhysical
    $Links = @()
    if ($RemovePi -and (!$SharedAgentDir -or $RemoveOmp)) {
        $Links += (Join-Path $PiAgentDir "extensions\pi-hud")
    }
    if ($RemoveOmp -and (!$SharedAgentDir -or $RemovePi)) {
        $Links += (Join-Path $OmpAgentDir "extensions\pi-hud")
    }

    $KnownCheckout = if ($CliBin) { Resolve-PhysicalDirectory (Split-Path -Parent (Split-Path -Parent $CliBin)) }
    foreach ($Link in $Links) {
        $Item = Get-Item -LiteralPath $Link -Force -ErrorAction SilentlyContinue
        if ($null -ne $Item -and (Test-Path -LiteralPath (Join-Path $Link "bin\pi-hud.mjs") -PathType Leaf) -and (Test-Path -LiteralPath (Join-Path $Link "package.json") -PathType Leaf)) {
            $IsReparse = (($Item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)
            if ($IsReparse) {
                $Checkout = Resolve-PhysicalDirectory $Link
                if (!$Checkout -or !$KnownCheckout -or $Checkout -ne $KnownCheckout) {
                    continue
                }
                foreach ($Skill in @("hud", "hud-config")) {
                    $SkillLink = Join-Path (Split-Path -Parent (Split-Path -Parent $Link)) "skills\pi-$Skill"
                    $SkillItem = Get-Item -LiteralPath $SkillLink -Force -ErrorAction SilentlyContinue
                    if ($Checkout -and $null -ne $SkillItem -and $SkillItem.PSIsContainer -and
                        ($SkillItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -and
                        ((Resolve-PhysicalDirectory $SkillLink) -eq (Join-Path $Checkout "skills\$Skill"))) {
                        [System.IO.Directory]::Delete($SkillLink, $false)
                    }
                }
                if ($Item.PSIsContainer -or (($Item.Attributes -band [System.IO.FileAttributes]::Directory) -ne 0)) {
                    [System.IO.Directory]::Delete($Link, $false)
                } else {
                    $Item.Delete()
                }
                Write-Host "Removed $Link"
            }
        }
    }

    if ($Purge) {
        Write-Warning "Node.js >= 22.18.0 and the pi-hud CLI are required to verify and purge configuration, cache, and checkout files."
    }
}
