# Chintu for Android

Chintu for Android 12 and later opens on Chat. Owners can ask their workspace agent for help, answer follow-up questions, review the exact operation before confirming it, and share replies through the Android Sharesheet. Results are scoped to the signed-in account and selected business. The local archive retains the most recent 100 answers per workspace across app restarts and clears on explicit sign-out.

## Build and install

The 0.3 Android dev build has three destinations. Chat hosts conversations and guided booking. Activity shows operation status for the selected workspace. Results supports search, filters, detail and sharing. Results uses Jetpack Compose Material 3 and the other workflows use native Android views. The diagram and screen inventory are in the [product plan](review/product-plan.html).

Guided booking reads customers, services and available times from the selected workspace. The owner reviews the exact customer, service and time before creating an appointment. Accounts can also open business records, prepare payment links, review form submissions, save drafts and review a maximum credit quote for supported media generation. Availability depends on the signed-in role and tools exposed by the connected server. New workspace-specific tools require the corresponding backend release. Local Results migrates older entries in place.

Set `JAVA_HOME` to JDK 17 or newer and `ANDROID_HOME` to an Android SDK with Platform 36, Build Tools 36.0.0 and Platform Tools installed. From this directory, run:

```powershell
.\build-debug.ps1
& "$env:ANDROID_HOME/platform-tools/adb.exe" install -r build/chintu-debug.apk
```

The script writes the APK and a local debug signing key under `build/`. Keep the key between builds to update the installed app and retain its certificate fingerprint. The default account origin is `https://chintu.co`. To build for a different authorized Chintu host, pass `-AuthHost` with the hostname.

The script uses the pinned Gradle wrapper and the standard debug variant. Run `.\gradlew.bat testStandardDebugUnitTest` from this directory for Android unit and Compose interaction tests.

## Existing Chintu accounts

Continue with Google uses Chintu's PKCE exchange in the system browser. Android routes the HTTPS `/auth/callback` link back to Chintu. The app reads `/api/auth/me` for the account and its workspaces. Account access and pending approval tokens stay in process memory. The signed-in owner agent supplies the workspace’s permitted capabilities, responses, operation previews and receipts. The server must have its business-agent runtime configured for live chat.

On a development phone, if the debug APK prompts for link setup, tap **Open link settings**, enable **Open supported links**, and select the configured Chintu host. Return to Chintu and tap **Continue with Google**. The debug build accepts this Android user selection for the exact host. Release builds require a verified domain association.

The backend serves `/.well-known/assetlinks.json` from `CHINTU_ANDROID_CERT_SHA256`, a comma-separated list of colon-delimited SHA-256 signing certificate fingerprints. An unset variable yields an empty association list. Use the app signing certificate of the APK distributed for that host. For a Google Play release this is the Play app signing certificate. Use the build’s debug certificate on a development host. Android checks the association before starting sign-in. [Android App Links verification](https://developer.android.com/training/app-links/verify-applinks)

## Local review

From this directory, run `python -m http.server 52265 --bind 127.0.0.1 --directory review`. Open the [sample chat](http://127.0.0.1:52265/) for a briefing or a shop-offer draft. The browser exercises scripted sample jobs. The APK uses the authenticated workspace backend.

The [animation gallery](http://127.0.0.1:52265/animations.html) and the APK share the same GLB and offline renderer. The character has 12 animation clips, including walking, thinking, calling, checking books, painting and coding. WebGL 2 renders the live skeleton on white. Devices without WebGL show the matching rendered pose. Reduced-motion playback holds a pose.

Edit the character in `art/chintu.blend`, or regenerate the model and stills with Blender 4.2 using `blender -b --factory-startup -P art/build_chintu.py -- --stills`. Run `python art/check_chintu.py` to validate the exported skeleton, clips and fallback images. To rebuild the bundled offline player, run `bun install --frozen-lockfile` and `bun run build` in `art/`.

The native UI supports all 13 Chintu locales. Run `python test-locales.py` to validate resource coverage. To run the separate UI instrumentation APK on a connected test device, build the app first and run `./tests/run.ps1 -Serial <adb-device-id>`.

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
