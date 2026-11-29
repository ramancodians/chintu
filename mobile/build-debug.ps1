param(
    [string]$AuthHost = '34-47-254-169.sslip.io',
    [switch]$EnableTestInflow
)

$ErrorActionPreference = 'Stop'
if ($AuthHost -cnotmatch '^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$') {
    throw 'AuthHost must be a lowercase HTTPS hostname with no scheme, port or path.'
}
if (-not $env:ANDROID_HOME -or -not $env:JAVA_HOME) {
    throw 'Set ANDROID_HOME to Android SDK and JAVA_HOME to JDK 17 or newer.'
}

$tools = Join-Path $env:ANDROID_HOME 'build-tools/36.0.0'
$android = Join-Path $env:ANDROID_HOME 'platforms/android-36/android.jar'
$java = Join-Path $env:JAVA_HOME 'bin'
$source = Join-Path $PSScriptRoot 'src/main'
$build = Join-Path $PSScriptRoot 'build'
$fileName = if ($EnableTestInflow) { 'chintu-inflow-debug.apk' } else { 'chintu-debug.apk' }
$output = Join-Path $build $fileName
$key = Join-Path $build 'debug.keystore'

function Invoke-BuildTool {
    param([string]$Executable, [string[]]$Arguments)
    & $Executable @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "$(Split-Path -Leaf $Executable) exited with code $LASTEXITCODE."
    }
}

New-Item -ItemType Directory -Path $build -Force | Out-Null
$job = Join-Path $build ([guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $job | Out-Null
try {
    $classes = Join-Path $job 'classes'
    $generated = Join-Path $job 'generated'
    New-Item -ItemType Directory -Path $classes, $generated | Out-Null
    $manifest = Join-Path $job 'AndroidManifest.xml'
    $manifestText = [IO.File]::ReadAllText((Join-Path $source 'AndroidManifest.xml'))
    $manifestText = $manifestText.Replace('__CHINTU_AUTH_HOST__', $AuthHost)
    $inflowEnabled = 'false'
    if ($EnableTestInflow) {
        $inflowEnabled = 'true'
        $manifestText = $manifestText.Replace('<application', '<application android:networkSecurityConfig="@xml/inflow_network_security"')
    }
    [IO.File]::WriteAllText($manifest, $manifestText)
    [IO.File]::WriteAllText((Join-Path $generated 'BuildConfig.java'), @"
package com.dentnode.chintu;
final class BuildConfig {
    static final boolean TEST_INFLOW = $inflowEnabled;
}
"@)
    $resources = Join-Path $job 'resources.zip'
    $unsigned = Join-Path $job 'unsigned.apk'
    $aligned = Join-Path $job 'aligned.apk'

    Invoke-BuildTool "$tools/aapt2.exe" @('compile', '--dir', (Join-Path $source 'res'), '-o', $resources)
    $resourceArchives = @($resources)
    if ($EnableTestInflow) {
        $inflowResources = Join-Path $job 'inflow-resources.zip'
        Invoke-BuildTool "$tools/aapt2.exe" @('compile', '--dir', (Join-Path $PSScriptRoot 'src/inflow/res'), '-o', $inflowResources)
        $resourceArchives += $inflowResources
    }
    Invoke-BuildTool "$tools/aapt2.exe" (@('link', '-I', $android, '--manifest', $manifest, '--java', $generated,
        '-o', $unsigned) + $resourceArchives)
    $sources = @(Get-ChildItem -LiteralPath (Join-Path $source 'java'), $generated -Recurse -Filter '*.java').FullName
    Invoke-BuildTool "$java/javac.exe" (@('--release', '17', '-encoding', 'UTF-8', '-classpath', $android,
        '-d', $classes) + $sources)
    $compiled = @(Get-ChildItem -LiteralPath $classes -Recurse -Filter '*.class').FullName
    Invoke-BuildTool "$tools/d8.bat" (@('--lib', $android, '--min-api', '31', '--output', $job) + $compiled)
    Invoke-BuildTool "$java/jar.exe" @('uf', $unsigned, '-C', $job, 'classes.dex')
    Invoke-BuildTool "$tools/zipalign.exe" @('-f', '4', $unsigned, $aligned)

    if (-not (Test-Path -LiteralPath $key)) {
        Invoke-BuildTool "$java/keytool.exe" @('-genkeypair', '-noprompt', '-keystore', $key, '-storetype', 'PKCS12',
            '-storepass', 'android', '-keypass', 'android', '-alias', 'androiddebugkey',
            '-dname', 'CN=Chintu Android Debug,O=Android,C=US', '-keyalg', 'RSA', '-keysize', '2048', '-validity', '10000')
    }
    Invoke-BuildTool "$tools/apksigner.bat" @('sign', '--ks', $key, '--ks-pass', 'pass:android',
        '--ks-key-alias', 'androiddebugkey', '--v4-signing-enabled', 'false', '--out', $output, $aligned)
    Invoke-BuildTool "$tools/apksigner.bat" @('verify', '--print-certs', $output)
    Write-Output "Built $output"
} finally {
    $resolvedJob = (Resolve-Path -LiteralPath $job).Path
    $resolvedBuild = (Resolve-Path -LiteralPath $build).Path
    if ((Split-Path -Parent $resolvedJob) -eq $resolvedBuild -and
        (Split-Path -Leaf $resolvedJob) -match '^[0-9a-f]{32}$') {
        Remove-Item -LiteralPath $resolvedJob -Recurse -Force
    }
}
