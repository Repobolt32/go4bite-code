import 'dotenv/config';
import type { CapacitorConfig } from '@capacitor/cli';

const serverUrl = process.env.CAPACITOR_SERVER_URL;
if (!serverUrl) {
  throw new Error(
    'CAPACITOR_SERVER_URL is unset. Set CAPACITOR_SERVER_URL in .env or environment ' +
      '(see .env.example). Dev builds must set http://localhost:3000/rider explicitly; ' +
      'production builds must set your deployed https URL.',
  );
}

// A loopback URL resolves to the phone itself, so it only works with an active
// `adb reverse` tunnel plus a dev server on the PC. Baking it into an APK leaves
// the app stuck on the splash. Require an explicit opt-in for local dev.
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '10.0.2.2']);
const { hostname } = new URL(serverUrl);
if (LOOPBACK_HOSTS.has(hostname) && process.env.CAPACITOR_ALLOW_LOOPBACK !== '1') {
  throw new Error(
    `CAPACITOR_SERVER_URL points at loopback host "${hostname}". An APK built with this ` +
      'URL hangs on the splash unless adb reverse is active. Use your deployed https URL, ' +
      'or set CAPACITOR_ALLOW_LOOPBACK=1 for local dev.',
  );
}

const config: CapacitorConfig = {
  appId: process.env.CAPACITOR_APP_ID || 'com.resto.rider',
  appName: process.env.NEXT_PUBLIC_RESTO_NAME || 'Restaurant Rider',
  webDir: 'out',
  server: {
    url: serverUrl,
    cleartext: false,
  },
  plugins: {
    CapacitorHttp: {
      enabled: false,
    },
    SplashScreen: {
      // Safety net: hide even when the remote page never loads. JS hides it
      // earlier on a successful load; this prevents an infinite splash.
      launchAutoHide: true,
      launchShowDuration: 5000,
    },
  },
};

export default config;
