import { hkdfSync } from 'node:crypto';
import { SignJWT } from 'jose';

export const ADMIN_ROUTES = [
  '/admin/orders',
  '/admin/menu',
  '/admin/reports',
  '/admin/cancelled-orders',
  '/admin/riders',
  '/admin/settings',
  '/admin/settlements',
  '/admin/offers',
  '/admin/plan',
];

export const PUBLIC_ROUTES = [
  '/',
  '/checkout',
  '/track',
  '/rider/login',
  '/admin/login',
];

export function parseMeasureArgs(argv) {
  let baseUrl = process.env.MEASURE_BASE_URL || 'http://127.0.0.1:3100';
  let runs = 3;
  let jsonOnly = false;
  let skipBrowser = false;
  let outPath = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--base-url' && argv[i + 1]) {
      baseUrl = argv[++i];
    } else if (arg.startsWith('--base-url=')) {
      baseUrl = arg.slice('--base-url='.length);
    } else if (arg === '--runs' && argv[i + 1]) {
      const parsedRuns = Number.parseInt(argv[++i], 10);
      runs = Number.isFinite(parsedRuns) ? Math.max(1, parsedRuns) : 3;
    } else if (arg.startsWith('--runs=')) {
      const parsedRuns = Number.parseInt(arg.slice('--runs='.length), 10);
      runs = Number.isFinite(parsedRuns) ? Math.max(1, parsedRuns) : 3;
    } else if (arg === '--json') {
      jsonOnly = true;
    } else if (arg === '--no-browser') {
      skipBrowser = true;
    } else if (arg === '--out' && argv[i + 1]) {
      outPath = argv[++i];
    } else if (arg.startsWith('--out=')) {
      outPath = arg.slice('--out='.length);
    }
  }

  return {
    baseUrl: baseUrl.replace(/\/+$/, ''),
    runs,
    jsonOnly,
    skipBrowser,
    outPath,
  };
}

export function deriveAdminSecret(env = process.env) {
  const override = env.JWT_ADMIN_SECRET;
  if (override) return new TextEncoder().encode(override);

  const jwtSecret = env.JWT_SECRET;
  if (!jwtSecret) {
    throw new Error('JWT_SECRET (or JWT_ADMIN_SECRET) is required to mint an admin session.');
  }

  return new Uint8Array(
    hkdfSync(
      'sha256',
      new TextEncoder().encode(jwtSecret),
      new TextEncoder().encode('go4bite-jwt-v2'),
      new TextEncoder().encode('go4bite:admin'),
      32,
    ),
  );
}

export async function signAdminSessionToken(tokenVersion, env = process.env) {
  return new SignJWT({ role: 'admin', token_version: tokenVersion })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('go4bite')
    .setAudience('go4bite:admin')
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(deriveAdminSecret(env));
}

export function median(values) {
  const valid = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (valid.length === 0) return null;
  const mid = Math.floor(valid.length / 2);
  return valid.length % 2 === 1
    ? Math.round(valid[mid] * 10) / 10
    : Math.round(((valid[mid - 1] + valid[mid]) / 2) * 10) / 10;
}

function fmtNum(val, suffix = '') {
  if (val === null || val === undefined || Number.isNaN(val)) return '-';
  return `${val}${suffix}`;
}

export function formatMeasurementTable(report) {
  const headers = [
    'Route',
    'Group',
    'Status',
    'TTFB',
    'Total',
    'HTML KB',
    'Script KB',
    'FCP',
    'LCP',
    'Actions',
    'Admin GETs',
  ];

  const rows = report.routes.map((r) => [
    r.route,
    r.auth ? 'admin' : 'public',
    String(r.status ?? '-'),
    fmtNum(r.ttfbMs, ' ms'),
    fmtNum(r.totalMs, ' ms'),
    r.htmlBytes != null ? (r.htmlBytes / 1024).toFixed(1) : '-',
    fmtNum(r.scriptKb),
    fmtNum(r.fcpMs, ' ms'),
    fmtNum(r.lcpMs, ' ms'),
    fmtNum(r.actionCount),
    fmtNum(r.adminApiGetCount),
  ]);

  const widths = headers.map((h, col) =>
    Math.max(h.length, ...rows.map((row) => row[col].length)),
  );

  const renderRow = (cells) =>
    cells.map((cell, i) => (i <= 1 ? cell.padEnd(widths[i]) : cell.padStart(widths[i]))).join(' | ');

  const sep = widths.map((w) => '-'.repeat(w)).join('-+-');
  const lines = [
    `Base URL: ${report.baseUrl} | Runs/route: ${report.runs} | Measured: ${report.measuredAt}`,
    renderRow(headers),
    sep,
    ...rows.map(renderRow),
  ];

  if (report.clientNav) {
    lines.push(
      '',
      `Client nav (${report.clientNav.from} -> ${report.clientNav.to}): ${report.clientNav.actionCount} Server Actions, ${report.clientNav.adminApiGetCount} /api/admin GETs (${report.clientNav.durationMs} ms)`,
    );
  }

  return lines.join('\n');
}
