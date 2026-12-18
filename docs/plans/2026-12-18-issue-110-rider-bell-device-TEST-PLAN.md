# Issue #110 Rider APK Push & Bell Diagnostic — TEST PLAN

Date: 2026-12-18
Goal: Connect to the OnePlus 11R over `adb` and run the read-only diagnostic pre-flight for issue #110 (check installed `com.resto.rider` APK for Firebase/FCM configuration, check the hosted WebView/bundle for `NEXT_PUBLIC_NATIVE_PUSH_ENABLED`, check notification permissions and Capacitor push logs, and compare against `push_subscriptions`).

## Canonical source

- Issue `#110` ("Rider new-order bell can lag the owner's accept") and `docs/research/2026-12-17-issues-5-6-page-load-bell-latency.md`
- `src/hooks/usePushRegistration.ts` (native registration gated by `process.env.NEXT_PUBLIC_NATIVE_PUSH_ENABLED === 'true'`)
- `android/app/build.gradle` (Google Services plugin applied only if `google-services.json` was present at APK build time)
- `capacitor.config.ts` (`server.url` loads remote hosted Next.js app)
- `supabase` table `push_subscriptions` (read-only platform count check: prior check observed `web: 5, native: 0`)

## Fixture

- Device: OnePlus 11R connected via Android `adb` (`C:\Users\iamku\AppData\Local\Android\Sdk\platform-tools\adb.exe`).
- Package: `com.resto.rider` (exact device model / Android version / APK version recorded during Step 1).
- Session & DB: existing signed-in session (if any) on device; read-only inspection of `push_subscriptions` (`platform`, `error_count`, `created_at` only — no tokens printed). No test orders created, no credentials entered, no DB writes.

## Expected numeric values / pass-fail per step

| Step | Check | Pass (channel healthy) | Fail / Gap diagnosed |
|---|---|---|---|
| 1 | `adb devices -l` + `ro.product.model` + `pm path com.resto.rider` | 1 OnePlus 11R device in `device` state + `com.resto.rider` installed | Offline/unauthorized/missing device or package |
| 2 | Installed APK Firebase inspection (`dumpsys package com.resto.rider` / `FirebaseMessagingService` / `google_app_id` resource check) | `FirebaseMessagingService` + Firebase options present (`>= 1` match) | 0 Firebase/FCM services/resources in installed APK (`google-services.json` missing at APK build) |
| 3 | Notification permission & channel state (`dumpsys notification` / `appops` for `com.resto.rider`) | `POST_NOTIFICATION` allowed; notifications enabled (`true`) | Permission denied or blocked |
| 4 | Hosted WebView inspection via CDP (`webview_devtools_remote` on `127.0.0.1:9222`) + `logcat` `[push]` / `Firebase` / `Capacitor` entries | Hosted bundle reports `NEXT_PUBLIC_NATIVE_PUSH_ENABLED` active; `Capacitor.isNativePlatform() === true`; no `FirebaseApp` crash/skip | Flag disabled/unset in hosted Vercel bundle or WebView devtools closed |
| 5 | `push_subscriptions` `native` count | `>= 1` `native` row | `0` `native` rows |

## Steps

1. Run read-only device discovery: `adb.exe devices -l`, `adb.exe shell getprop ro.product.model`, `adb.exe shell getprop ro.build.version.release`, `adb.exe shell pm path com.resto.rider`.
2. Inspect `com.resto.rider` manifest/services/meta-data via `adb.exe shell dumpsys package com.resto.rider` (checking for `FirebaseMessagingService`, `FirebaseInitProvider`, `com.google.firebase`, versionCode/versionName) and notification permission via `adb.exe shell cmd appops get com.resto.rider` / `dumpsys notification`.
3. Check `adb.exe logcat -d` (filtered for `push`, `Firebase`, `FCM`, `Capacitor`, `com.resto.rider`) for recent push registration or `FirebaseApp` messages.
4. Check `/proc/net/unix` for `webview_devtools_remote*` sockets; if `com.resto.rider` has an active WebView devtools socket, forward `tcp:9222` temporarily, read the loaded `server.url` and whether the hosted bundle runs `NEXT_PUBLIC_NATIVE_PUSH_ENABLED === 'true'` (by inspecting loaded script/DOM/console — strictly read-only, no actions or credentials).
5. Remove any `adb forward` port forwards and record all observed values under `## Results`.

## Write risk

- Strictly **read-only**: no DB inserts/updates/deletes, no order creation or acceptance, no credential entry, no app data clear, no uninstall/reinstall, no device settings modified.
- Only temporary `adb forward tcp:9222` (if WebView devtools socket is active), removed immediately in cleanup.

## Cleanup

- `adb.exe forward --remove-all` (verify `adb.exe forward --list` is empty).
- Leave `com.resto.rider` and device settings unchanged.

## Results

Date: 2026-12-18 ~18:58–19:01 IST. Device `192.168.29.67:41029` (discovered via `ADB_MDNS_OPENSCREEN=1`, paired on `192.168.29.67:37639`, model `CPH2487`, Android `16`, `com.resto.rider` `versionCode=1`, `versionName=1.0`, installed `2026-12-13 00:36:56`). Strictly read-only: no DB writes, no order creation/acceptance, no credential entry, no app data/settings modified.

| Step | Observed Result | Verdict |
|---|---|---|
| 1 | `adb devices -l`: `192.168.29.67:41029 device product:CPH2487 model:CPH2487 device:OP5961L1`; `ro.product.model`: `CPH2487`; `ro.build.version.release`: `16`; `pm path com.resto.rider`: `/data/app/~~4IUMiQ7wKzki6Fq7Ko7xRQ==/com.resto.rider-WzWSkJpMQXVHugi5uaXZpQ==/base.apk` | **PASS** (device & APK present) |
| 2 | Manifest includes AAR components (`com.capacitorjs.plugins.pushnotifications.MessagingService`, `FirebaseMessagingService`, `FirebaseInstanceIdReceiver`, `FirebaseInitProvider`), **but `resources.arsc` contains 0 Firebase option strings** (`google_app_id`, `gcm_defaultSenderId`, `google_api_key`, `project_id` all absent; only `res/raw/firebase_common_keep.xml` present). Installed APK was built **without `google-services.json`**. | **FAIL / GAP** (APK missing `google-services.json` / Firebase options) |
| 3 | `dumpsys package`: `android.permission.POST_NOTIFICATIONS: granted=false, flags=[ USER_SENSITIVE_WHEN_GRANTED|USER_SENSITIVE_WHEN_DENIED ]` (no `USER_SET` flag — never prompted). `cmd appops get com.resto.rider`: `POST_NOTIFICATION: ignore`. `dumpsys notification`: `AppSettings: com.resto.rider (10411) importance=NONE userSet=false`, only channel `Resto_location_sync` (`mImportance=2`); no push/FCM channel exists. | **FAIL / GAP** (notifications not granted / importance `NONE`) |
| 4 | Launched `com.resto.rider/.MainActivity` (PID `27316`). `assets/capacitor.config.json` `server.url` = `https://go4bite.vercel.app/rider`; WebView navigated to `https://go4bite.vercel.app/rider/dashboard` (rider signed in). Logcat registered `PushNotifications` plugin at Capacitor startup, but **0** `PushNotifications` plugin calls occurred (`SplashScreen.hide` only) and 0 `FirebaseInitProvider`/`FirebaseApp`/`[push]` logs appeared. CDP inspection via `@webview_devtools_remote_27316` confirmed `Capacitor.isNativePlatform() === true`, `Plugins` includes `PushNotifications`, and live hosted chunk `1ihh7ggb9r36q.js` contains un-inlined `"true"!==es.default.env.NEXT_PUBLIC_NATIVE_PUSH_ENABLED` (i.e. `NEXT_PUBLIC_NATIVE_PUSH_ENABLED` is unset/disabled in the live Vercel build, and pre-#110 bundle without `pushNotificationReceived` is live). | **FAIL / GAP** (`NEXT_PUBLIC_NATIVE_PUSH_ENABLED` unset in hosted Vercel bundle; pre-#110 deploy live) |
| 5 | Read-only `supabase` query on `push_subscriptions` (`xflxiilggdxwikndxnwq.supabase.co`): `total: 5`, `web: 5` (`error_count` 62–82, created `2026-10-14` to `2026-12-12`), **`native: 0`**. | **FAIL / GAP** (`0` native rows in `push_subscriptions`) |

Cleanup: `adb.exe forward --remove-all` ran after CDP inspection (`adb forward --list` empty). No DB rows, credentials, or device settings modified.
