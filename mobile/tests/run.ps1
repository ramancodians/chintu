param(
    [string]$Serial,
    [switch]$BuildOnly
)
$ErrorActionPreference = 'Stop'
$mobile = Split-Path -Parent $PSScriptRoot
$work = Join-Path $mobile 'build/ui-tests'
$classes = Join-Path $work 'classes'
$java = Join-Path $env:JAVA_HOME 'bin'
$sdk = Join-Path $env:ANDROID_HOME 'build-tools/36.0.0'
$android = Join-Path $env:ANDROID_HOME 'platforms/android-36/android.jar'
$adb = Join-Path $env:ANDROID_HOME 'platform-tools/adb.exe'
$device = if ($Serial) { @('-s', $Serial) } else { @() }
function Check([string]$Step) {
    if ($LASTEXITCODE -ne 0) { throw "$Step failed with status $LASTEXITCODE" }
}
New-Item -ItemType Directory -Force -Path $classes | Out-Null
$unsigned = Join-Path $work 'test-unsigned.apk'
$signed = Join-Path $work 'test.apk'
& "$sdk/aapt2.exe" link -I $android --manifest "$PSScriptRoot/AndroidManifest.xml" -o $unsigned
Check 'Package test manifest'
& "$java/javac.exe" --release 17 -encoding UTF-8 -classpath $android -d $classes "$PSScriptRoot/ChatSmoke.java"
Check 'Compile instrumentation'
$bytecode = @(Get-ChildItem $classes -Recurse -Filter '*.class').FullName
& "$sdk/d8.bat" --lib $android --min-api 31 --output $work @bytecode
Check 'Compile test dex'
& "$java/jar.exe" uf $unsigned -C $work classes.dex
Check 'Package test dex'
$aligned = Join-Path $work 'aligned.apk'
& "$sdk/zipalign.exe" -f 4 $unsigned $aligned
Check 'Align test APK'
& "$sdk/apksigner.bat" sign --ks "$mobile/build/debug.keystore" --ks-pass pass:android --ks-key-alias androiddebugkey --v4-signing-enabled false --out $signed $aligned
Check 'Sign test APK'
if ($BuildOnly) { Write-Output "Built $signed"; return }
& $adb @device install -r "$mobile/build/chintu-debug.apk"
Check 'Install Chintu'
& $adb @device install -r $signed
Check 'Install instrumentation'
$result = & $adb @device shell am instrument -w com.dentnode.chintu.uitest/.ChatSmoke
Check 'Run instrumentation'
$result
if (($result -join "`n") -notmatch 'result=PASS:' -or ($result -join "`n") -notmatch 'INSTRUMENTATION_CODE: -1') {
    throw 'Chintu UI smoke failed'
}
