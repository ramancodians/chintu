# Chintu for Android

Native Java app for Android 12 and later. The app uses the Android SDK, the system browser and the system file picker.

## Build and install

Set `JAVA_HOME` to JDK 17 or newer and `ANDROID_HOME` to an Android SDK with Platform 36, Build Tools 36.0.0 and Platform Tools installed. From this directory, run:

```powershell
.\build-debug.ps1
& "$env:ANDROID_HOME/platform-tools/adb.exe" install -r build/chintu-debug.apk
```

The script writes the APK and a local debug signing key under `build/`. Keep the key between builds to update the installed app and retain its certificate fingerprint. The default account origin is `https://34-47-254-169.sslip.io`. To build for a different authorized Chintu host, pass `-AuthHost` with the hostname.

## Existing Chintu accounts

Continue with Google uses Chintu's existing PKCE start and handoff exchange endpoints. Android opens the Google sign-in page in the system browser and routes the HTTPS `/auth/callback` App Link back to Chintu. The app calls `/api/auth/me` to confirm the account. It keeps the account email in memory until sign-out or process exit. The bearer token is used for that confirmation and discarded.

The configured host needs a Digital Asset Links document at `https://<host>/.well-known/assetlinks.json` that grants `delegate_permission/common.handle_all_urls` to `com.dentnode.chintu` for the signing certificate. The build prints its SHA-256 fingerprint. The app checks the Android verification result before initiating sign-in. The current staging host serves the web app at that path, so browser sign-in remains pending the association. [Android App Links verification](https://developer.android.com/training/app-links/verify-applinks)

## File preview

Choose a file opens Android's document picker. Chintu can show the selected file's name and size and, for plain-text files, up to 4 KiB of content. Previews stay in memory on the device and can be cleared from the screen. The picker is available before sign-in for local review. [Android document picker](https://developer.android.com/training/data-storage/shared/documents-files)

## Local synthetic inflow test

Run `python test-inflow-receiver.py` from this directory in a separate terminal. With the emulator connected, run:

```powershell
.\build-debug.ps1 -EnableTestInflow
$adb = Join-Path $env:ANDROID_HOME 'platform-tools/adb.exe'
& $adb reverse tcp:18765 tcp:18765
& $adb install -r build/chintu-inflow-debug.apk
& $adb shell am start -n com.dentnode.chintu/.MainActivity
```

Tap **Send test event** in the **Test inflow** card. The card shows the exact JSON and loopback destination. The terminal prints the sample after validating its bytes, and the app reports receipt. Open [receiver status](http://127.0.0.1:18765/status) on the host to see the accepted count and last sample. The status resets when the receiver restarts. This card works before sign-in and sends only its fixed sample.

Stop the receiver with Ctrl+C and remove forwarding with `& $adb reverse --remove tcp:18765`. Reinstall `build/chintu-debug.apk` to return to the HTTPS-only build.
