# Rider APK stuck on splash — device test plan (2026-12-12)

## Invariant being proven

The rider app must reach `/rider/login` (or `/rider/dashboard` for a live session)
without depending on the developer PC, and the native splash must never outlive
a failed page load.

## Canonical sources (read first, in order)

1. `capacitor.config.ts` — build-time URL + splash config.
2. `android/app/src/main/assets/capacitor.config.json` — generated assets baked into the APK.
3. `src/lib/capacitorSplash.ts` + `src/app/rider/login/page.tsx` — JS splash dismissal.
4. `android/app/src/main/AndroidManifest.xml` + `res/xml/network_security_config.xml` — cleartext policy.

## Fixture

| Field | Value |
|---|---|
| Device | OnePlus CPH2487, wireless adb `192.168.29.67:39319` |
| Package | `com.resto.rider` (versionCode 1, versionName 1.0) |
| Installed APK | pulled to `%TEMP%\g4b-apk\base.apk`; signer `CN=RestoLoop` |
| Baked URL in old APK | `http://localhost:3000/rider` (verified) |
| Deployed URL | `https://go4bite.vercel.app/rider` (HTTP 200, verified) |
| New APK | debug build, signed with `~/.android/debug.keystore` |

## Snapshot before the change (read-only, recorded)

- `adb reverse --list` → empty.
- Phone `:3000` listener → none; `toybox nc 127.0.0.1 3000` → `Connection refused`.
- PC `:3000` listener → false.
- Launch `com.resto.rider/.MainActivity` → splash still visible after 30 s (two screenshots).
- logcat → `SplashScreen$2` predraw loop; WebView sandbox starts, never renders.

## Write risk and cleanup

- `adb uninstall com.resto.rider` is required because the new APK is signed with the
  debug key, not the unrecoverable `CN=RestoLoop` key. **This wipes the app's local
  session and cached data.** Recoverable by logging in again.
- No DB writes. No production data touched.
- Cleanup: none; the debug APK is the intended replacement for local testing.

## Steps and pass/fail

| # | Step | Expected | Pass/fail |
|---|---|---|---|
| 1 | `CAPACITOR_SERVER_URL` is https and generated assets contain it | generated `capacitor.config.json` url = `https://go4bite.vercel.app/rider` | — |
| 2 | Loopback build guard | `CAPACITOR_SERVER_URL=http://localhost:3000/rider` without `CAPACITOR_ALLOW_LOOPBACK=1` throws with a clear message | — |
| 3 | `npx cap sync android` | exits 0, assets hold the https URL | — |
| 4 | `gradlew assembleDebug` | APK produced at `android/app/build/outputs/apk/debug/` | — |
| 5 | Uninstall + install | `Success` | — |
| 6 | Launch app | login screen (or dashboard) visible within 5 s; no infinite splash | — |
| 7 | Screenshot + logcat | splash gone; no `ERR_CONNECTION_REFUSED` | — |

## Unit verification

- `npx vitest run src/tests/unit/config/perfConfig.test.ts`
- `npm run lint && npm run typecheck`
