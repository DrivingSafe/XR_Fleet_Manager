<#
.SYNOPSIS
  quest-agent 최신 APK(app-debug.apk)를 빌드하고 prebuilt/quest-agent-debug.apk 에 동기화합니다.
  Unity Hub Android Build Support 번들(OpenJDK, SDK, Gradle) 또는 시스템 설치본을 자동 탐색합니다.
#>
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$AgentDir = Join-Path $Root "quest-agent"

$gradleKts = Get-Content (Join-Path $AgentDir "app\build.gradle.kts") -Raw -Encoding UTF8
$verMatch = [regex]::Match($gradleKts, 'versionName\s*=\s*"([^"]+)"')
$agentVer = if ($verMatch.Success) { $verMatch.Groups[1].Value } else { "latest" }

Write-Host ""
Write-Host "==============================================" -ForegroundColor Cyan
Write-Host "  Quest Agent APK 빌드 (v$agentVer)" -ForegroundColor Cyan
Write-Host "==============================================" -ForegroundColor Cyan

# 1) Unity Editor AndroidPlayer 경로 탐색 (최신 버전 우선)
$unityAndroidDirs = Get-ChildItem "C:\Program Files\Unity\Hub\Editor\*\Editor\Data\PlaybackEngines\AndroidPlayer" -Directory -ErrorAction SilentlyContinue |
    Sort-Object FullName -Descending

# JAVA_HOME 확인
if (-not $env:JAVA_HOME -or -not (Test-Path (Join-Path $env:JAVA_HOME "bin\java.exe"))) {
    foreach ($u in $unityAndroidDirs) {
        $jdk = Join-Path $u.FullName "OpenJDK"
        if (Test-Path (Join-Path $jdk "bin\java.exe")) {
            $env:JAVA_HOME = $jdk
            break
        }
    }
}
if ($env:JAVA_HOME) {
    Write-Host "  -> JAVA_HOME : $env:JAVA_HOME" -ForegroundColor Green
} else {
    Write-Host "  -> JAVA_HOME 미탐색 (시스템 PATH 의 java 사용)" -ForegroundColor Yellow
}

# ANDROID_HOME / local.properties 확인
$sdkPath = $env:ANDROID_HOME
if (-not $sdkPath -or -not (Test-Path $sdkPath)) { $sdkPath = $env:ANDROID_SDK_ROOT }
if (-not $sdkPath -or -not (Test-Path $sdkPath)) {
    $localSdk = "$env:LOCALAPPDATA\Android\Sdk"
    if (Test-Path $localSdk) { $sdkPath = $localSdk }
}
if (-not $sdkPath -or -not (Test-Path $sdkPath)) {
    foreach ($u in $unityAndroidDirs) {
        $uSdk = Join-Path $u.FullName "SDK"
        if (Test-Path $uSdk) {
            $sdkPath = $uSdk
            break
        }
    }
}
if ($sdkPath -and (Test-Path $sdkPath)) {
    $env:ANDROID_HOME = $sdkPath
    $escapedSdk = $sdkPath.Replace('\', '\\').Replace(':', '\:')
    Set-Content -Path (Join-Path $AgentDir "local.properties") -Value "sdk.dir=$escapedSdk" -Encoding ASCII
    Write-Host "  -> ANDROID_SDK: $sdkPath" -ForegroundColor Green
}

# Gradle 실행 수단 탐색 (gradlew.bat → Unity Gradle 9 → .gradle 캐시 Gradle 9+ → PATH gradle)
$gradleExe = $null
$gradleLauncherJar = $null

$gradlew = Join-Path $AgentDir "gradlew.bat"
if (Test-Path $gradlew) {
    $gradleExe = $gradlew
}
if (-not $gradleExe) {
    foreach ($u in $unityAndroidDirs) {
        $g = Join-Path $u.FullName "Tools\gradle\bin\gradle.bat"
        if (Test-Path $g) {
            $gradleExe = $g
            break
        }
        $jar = Get-ChildItem (Join-Path $u.FullName "Tools\gradle\lib\gradle-launcher-9*.jar") -ErrorAction SilentlyContinue |
            Select-Object -First 1
        if ($jar) {
            $gradleLauncherJar = $jar.FullName
            break
        }
    }
}
if (-not $gradleExe -and -not $gradleLauncherJar) {
    $cachedGradle9 = Get-ChildItem "$env:USERPROFILE\.gradle\wrapper\dists\gradle-9*\*\gradle-9*\bin\gradle.bat" -ErrorAction SilentlyContinue |
        Sort-Object FullName -Descending |
        Select-Object -First 1
    if ($cachedGradle9) {
        $gradleExe = $cachedGradle9.FullName
    }
}
if (-not $gradleExe -and -not $gradleLauncherJar) {
    $cmdGradle = Get-Command gradle -ErrorAction SilentlyContinue
    if ($cmdGradle) { $gradleExe = $cmdGradle.Source }
}
if (-not $gradleExe -and -not $gradleLauncherJar) {
    foreach ($u in $unityAndroidDirs) {
        $jar = Get-ChildItem (Join-Path $u.FullName "Tools\gradle\lib\gradle-launcher-*.jar") -ErrorAction SilentlyContinue |
            Select-Object -First 1
        if ($jar) {
            $gradleLauncherJar = $jar.FullName
            break
        }
    }
}

if (-not $gradleExe -and -not $gradleLauncherJar) {
    throw "Gradle 을 찾을 수 없습니다. Unity Hub 의 Android Build Support 또는 Gradle 9+ 를 설치해 주세요."
}

$javaExe = if ($env:JAVA_HOME) { Join-Path $env:JAVA_HOME "bin\java.exe" } else { "java" }
if ($gradleExe) {
    Write-Host "  -> Gradle    : $gradleExe" -ForegroundColor Green
} else {
    Write-Host "  -> Gradle JAR: $gradleLauncherJar" -ForegroundColor Green
}
Write-Host ""

$LogsDir = Join-Path $Root "logs"
New-Item -ItemType Directory -Force -Path $LogsDir | Out-Null
$LogFile = Join-Path $LogsDir "build-agent.log"

function Invoke-GradleBuild([string[]]$extraArgs) {
    $prevPref = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        if ($gradleExe) {
            & $gradleExe assembleDebug @extraArgs 2>&1 | Tee-Object -FilePath $LogFile | Out-Host
        } else {
            & $javaExe "-Xmx2048m" "-Dfile.encoding=UTF-8" "-Dorg.gradle.appname=gradle" -classpath $gradleLauncherJar org.gradle.launcher.GradleMain "-g" "$env:USERPROFILE\.gradle" "-p" $AgentDir assembleDebug @extraArgs 2>&1 | Tee-Object -FilePath $LogFile | Out-Host
        }
        return $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevPref
    }
}

Push-Location $AgentDir
try {
    Write-Host "  -> 오프라인 캐시 우선 빌드 실행 (--offline)..." -ForegroundColor Yellow
    $code = Invoke-GradleBuild @("--offline", "--console=plain")
    if ($code -ne 0) {
        Write-Host "  -> 오프라인 캐시 미충족: 온라인 모드로 재시도합니다..." -ForegroundColor Yellow
        $code = Invoke-GradleBuild @("--console=plain")
    }
    if ($code -ne 0) {
        throw "Gradle assembleDebug 실패 (exit code $code). 상세 로그: $LogFile"
    }
} finally {
    Pop-Location
}

$builtApk = Join-Path $AgentDir "app\build\outputs\apk\debug\app-debug.apk"
if (-not (Test-Path $builtApk)) {
    throw "빌드된 APK 를 찾을 수 없습니다: $builtApk"
}

$prebuiltDir = Join-Path $Root "prebuilt"
New-Item -ItemType Directory -Force -Path $prebuiltDir | Out-Null
$destApk = Join-Path $prebuiltDir "quest-agent-debug.apk"
Copy-Item $builtApk $destApk -Force

$sizeKb = [Math]::Round((Get-Item $builtApk).Length / 1KB, 1)
Write-Host ""
Write-Host "빌드 및 동기화 완료! ($sizeKb KB)" -ForegroundColor Cyan
Write-Host "  - $builtApk" -ForegroundColor Gray
Write-Host "  - $destApk" -ForegroundColor Gray
Write-Host "이제 HMD를 USB로 연결한 뒤 대시보드의 [🔄 업데이트] 버튼을 누르면 v$agentVer 이 설치됩니다." -ForegroundColor Green
Write-Host ""
