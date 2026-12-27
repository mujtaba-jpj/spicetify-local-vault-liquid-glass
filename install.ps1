[CmdletBinding()]
param(
    [switch]$VaultOnly,
    [switch]$ThemeOnly,
    [switch]$NoTheme,
    [switch]$Link,
    [switch]$NoAgent,
    [switch]$InstallDeps,
    [switch]$Help,
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$ExtraArgs
)

$ErrorActionPreference = "Stop"

foreach ($arg in $ExtraArgs) {
    switch ($arg) {
        "--vault-only"   { $VaultOnly = $true }
        "--theme-only"   { $ThemeOnly = $true }
        "--no-theme"     { $NoTheme = $true }
        "--link"         { $Link = $true }
        "--no-agent"     { $NoAgent = $true }
        "--install-deps" { $InstallDeps = $true }
        "--help"         { $Help = $true }
        "-h"             { $Help = $true }
        default {
            Write-Warning "Ignoring unrecognized argument: $arg"
        }
    }
}

if ($Help) {
    @"
Usage: .\install.ps1 [options]
  -VaultOnly    (--vault-only)    Install Local Vault app, extension, and companion only (skip theme)
  -ThemeOnly    (--theme-only)    Install Apple Music Liquid Glass Pro theme only (skip Local Vault)
  -NoTheme      (--no-theme)      Install theme files without switching your active Spicetify theme
  -Link         (--link)          Create directory junctions instead of copying (great for live edits; no admin needed)
  -NoAgent      (--no-agent)      Skip creating the background logon task for the companion server
  -InstallDeps  (--install-deps)  Attempt to auto-install missing Python / yt-dlp / ffmpeg via winget
  -Help         (-h, --help)      Show this help message
"@
    exit 0
}

if ($VaultOnly -and $ThemeOnly) {
    Write-Error "Cannot combine -VaultOnly (--vault-only) and -ThemeOnly (--theme-only)."
    exit 1
}

$RootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$InstallVault = -not $ThemeOnly
$InstallThemeFiles = -not $VaultOnly
$ApplyTheme = (-not $VaultOnly) -and (-not $NoTheme)
$InstallAgent = (-not $ThemeOnly) -and (-not $NoAgent)

function Find-SpicetifyBinary {
    $cmd = Get-Command spicetify -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source -and (Test-Path $cmd.Source)) {
        return $cmd.Source
    }
    $candidates = @(
        (Join-Path $env:LOCALAPPDATA "spicetify\spicetify.exe"),
        (Join-Path $env:USERPROFILE "scoop\shims\spicetify.exe"),
        (Join-Path $env:USERPROFILE ".spicetify\spicetify.exe")
    )
    foreach ($c in $candidates) {
        if ($c -and (Test-Path $c)) {
            return $c
        }
    }
    return $null
}

function Find-ToolBinary {
    param([string]$Name)
    $cmd = Get-Command $Name -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source -and (Test-Path $cmd.Source)) {
        return $cmd.Source
    }
    $dirs = @(
        (Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Links"),
        (Join-Path $env:USERPROFILE "scoop\shims"),
        "C:\ProgramData\chocolatey\bin",
        "C:\ffmpeg\bin"
    )
    foreach ($d in $dirs) {
        foreach ($ext in @(".exe", ".cmd", ".bat")) {
            $cand = Join-Path $d ($Name + $ext)
            if (Test-Path $cand) {
                return $cand
            }
        }
    }
    return $null
}

function Find-PythonExecutables {
    $pyExe = $null
    $pyCmd = Get-Command python -ErrorAction SilentlyContinue
    if ($pyCmd -and $pyCmd.Source -and ($pyCmd.Source -notlike "*\WindowsApps\python.exe")) {
        $pyExe = $pyCmd.Source
    }
    if (-not $pyExe) {
        $pyLauncher = Get-Command py -ErrorAction SilentlyContinue
        if ($pyLauncher) {
            try {
                $out = & py -3 -c "import sys; print(sys.executable)" 2>$null
                if ($LASTEXITCODE -eq 0 -and $out -and (Test-Path $out.Trim())) {
                    $pyExe = $out.Trim()
                }
            } catch {}
        }
    }
    if (-not $pyExe) {
        $pyRoot = Join-Path $env:LOCALAPPDATA "Programs\Python"
        if (Test-Path $pyRoot) {
            $found = Get-ChildItem -Path $pyRoot -Filter "python.exe" -Recurse -Depth 2 -ErrorAction SilentlyContinue |
                Sort-Object {
                    $dirName = Split-Path -Leaf (Split-Path -Parent $_.FullName)
                    if ($dirName -match '^Python(\d)(\d+)$') {
                        ([int]$Matches[1] * 1000) + [int]$Matches[2]
                    } else {
                        0
                    }
                } -Descending | Select-Object -First 1
            if ($found) { $pyExe = $found.FullName }
        }
    }

    $pywExe = $null
    if ($pyExe) {
        $sibling = Join-Path (Split-Path -Parent $pyExe) "pythonw.exe"
        if (Test-Path $sibling) {
            $pywExe = $sibling
        } else {
            $pywExe = $pyExe
        }
    }
    return @{ Python = $pyExe; PythonW = $pywExe }
}

function Remove-DestinationSafely {
    param([string]$TargetPath)
    if (-not (Test-Path -LiteralPath $TargetPath)) {
        return
    }
    $item = Get-Item -LiteralPath $TargetPath -Force
    if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
        if ($item.PSIsContainer) {
            [System.IO.Directory]::Delete($TargetPath, $false)
        } else {
            [System.IO.File]::Delete($TargetPath)
        }
    } else {
        Remove-Item -LiteralPath $TargetPath -Recurse -Force
    }
}

function Install-VaultItem {
    param(
        [string]$Source,
        [string]$Destination,
        [bool]$IsDirectory,
        [bool]$UseLink
    )
    Remove-DestinationSafely -TargetPath $Destination
    if ($UseLink) {
        if ($IsDirectory) {
            New-Item -ItemType Junction -Path $Destination -Target $Source | Out-Null
            Write-Host "    Linked (junction): $Destination -> $Source"
        } else {
            # Copy single files rather than hardlinking so git pull / atomic editor saves never desync them
            Copy-Item -LiteralPath $Source -Destination $Destination -Force
            Write-Host "    Copied (extension file): $Destination"
        }
    } else {
        if ($IsDirectory) {
            Copy-Item -LiteralPath $Source -Destination $Destination -Recurse -Force
        } else {
            Copy-Item -LiteralPath $Source -Destination $Destination -Force
        }
        Write-Host "    Copied: $Destination"
    }
}

function Stop-ExistingCompanion {
    try {
        $procs = Get-CimInstance Win32_Process -Filter "Name = 'python.exe' OR Name = 'pythonw.exe'" -ErrorAction SilentlyContinue
        foreach ($p in $procs) {
            if ($p.CommandLine -and ($p.CommandLine -like "*local-vault-companion*server.py*")) {
                Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
            }
        }
    } catch {}
}

# 1. Locate Spicetify
$SpicetifyBin = Find-SpicetifyBinary
if (-not $SpicetifyBin) {
    Write-Host "Error: spicetify.exe not found in PATH, %LOCALAPPDATA%\spicetify, or Scoop." -ForegroundColor Red
    Write-Host "Install Spicetify first:"
    Write-Host '  iwr -useb https://raw.githubusercontent.com/spicetify/cli/main/install.ps1 | iex'
    exit 1
}
Write-Host "==> Using Spicetify: $SpicetifyBin"

# 2. Resolve Spicetify config directory via `spicetify -c`
$ConfigIni = $null
try {
    $cfgOut = (& $SpicetifyBin -c 2>$null | Out-String).Trim()
    if ($cfgOut) {
        $ConfigIni = $cfgOut.Split("`n")[0].Trim()
    }
} catch {}

if (-not $ConfigIni) {
    $ConfigIni = Join-Path $env:APPDATA "spicetify\config-xpui.ini"
}
$SpicetifyDir = Split-Path -Parent $ConfigIni
Write-Host "==> Spicetify config dir: $SpicetifyDir"

# 3. Backup config-xpui.ini (never overwrite an existing original backup)
$VaultStateDir = Join-Path $env:USERPROFILE ".config\spicetify-local-vault"
$BackupDir = Join-Path $VaultStateDir "backup"
$BackupFile = Join-Path $BackupDir "config-xpui.ini.original"
$LogDir = Join-Path $VaultStateDir "logs"

if ((Test-Path -LiteralPath $ConfigIni) -and (-not (Test-Path -LiteralPath $BackupFile))) {
    New-Item -ItemType Directory -Path $BackupDir -Force | Out-Null
    Copy-Item -LiteralPath $ConfigIni -Destination $BackupFile -Force
    Write-Host "==> Backed up original Spicetify config to $BackupFile"
}

# 4. Prerequisite checks for Local Vault Companion
$PyInfo = $null
if ($InstallVault) {
    $PyInfo = Find-PythonExecutables
    $YtDlpBin = Find-ToolBinary -Name "yt-dlp"
    $FfmpegBin = Find-ToolBinary -Name "ffmpeg"
    $FfprobeBin = Find-ToolBinary -Name "ffprobe"

    $missing = @()
    if (-not $PyInfo.Python) { $missing += "python" }
    if (-not $YtDlpBin) { $missing += "yt-dlp" }
    if (-not $FfmpegBin -or -not $FfprobeBin) { $missing += "ffmpeg" }

    if ($missing.Count -gt 0) {
        Write-Host ""
        Write-Warning ("Missing companion prerequisites: " + ($missing -join ", "))
        $wingetCmd = Get-Command winget -ErrorAction SilentlyContinue
        if ($InstallDeps -and $wingetCmd) {
            Write-Host "==> Installing missing prerequisites via winget..."
            if ($missing -contains "python") { & winget install -e --id Python.Python.3.13 --accept-package-agreements --accept-source-agreements }
            if ($missing -contains "yt-dlp") { & winget install -e --id yt-dlp.yt-dlp --accept-package-agreements --accept-source-agreements }
            if ($missing -contains "ffmpeg") { & winget install -e --id Gyan.FFmpeg --accept-package-agreements --accept-source-agreements }
            $PyInfo = Find-PythonExecutables
        } else {
            Write-Host "    Install via winget:"
            if ($missing -contains "python") { Write-Host "      winget install -e --id Python.Python.3.13" }
            if ($missing -contains "yt-dlp") { Write-Host "      winget install -e --id yt-dlp.yt-dlp" }
            if ($missing -contains "ffmpeg") { Write-Host "      winget install -e --id Gyan.FFmpeg" }
            Write-Host "    Or via Scoop:"
            Write-Host ("      scoop install " + ($missing -join " "))
            Write-Host "    (Re-run with -InstallDeps to install missing tools via winget automatically.)"
        }
    }
}

# 5. Copy or link files into Spicetify
$CustomAppsDir = Join-Path $SpicetifyDir "CustomApps"
$ExtensionsDir = Join-Path $SpicetifyDir "Extensions"
$ThemesDir = Join-Path $SpicetifyDir "Themes"
New-Item -ItemType Directory -Path $CustomAppsDir, $ExtensionsDir, $ThemesDir -Force | Out-Null

if ($InstallVault) {
    Write-Host "==> Installing Local Vault Custom App..."
    Install-VaultItem -Source (Join-Path $RootDir "spicetify-apps\local-vault") -Destination (Join-Path $CustomAppsDir "local-vault") -IsDirectory $true -UseLink $Link

    Write-Host "==> Installing Local Vault Quick-Drop Extension..."
    Install-VaultItem -Source (Join-Path $RootDir "spicetify-extensions\local-vault-quickdrop.js") -Destination (Join-Path $ExtensionsDir "local-vault-quickdrop.js") -IsDirectory $false -UseLink $Link
}

if ($InstallThemeFiles) {
    Write-Host "==> Installing Apple Music Liquid Glass Pro Theme..."
    Install-VaultItem -Source (Join-Path $RootDir "themes\AppleMusicLiquidGlassPro") -Destination (Join-Path $ThemesDir "AppleMusicLiquidGlassPro") -IsDirectory $true -UseLink $Link
}

# 6. Configure Spicetify
Write-Host "==> Configuring Spicetify..."
$prevEapCfg = $ErrorActionPreference
$ErrorActionPreference = "Continue"
if ($InstallVault) {
    & $SpicetifyBin config custom_apps local-vault
    if ($LASTEXITCODE -ne 0) { Write-Warning "spicetify config custom_apps returned $LASTEXITCODE" }
    & $SpicetifyBin config extensions local-vault-quickdrop.js
    if ($LASTEXITCODE -ne 0) { Write-Warning "spicetify config extensions returned $LASTEXITCODE" }
}

if ($ApplyTheme) {
    & $SpicetifyBin config current_theme AppleMusicLiquidGlassPro color_scheme Dark
    if ($LASTEXITCODE -ne 0) { Write-Warning "spicetify config current_theme returned $LASTEXITCODE" }
    & $SpicetifyBin config inject_css 1 inject_theme_js 1 replace_colors 1 overwrite_assets 1
    if ($LASTEXITCODE -ne 0) { Write-Warning "spicetify config theme flags returned $LASTEXITCODE" }
}
$ErrorActionPreference = $prevEapCfg

# 7. Install Windows per-user background service (Scheduled Task -> Startup VBS fallback)
if ($InstallAgent) {
    if (-not $PyInfo -or -not $PyInfo.PythonW) {
        Write-Warning "Python 3 not found yet; skipping companion background service setup. Install Python 3 and re-run .\install.ps1."
    } else {
        Write-Host "==> Installing Windows background service for Local Vault Companion..."
        New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
        $ServerPy = Join-Path $RootDir "local-vault-companion\server.py"
        $PythonW = $PyInfo.PythonW
        $TaskName = "SpicetifyLocalVaultCompanion"
        $ArgString = "`"$ServerPy`" --log-dir `"$LogDir`""

        Stop-ExistingCompanion

        $taskRegistered = $false
        try {
            $action = New-ScheduledTaskAction -Execute $PythonW -Argument $ArgString -WorkingDirectory (Split-Path -Parent $ServerPy)
            $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
            $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
            Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Description "Spicetify Local Vault Companion HTTP server (127.0.0.1:48721)" -Force | Out-Null
            $taskRegistered = $true
            Write-Host "    Registered per-user Scheduled Task: $TaskName (AtLogon, zero console window)"
        } catch {
            Write-Warning "Scheduled Task registration unavailable ($($_.Exception.Message)); falling back to Startup folder launcher."
            $startupDir = [Environment]::GetFolderPath("Startup")
            $vbsPath = Join-Path $startupDir "SpicetifyLocalVaultCompanion.vbs"
            $escapedCmd = ('"' + $PythonW + '" "' + $ServerPy + '" --log-dir "' + $LogDir + '"').Replace('"', '""')
            $vbsContent = "Set WshShell = CreateObject(`"WScript.Shell`")`r`nWshShell.Run `"$escapedCmd`", 0, False`r`n"
            Set-Content -LiteralPath $vbsPath -Value $vbsContent -Encoding Unicode
            Write-Host "    Created Startup launcher: $vbsPath"
        }

        # Start immediately in background (via Task Scheduler when registered so closing the shell never stops it)
        $startedViaTask = $false
        if ($taskRegistered) {
            try {
                Start-ScheduledTask -TaskName $TaskName
                $startedViaTask = $true
            } catch {}
        }
        if (-not $startedViaTask) {
            Start-Process -FilePath $PythonW -ArgumentList $ArgString -WorkingDirectory (Split-Path -Parent $ServerPy) -WindowStyle Hidden
        }
        Write-Host "    Companion background service started (http://127.0.0.1:48721)"
        if ($taskRegistered) {
            Write-Host "    Logs: $LogDir"
        }
    }
}

# 8. Apply Spicetify (with automatic `backup apply` fallback for fresh installs)
Write-Host "==> Applying Spicetify..."
$prevEap = $ErrorActionPreference
$ErrorActionPreference = "Continue"
& $SpicetifyBin apply
$applyExit = $LASTEXITCODE
if ($applyExit -ne 0) {
    Write-Host "==> Initial apply returned $applyExit; running 'spicetify backup apply'..."
    & $SpicetifyBin backup apply
    $applyExit = $LASTEXITCODE
}
$ErrorActionPreference = $prevEap

if ($applyExit -ne 0) {
    Write-Host "Error: Spicetify apply failed with exit code $applyExit." -ForegroundColor Red
    exit $applyExit
}

Write-Host ""
Write-Host "All set!" -ForegroundColor Green
if ($InstallVault) {
    Write-Host '1. Open Spotify — click the Local Vault button in the search bar.'
    Write-Host '2. In Spotify Settings -> Your Library -> Local Files, make sure your Local Vault'
    Write-Host '   folder (default: %USERPROFILE%\Music\Spotify Local Files) is added as a source.'
}
if ($ApplyTheme) {
    Write-Host '3. Click the colored glass dot in the top-right nav capsule to customize Liquid Glass'
    Write-Host '   accents, Glass Clarity (Liquid / Frosted / Clear), and Artist Hero Gradient.'
}
