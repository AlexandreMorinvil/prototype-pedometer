<#
.SYNOPSIS
  Syncs web assets, builds the Capacitor Android APK (debug or signed release),
  installs it on connected Android device(s) via ADB, and launches Pedometer.

.EXAMPLE
  .\deploy-android.ps1
  .\deploy-android.ps1 -Release
  .\deploy-android.ps1 -Release -BuildOnly
  .\deploy-android.ps1 -Release -All
  .\deploy-android.ps1 -Device emulator-5554
  .\deploy-android.ps1 -SkipBuild
#>
[CmdletBinding()]
param(
  [switch]$Release,
  [switch]$BuildOnly,
  [string]$Device = "",
  [switch]$All,
  [switch]$SkipSync,
  [switch]$SkipBuild,
  [switch]$NoLaunch
)

$ErrorActionPreference = "Stop"

$mobileDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$androidDir = Join-Path $mobileDir "android"
$variant = if ($Release) { "release" } else { "debug" }
$gradleTask = if ($Release) { "assembleRelease" } else { "assembleDebug" }
$apkPath = Join-Path $androidDir "app\build\outputs\apk\$variant\app-$variant.apk"
$appId = "com.lifestyleassistant.pedometer"
$mainActivity = "$appId/.MainActivity"

function Resolve-Adb {
  $cmd = Get-Command adb -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }

  $candidates = @()
  if ($env:ANDROID_HOME) {
    $candidates += Join-Path $env:ANDROID_HOME "platform-tools\adb.exe"
  }
  if ($env:ANDROID_SDK_ROOT) {
    $candidates += Join-Path $env:ANDROID_SDK_ROOT "platform-tools\adb.exe"
  }
  if ($env:LOCALAPPDATA) {
    $candidates += Join-Path $env:LOCALAPPDATA "Android\Sdk\platform-tools\adb.exe"
  }

  foreach ($c in $candidates) {
    if (Test-Path $c) { return $c }
  }
  throw "Could not find adb.exe. Install Android SDK Platform-Tools or set ANDROID_HOME."
}

function Get-AdbDevices {
  param([string]$AdbPath)
  $raw = & $AdbPath devices -l
  if ($LASTEXITCODE -ne 0) {
    throw "adb devices failed (exit code $LASTEXITCODE)."
  }

  $list = @()
  foreach ($line in $raw) {
    $trimmed = $line.Trim()
    if (-not $trimmed -or $trimmed.StartsWith("List of devices") -or $trimmed.StartsWith("*")) {
      continue
    }
    if ($trimmed -match "^(\S+)\s+(\S+)(.*)$") {
      $serial = $matches[1]
      $state = $matches[2]
      $rest = $matches[3].Trim()
      $model = ""
      if ($rest -match "model:(\S+)") {
        $model = $matches[1] -replace "_", " "
      }
      $list += [pscustomobject]@{
        Serial = $serial
        State  = $state
        Model  = $model
      }
    }
  }
  return $list
}

function Assert-ReleaseSigning {
  param([string]$AndroidDir)

  $propsPath = Join-Path $AndroidDir "keystore.properties"
  if (-not (Test-Path $propsPath)) {
    Write-Host ""
    Write-Host "Release signing is not configured yet (missing mobile\android\keystore.properties)." -ForegroundColor Red
    Write-Host ""
    Write-Host "One-time setup:" -ForegroundColor Yellow
    Write-Host "  1. Generate a keystore from mobile\android\:"
    Write-Host "     keytool -genkey -v -keystore release-keystore.jks -alias pedometer -keyalg RSA -keysize 2048 -validity 10000" -ForegroundColor White
    Write-Host "  2. Create mobile\android\keystore.properties with storeFile, storePassword, keyAlias, keyPassword."
    Write-Host "  3. Re-run this script."
    exit 1
  }

  $props = @{}
  foreach ($line in Get-Content -Path $propsPath) {
    $trimmed = $line.Trim()
    if (-not $trimmed -or $trimmed.StartsWith("#") -or $trimmed.StartsWith("!")) {
      continue
    }
    $eqIdx = $trimmed.IndexOf("=")
    if ($eqIdx -gt 0) {
      $k = $trimmed.Substring(0, $eqIdx).Trim()
      $v = $trimmed.Substring($eqIdx + 1).Trim()
      $props[$k] = $v
    }
  }

  foreach ($required in @("storeFile", "storePassword", "keyAlias", "keyPassword")) {
    if (-not $props.ContainsKey($required) -or -not $props[$required] -or $props[$required] -eq "CHANGE_ME") {
      throw "Invalid or missing '$required' in $propsPath. Update keystore.properties with your real signing credentials."
    }
  }

  $storeFile = $props["storeFile"]
  $resolvedStore = if ([System.IO.Path]::IsPathRooted($storeFile)) {
    $storeFile
  } else {
    Join-Path $AndroidDir $storeFile
  }

  if (-not (Test-Path $resolvedStore)) {
    throw "Keystore file not found at '$resolvedStore' (referenced by storeFile in $propsPath)."
  }

  Write-Host "Release signing verified ($resolvedStore)." -ForegroundColor DarkGray
}

$modeLabel = if ($Release) { "RELEASE" } else { "DEBUG" }
Write-Host "=== Pedometer - Android Deploy ($modeLabel) ===" -ForegroundColor Cyan

# Validate release signing config before spending time syncing/building
if ($Release -and -not $SkipBuild) {
  Assert-ReleaseSigning -AndroidDir $androidDir
}

$adb = $null
$targets = @()

if (-not $BuildOnly) {
  $adb = Resolve-Adb
  Write-Host "Using ADB: $adb" -ForegroundColor DarkGray

  # 1. Check connected devices before spending time building
  $allDevices = @(Get-AdbDevices -AdbPath $adb)
  $unauthorized = @($allDevices | Where-Object { $_.State -eq "unauthorized" })
  $ready = @($allDevices | Where-Object { $_.State -eq "device" })

  if ($unauthorized.Count -gt 0 -and $ready.Count -eq 0) {
    Write-Host ""
    Write-Host "Device detected, but USB debugging is NOT authorized yet:" -ForegroundColor Yellow
    foreach ($u in $unauthorized) {
      Write-Host "  - $($u.Serial) (unauthorized)" -ForegroundColor Yellow
    }
    Write-Host "Unlock your Android device and tap 'Allow' on the USB debugging prompt, then run this script again." -ForegroundColor Yellow
    exit 1
  }

  if ($ready.Count -eq 0) {
    Write-Host ""
    Write-Host "No authorized Android devices found." -ForegroundColor Red
    Write-Host "Check that:" -ForegroundColor Yellow
    Write-Host "  1. Your Android phone, tablet, or emulator is connected via USB / ADB."
    Write-Host "  2. Developer options -> USB debugging is turned ON."
    Write-Host "  3. You accepted the 'Allow USB debugging?' dialog on the device."
    if ($Release) {
      Write-Host "Tip: Run with -Release -BuildOnly to build the signed APK and copy it over USB manually." -ForegroundColor DarkGray
    }
    exit 1
  }

  if ($Device) {
    $match = @($ready | Where-Object { $_.Serial -eq $Device })
    if ($match.Count -eq 0) {
      throw "Requested device '$Device' is not connected/ready. Connected devices: $(($ready | ForEach-Object { $_.Serial }) -join ', ')"
    }
    $targets = $match
  } elseif ($All -or $ready.Count -eq 1) {
    $targets = $ready
  } else {
    Write-Host ""
    Write-Host "Multiple Android devices detected:" -ForegroundColor Cyan
    for ($i = 0; $i -lt $ready.Count; $i++) {
      $d = $ready[$i]
      $label = if ($d.Model) { "$($d.Model) ($($d.Serial))" } else { $d.Serial }
      Write-Host "  [$($i + 1)] $label"
    }
    Write-Host "  [A] All connected devices"
    $choice = Read-Host "Select a device [1-$($ready.Count) or A]"
    if ($choice -match "^[aA]$") {
      $targets = $ready
    } else {
      $idx = 0
      if (-not [int]::TryParse($choice, [ref]$idx) -or $idx -lt 1 -or $idx -gt $ready.Count) {
        throw "Invalid selection: '$choice'."
      }
      $targets = @($ready[$idx - 1])
    }
  }

  Write-Host "Target device(s):" -ForegroundColor Green
  foreach ($t in $targets) {
    $label = if ($t.Model) { "$($t.Model) ($($t.Serial))" } else { $t.Serial }
    Write-Host "  - $label"
  }
}

$totalSteps = if ($BuildOnly) { 2 } else { 3 }

# 2. Sync Capacitor web assets
if (-not $SkipSync) {
  Write-Host ""
  Write-Host "[1/$totalSteps] Syncing web assets to Android (cap sync)..." -ForegroundColor Cyan
  Push-Location $mobileDir
  try {
    & npm.cmd run cap:sync
    if ($LASTEXITCODE -ne 0) { throw "cap:sync failed (exit code $LASTEXITCODE)." }
  } finally {
    Pop-Location
  }
} else {
  Write-Host "[1/$totalSteps] Skipping cap sync (-SkipSync)." -ForegroundColor DarkGray
}

# 3. Build APK
if (-not $SkipBuild) {
  Write-Host ""
  Write-Host "[2/$totalSteps] Building Android $variant APK (gradlew $gradleTask)..." -ForegroundColor Cyan
  Push-Location $androidDir
  try {
    & .\gradlew.bat $gradleTask
    if ($LASTEXITCODE -ne 0) { throw "Gradle build failed (exit code $LASTEXITCODE)." }
  } finally {
    Pop-Location
  }
} else {
  Write-Host "[2/$totalSteps] Skipping Gradle build (-SkipBuild)." -ForegroundColor DarkGray
}

if (-not (Test-Path $apkPath)) {
  throw "APK not found at: $apkPath"
}

if ($BuildOnly) {
  Write-Host ""
  Write-Host "Build complete! APK ready at:" -ForegroundColor Green
  Write-Host "  $apkPath" -ForegroundColor White
  exit 0
}

# 4. Install & Launch on each target device
Write-Host ""
Write-Host "[3/$totalSteps] Installing $variant APK ($apkPath)..." -ForegroundColor Cyan
foreach ($t in $targets) {
  $label = if ($t.Model) { "$($t.Model) ($($t.Serial))" } else { $t.Serial }
  Write-Host "  Installing on $label..." -ForegroundColor White

  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  $installOut = & $adb -s $t.Serial install -r "$apkPath" 2>&1
  $installExit = $LASTEXITCODE
  $ErrorActionPreference = $prevEap

  $installText = ($installOut | Out-String).Trim()
  if ($installText) {
    Write-Host $installText
  }

  if ($installExit -ne 0) {
    if ($installText -match "INSTALL_FAILED_UPDATE_INCOMPATIBLE") {
      Write-Host ""
      Write-Host "Signature mismatch detected on $label." -ForegroundColor Yellow
      Write-Host "If a debug build is currently installed, sync/back up your data first, uninstall it, then re-run:" -ForegroundColor Yellow
      Write-Host "  & `"$adb`" -s $($t.Serial) uninstall $appId" -ForegroundColor White
    }
    throw "adb install failed on $label (exit code $installExit)."
  }

  if (-not $NoLaunch) {
    Write-Host "  Launching Pedometer on $label..." -ForegroundColor White
    & $adb -s $t.Serial shell am start -n $mainActivity | Out-Null
    if ($LASTEXITCODE -ne 0) {
      Write-Host "  Warning: installed successfully, but could not auto-launch app on $label." -ForegroundColor Yellow
    }
  }
}

Write-Host ""
Write-Host "Deployment ($modeLabel) complete!" -ForegroundColor Green
