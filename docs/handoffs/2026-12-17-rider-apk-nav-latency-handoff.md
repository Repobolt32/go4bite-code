# Rider APK in-app tab latency (History / Earnings) — Handoff

Date: 2026-12-17
Status: Open — reproduced and diagnosed on device; no fix applied yet
Scope: rider APK (`com.resto.rider`) slowness when navigating tabs in the app, tested on the connected phone over adb. This is the user's clarification of issue #5 ("i am talking about rider apk. its too much slow").
Test record: `docs/plans/2026-12-17-rider-apk-nav-latency-TEST-PLAN.md` (plan + filled Results)
Index note: `docs/agents/current-work.md` → Notes → "Rider APK nav-latency diagnosis (2026-12-17)"

No source, config, dependency, migration, or DB change was made in this session. Device testing was read-only (tab switches + read-only server actions).

---

## 1. What the user reported

Rider APK is very slow in-app, especially page loading while navigating tabs like **History** and **Earnings**. Explicitly said to test in the app on the connected phone via adb, not on the web.

## 2. Device / fixture

- OnePlus CPH2487 (OPPO/OnePlus), Android 16, wireless adb serial `192.168.29.67:42645` (also an mDNS entry; always pass `-s 192.168.29.67:42645` because two devices are listed).
- Android System WebView `159.0.8154.58` (`com.google.android.webview`, targetSdk 37); app process `com.resto.rider` was pid 29859 in this run.
- APK loads the remote hosted URL (`capacitor.config.ts`: `server.url` = deployed https URL; appId `com.resto.rider`).
- Signed-in rider already present on the device (rider UUID ends `…5722`, rider name "dicky"). No login/logout, no credentials entered.
- Network: Wi-Fi `GharAngan1` 5 GHz, RSSI −48, 702 Mbps, IPv4 `192.168.29.67`, no VPN, no proxy; `go4bite.vercel.app` resolves IPv4 only (`64.29.17.131` / `216.198.79.131`), served over h2.
- WebView devtools: `adb -s 192.168.29.67:42645 forward tcp:9222 localabstract:webview_devtools_remote_29859`, then Playwright `chromium.connectOverCDP('http://127.0.0.1:9222')`.

## 3. Reproduced — what the user sees

| Action | Fast (healthy) | Stalled (reproduced) |
|---|---|---|
| Tap **History** | 215 ms first, 11–22 ms warm | ~8.0 s (matches `HISTORY_REQUEST_TIMEOUT_MS = 8000`), skeleton then empty/no-trips; hung fetch keeps running |
| Tap **Earnings** | 317 ms / 9.1 s in some runs | skeleton (`data-testid="earnings-loading"`) stuck >20–35 s, never times out |
| Raw page fetch from WebView | 95–200 ms | grouped release after 2.4–18.5 s stalls (later probes); 8 slow requests of **62.4–75.4 s** in the first ~17 min |

## 4. Root cause — where the stall is

**The stall is inside the phone's WebView/Chromium network stack, before the request is sent.** It is NOT the server, NOT Supabase, NOT the app's render logic, and NOT the phone's basic Wi-Fi/WAN connectivity.

Evidence:
- CDP `Network.responseReceived.timing` on a stalled request (`GET /rider/dashboard`):
  - `sendStart` fired **14,319 ms** after `requestTime` → request sat queued ~14.3 s before being sent.
  - `sendEnd` 8 ms later, headers back in **~114 ms**, HTTP 200.
  - Another stalled request did not even start DNS until **18,058 ms**.
  - When released, a whole batch of requests from different tabs/timers resolved within ~100–200 ms of each other (e.g., all at 21:49:21), typical of a queue flush.
- PC replay of the exact captured server-action POST (`POST /rider/dashboard`, `next-action: 60285b8d…` = `getRiderDashboardData`, same body/headers) ×12 at 1 s spacing: **all HTTP 200, 136–548 ms**. Server/Vercel/Supabase are healthy.
- Phone ping run during the exact stall window (21:49:02–21:49:21): `ping 192.168.29.1` and `ping 8.8.8.8` — **0% loss, RTT ~3–78 ms** for all 203 seqs. Connectivity dump at the same time: Wi-Fi `VALIDATED`, `NOT_VPN`, no proxy.
- Logcat oddities (not proven causal): `IpClient/wlan0: interfaceLinkStateChanged: ifindex 30 up` roughly every ~60–80 s (21:41:36, 21:42:36, 21:43:49, 21:45:01, 21:51:01); repeated `CommonApp-279-10411: transport layer data is invalid` every ~1 s for app uid 10411; lowmemorykiller active; `Lockito` (mock location) posting notifications. WebView/Chromium holds all app requests during these episodes; whether the trigger is ColorOS connectivity handling, WebView 159, or a stuck HTTP/2 connection is not yet isolated.

## 5. App-side behaviour that makes the stall worse (code facts)

- `src/components/rider/EarningsView.tsx`: initial `getRiderEarningHistory(riderId, sessionToken)` `useEffect` has **no timeout / no AbortController** → `earnings-loading` skeleton stays for the whole stall. Also has a 60 s refresh poll.
- `src/app/rider/dashboard/page.tsx`:
  - `fetchHistory` uses `withTimeout(getRider24HHistory(current.token, current.id), HISTORY_REQUEST_TIMEOUT_MS=8000, …)` and ignores timeout errors; skeleton hides at 8 s and the page shows the empty state ("No trips in the last 24 hours") instead of an error. `HISTORY_TTL_MS = 30_000`.
  - `refreshData` uses `withTimeout(getRiderDashboardData(currentRider.token, currentRider.id), 10_000, …)` and polls every 10 s (`pollInFlightRef` guards overlap of that poll).
- `src/lib/withTimeout.ts`: `Promise.race` + `.finally(clearTimeout)` — **does not abort the underlying fetch**; hung requests keep occupying the connection after timeout.
- `src/app/actions/riderActions.server.ts`: `getRiderEarningHistory` (~line 1678) runs `verifyRiderToken` then `Promise.all` of 6 queries + possible `order_returns` query + `getRiderPayoutConfig()`; `getRider24HHistory` (~line 1948 → `loadRider24HHistory`) runs `verifyRiderToken` then one `orders` query. Server-side timings are healthy (~100–500 ms per action from the phone when not stalled; PC replay 136–548 ms).

## 6. What was done / cleanup

- Test plan written before adb interaction: `docs/plans/2026-12-17-rider-apk-nav-latency-TEST-PLAN.md`; Results section filled with measurements, verdicts, root-cause evidence, cleanup.
- Cleanup completed: app left on **Terminal** tab; `adb -s 192.168.29.67:42645 forward --remove tcp:9222` done (forward list empty); `/data/local/tmp/ping_router.log`, `ping_wan.log`, `pr.txt` removed; no device settings changed; no DB writes; no tokens printed in output.
- `docs/agents/current-work.md` Notes updated with a one-paragraph pointer to the diagnosis.

## 7. Next steps (proposed, not implemented)

Decide with the user which path first:

1. **App-side hardening** (small, targeted changes):
   - Add real `AbortController` timeouts (e.g., wrap `getRider24HHistory`, `getRiderEarningHistory`, `getRiderDashboardData`) so timed-out fetches are actually cancelled; add retry/backoff.
   - `EarningsView`: give the initial load a timeout and an error + Retry state; stop the skeleton/empty-state confusion. Guard/back off the 60 s poll during a stall.
   - Rider dashboard History: on timeout/error show an error/retry state instead of "No trips in the last 24 hours"; don't mark TTL fresh on timeout.
   - Review overlapping polls (dashboard 10 s, earnings 60 s) while requests are hung.
   - Files likely: `src/lib/withTimeout.ts`, `src/components/rider/EarningsView.tsx`, `src/app/rider/dashboard/page.tsx`, `src/app/actions/riderActions.ts` or callers.
2. **Scope confirmation before/alongside fixes**:
   - Test the same APK/screen on another Android phone and on mobile data to see if the WebView stall is device/ROM/WebView-159-specific.
   - Optionally check whether the phone's stock browser stutters on the same URL during the same window (device-wide Chromium vs app-only WebView).
   - Re-run a stall capture with streaming logcat to see if a connectivity callback or link-state event coincides with the release; could also check `ConnectivityManager` network callbacks and whether the WebSocket/HTTP2 connection id changes after a stall.

## 8. Open / unverified

- Exact OS/WebView trigger of the queue stall (ColorOS connectivity/network-change handling vs WebView 159 vs stuck h2 connection) — `[unverified]`.
- Whether the stall reproduces on other Android devices or on mobile data — not tested.
- Whether the stall also affects other installed WebView apps / the phone's browser — not tested.
- No fix or spec/ticket change has been made for this rider-APK finding yet (the existing #132 spec / #133–#139 tickets cover the earlier web page-load baseline, not this in-app WebView stall).

## 9. Re-run quick recipe

1. `adb -s 192.168.29.67:42645 shell 'dumpsys webviewupdate | grep -i "Current WebView"'`; find app pid (`pidof com.resto.rider`).
2. `MSYS_NO_PATHCONV=1 adb -s 192.168.29.67:42645 forward tcp:9222 localabstract:webview_devtools_remote_<pid>`.
3. Playwright `chromium.connectOverCDP('http://127.0.0.1:9222')`; create CDP session, `Network.enable`, record `Network.responseReceived.timing`; fire timeouts/retries in page: `fetch('/rider/dashboard?t=' + Date.now(), {cache:'no-store'})` or the exact captured action POST; look for `sendStart` delayed by seconds while headers return in ~100 ms.
4. In parallel: `adb -s 192.168.29.67:42645 shell 'ping -i 1 -W 2 -c 120 8.8.8.8'` (expect 0% loss during a WebView stall).
5. Cleanup: remove forward, delete any device temp files, leave app on Terminal tab. Never print the rider JWT/token from request bodies; only method/header names/timing.
