[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"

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

$SpicetifyBin = Find-SpicetifyBinary
if (-not $SpicetifyBin) {
    Write-Error "Error: spicetify.exe not found."
    exit 1
}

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
$BackupFile = Join-Path $env:USERPROFILE ".config\spicetify-local-vault\backup\config-xpui.ini.original"

Write-Host "==> Stopping & removing Local Vault companion background service (if installed)..."
$TaskName = "SpicetifyLocalVaultCompanion"
try {
    $existingTask = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($existingTask) {
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
        Write-Host "    Removed Scheduled Task: $TaskName"
    }
} catch {}

$startupVbs = Join-Path ([Environment]::GetFolderPath("Startup")) "SpicetifyLocalVaultCompanion.vbs"
if (Test-Path -LiteralPath $startupVbs) {
    Remove-Item -LiteralPath $startupVbs -Force -ErrorAction SilentlyContinue
    Write-Host "    Removed Startup launcher: $startupVbs"
}

# Terminate only processes running local-vault-companion\server.py
try {
    $procs = Get-CimInstance Win32_Process -Filter "Name = 'python.exe' OR Name = 'pythonw.exe'" -ErrorAction SilentlyContinue
    foreach ($p in $procs) {
        if ($p.CommandLine -and ($p.CommandLine -like "*local-vault-companion*server.py*")) {
            Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
            Write-Host "    Stopped companion process (PID $($p.ProcessId))"
        }
    }
} catch {}

Write-Host "==> Removing only Local Vault & AppleMusicLiquidGlassPro files..."
Remove-DestinationSafely -TargetPath (Join-Path $SpicetifyDir "CustomApps\local-vault")
Remove-DestinationSafely -TargetPath (Join-Path $SpicetifyDir "Extensions\local-vault-quickdrop.js")
Remove-DestinationSafely -TargetPath (Join-Path $SpicetifyDir "Themes\AppleMusicLiquidGlassPro")

if (Test-Path -LiteralPath $BackupFile) {
    Write-Host "==> Restoring your exact original Spicetify config-xpui.ini..."
    Copy-Item -LiteralPath $BackupFile -Destination $ConfigIni -Force
    Remove-Item -LiteralPath $BackupFile -Force
} else {
    Write-Host "==> No backup file found; cleanly un-registering Local Vault & theme entries..."
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    & $SpicetifyBin config custom_apps local-vault-
    & $SpicetifyBin config extensions local-vault-quickdrop.js-
    $curTheme = (& $SpicetifyBin config current_theme 2>$null | Out-String).Trim()
    if ($curTheme -eq "AppleMusicLiquidGlassPro") {
        # Windows PowerShell 5.1 / PS <7.3 drops bare "" args for native executables; PS 7.3+ passes "" natively
        $emptyVal = if ($PSVersionTable.PSVersion.Major -lt 7 -or ($PSVersionTable.PSVersion.Major -eq 7 -and $PSVersionTable.PSVersion.Minor -lt 3)) { '""' } else { "" }
        & $SpicetifyBin config current_theme $emptyVal color_scheme $emptyVal
    }
    $ErrorActionPreference = $prevEap
}

Write-Host "==> Re-applying your original Spicetify setup..."
$prevEapApply = $ErrorActionPreference
$ErrorActionPreference = "Continue"
& $SpicetifyBin apply
$applyExit = $LASTEXITCODE
$ErrorActionPreference = $prevEapApply

if ($applyExit -ne 0) {
    Write-Host "Error: Spicetify apply failed with exit code $applyExit." -ForegroundColor Red
    exit $applyExit
}

Write-Host ""
Write-Host "Reverted! Your original Spicetify theme, apps, and extensions are back exactly as before." -ForegroundColor Green
Write-Host "(Any audio files you downloaded remain untouched in your Local Files folder.)"
