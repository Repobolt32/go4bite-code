# Rider APK navigation latency — TEST PLAN

Date: 2026-12-17
Goal: Reproduce and measure the owner-reported slowness in the installed rider APK (`com.resto.rider`) when switching to **History** and **Earnings** tabs on the dashboard, on the real device via adb.

## Canonical source

- APK loads the remote hosted app (`capacitor.config.ts`: `server.url` = deployed https URL).
- Rider dashboard: `/rider/dashboard` (client page, tab state `terminal | earnings | history`).
- History tab: clicks trigger `getRider24HHistory(sessionToken, riderId)`; skeleton shown until response.
- Earnings tab: mounts `EarningsView`, which calls `getRiderEarningHistory(riderId, sessionToken)`; loading skeleton until response.
- No source/config/DB changes are made by this test.

## Fixture

- Device: OnePlus CPH2487 (OPPO/OnePlus), connected over wireless adb; package `com.resto.rider`.
- Session: whichever rider is currently signed in on the device. Rider UUID and order IDs are read from the live screen/network during the run and recorded in Results below; no login/logout and no credential entry.
- Data: existing orders/settlements/returns for that signed-in rider only; no rows inserted, updated, or deleted.
- If the device is not signed in, STOP: do not log in or create fixture rows.

## Expected numeric values / pass-fail per step

| Step | Measurement | Expected (good) | Reproduced (bad) |
|---|---|---|---|
| 1 | `adb devices -l` shows device; `pm path com.resto.rider` resolves | device listed + package path | no device = blocked (pair with code/settings) |
| 2 | App launch → dashboard tab bar visible | ≤ 3.0 s | > 3.0 s (record as app-start finding) |
| 3 | Tap **History** → history list or empty state visible (skeleton gone) | ≤ 1.0 s | ≥ 2.0 s (complaint reproduced); 1.0–2.0 s = borderline, record exact |
| 4 | Tap **Earnings** → earnings content visible (earnings-loading gone) | ≤ 1.0 s | ≥ 2.0 s (complaint reproduced); 1.0–2.0 s = borderline, record exact |
| 5 | Tab switch repeated 3× each (warm, after first load) | each ≤ 1.0 s | any warm run ≥ 2.0 s |
| 6 | Server Action request duration for history/earnings in WebView network trace | ≤ 500 ms | ≥ 1.5 s server action or timeout |

Expected reference from desktop measurements (2026-12-17): live admin TTFB ~0.1 s; rider web dashboard was not measured.

## Steps

1. Read-only device check: `adb devices -l`, `adb shell getprop ro.product.model`, `adb shell pm path com.resto.rider`, check foreground activity.
2. Bring app to foreground if needed (`monkey -p com.resto.rider -c android.intent.category.LAUNCHER 1`); do NOT clear data, reinstall, or change settings.
3. Locate WebView devtools socket (`adb shell cat /proc/net/unix | grep webview_devtools_remote`); forward (`adb forward tcp:9222 localabstract:webview_devtools_remote_<pid>`) and read `http://127.0.0.1:9222/json` for CDP/DOM/timing. If unavailable, fall back to `uiautomator dump` + timestamped taps/screenrecord.
4. Record rider UUID and currently visible screen (read-only), with page URL and build script info if CDP available.
5. Measure History: timestamp before tap; tap History tab; poll DOM/UI until list/empty state visible (skeleton/data-testid `history-skeleton` or equivalent gone). Record ms. Repeat ×3.
6. Measure Earnings: tap Earnings tab; poll until `earnings-loading` gone and content visible. Record ms. Repeat ×3.
7. Capture per-request timing/status for the tab's server action (URL ends `/rider/dashboard`, POST with `next-action`) via CDP network log or logcat proxy timing; record request duration.
8. Restore default tab (Terminal) and leave app open; remove adb forward.

## Write risk

- No DB writes: read-only tab switches only. Do NOT tap Accept, Deliver, online toggle, Refresh, logout, or any save/submit control.
- Do not enter credentials; do not clear app storage/uninstall/reinstall.
- Device state: only foreground app + optional adb port forward; both reverted in cleanup.
- If any action accidentally opens a write flow, back out without submitting.

## Cleanup

- `adb forward --remove tcp:9222`.
- Return to Terminal tab; leave app signed in as found.
- Stop any screenrecord/adb shell loops.
- No DB rows to clean up; no files changed on device.

## Results

Date: 2026-12-17 ~21:20–21:52 IST. Device `192.168.29.67:42645` (CPH2487, Android 16, WebView `159.0.8154.58`). Rider signed in (UUID ends `…5722`; signed-in rider name "dicky"); no credentials entered, no DB writes, no account/state changes.

| Step | Result | Verdict |
|---|---|---|
| 1 | Device listed; package `com.resto.rider` present; foreground `com.resto.rider/.MainActivity` | PASS |
| 2 | App already running / WebView attached via devtools socket (pid 29859) | PASS (no relaunch measured) |
| 3 | History tab: first warm attempt 215 ms; repeated clicks intermittently stalled **~8.0 s** with skeleton then empty/no-trips after 8 s timeout | **REPRODUCED** |
| 4 | Earnings tab: normal runs 317 ms / 9.1 s; stalled runs stuck on `earnings-loading` skeleton **>20–35 s** (never timed out) | **REPRODUCED** |
| 5 | Warm tab switches: fast when healthy (11–22 ms), otherwise blocked by the stall above | **REPRODUCED** |
| 6 | Server Action network duration: healthy **136–548 ms** (PC replay of exact captured `POST /rider/dashboard` action ×12: all 200, 136–548 ms; phone healthy responses 200–500 ms); **during stalls: 15–75 s** | REPRODUCED on phone only |

### Root-cause measurements

- Slow requests captured in `performance` resource timing: 8 requests at **62.4–75.4 s** (62,991 / 66,032 / 66,225 / 66,683 / 66,757 / 75,444 ms etc.) within the first ~17 min; later probes caught stalls of **8.5–18.5 s** repeatedly (`/rider/dashboard` fetches every 2 s: group released together at 21:49:21 after stalling 2.4–18.5 s).
- CDP `Network.responseReceived.timing` on a stalled request: `sendStart` at **14,319 ms** after `requestTime` (request sat queued ~14.3 s before being sent); `sendEnd` 8 ms later; headers back in **~114 ms**; status 200. Another stalled request: DNS did not even start until **18,058 ms**. So the time is spent **before the request hits the network** (WebView/Chromium network stack queueing), not server processing (server responds in ~100–200 ms once sent).
- PC replay of the same captured server-action POST (same body/headers, from PC, 12× at 1 s spacing): all HTTP 200, 136–548 ms. Server/Vercel/Supabase healthy.
- Parallel ping from the phone (shell) during the 21:49:02–21:49:21 stall: `192.168.29.1` and `8.8.8.8` — **0% loss, RTT ~3–78 ms** throughout. Connectivity dump: Wi-Fi validated, NOT_VPN, no proxy, RSSI −48, 702 Mbps, IPv4 `192.168.29.67` (go4bite.vercel.app served over IPv4 `64.29.17.131`, h2; no AAAA).
- Logcat (OnePlus/ColorOS): `IpClient/wlan0: interfaceLinkStateChanged: ifindex 30 up` recurring roughly every ~60–80 s (e.g., 21:41:36, 21:42:36, 21:43:49, 21:45:01, 21:51:01); repeated `CommonApp-279-10411: transport layer data is invalid` every ~1 s for app uid 10411; lowmemorykiller active; `Lockito` mock-location app posting notifications. Not conclusive which is causal, but the stall is Chromium-side/device-side, not app-logic or backend.
- App behaviour during a stall makes it look worse: `withTimeout` in `src/lib/withTimeout.ts` does **not** abort the underlying fetch; dashboard poll (`getRiderDashboardData`, 10 s) can pile up; History's 8 s timeout flips loading to empty ("No trips") while the hung request continues; Earnings' initial `getRiderEarningHistory` has **no timeout**, so `earnings-loading` skeleton stays until the stall clears; poll intervals 10 s / 60 s keep firing during the stall.

Cleanup: returned app to Terminal tab; `adb forward --remove tcp:9222` done (forward list empty); removed `/data/local/tmp/ping_*.log`; no device settings changed.

