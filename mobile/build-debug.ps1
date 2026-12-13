param(
    [string]$AuthHost = 'chintu.co',
    [switch]$EnableTestInflow
)

$ErrorActionPreference = 'Stop'
if ($AuthHost -cnotmatch '^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$') {
    throw 'AuthHost must be a lowercase HTTPS hostname with no scheme, port or path.'
}
if (-not $env:ANDROID_HOME -or -not $env:JAVA_HOME) {
    throw 'Set ANDROID_HOME to an Android SDK and JAVA_HOME to JDK 17 or newer.'
}

$build = Join-Path $PSScriptRoot 'build'
New-Item -ItemType Directory -Force $build | Out-Null
$key = Join-Path $build 'debug.keystore'
if (-not (Test-Path -LiteralPath $key)) {
    & "$env:JAVA_HOME/bin/keytool.exe" -genkeypair -noprompt -keystore $key -storetype PKCS12 -storepass android -keypass android -alias androiddebugkey -dname 'CN=Chintu Android Debug,O=Android,C=US' -keyalg RSA -keysize 2048 -validity 10000
    if ($LASTEXITCODE -ne 0) { throw 'Could not generate a local debug signing key.' }
}

$variant = if ($EnableTestInflow) { 'inflow' } else { 'standard' }
$task = if ($EnableTestInflow) { 'assembleInflowDebug' } else { 'assembleStandardDebug' }
& "$PSScriptRoot/gradlew.bat" --project-dir $PSScriptRoot --console plain "-PchintuAuthHost=$AuthHost" $task
if ($LASTEXITCODE -ne 0) { throw "Gradle $task failed." }
$apks = @(Get-ChildItem -LiteralPath (Join-Path $build "gradle/outputs/apk/$variant/debug") -Filter '*.apk')
if ($apks.Count -ne 1) { throw "Expected one $variant debug APK." }
$file = if ($EnableTestInflow) { 'chintu-inflow-debug.apk' } else { 'chintu-debug.apk' }
$out = Join-Path $build $file
Copy-Item -LiteralPath $apks[0].FullName -Destination $out -Force
& "$env:ANDROID_HOME/build-tools/36.0.0/apksigner.bat" verify --print-certs $out
if ($LASTEXITCODE -ne 0) { throw 'APK signature verification failed.' }
Write-Output "Built $out"
