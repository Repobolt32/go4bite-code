#!/usr/bin/env node
import dotenv from 'dotenv';
dotenv.config({ quiet: true });
import http from 'node:http';
import https from 'node:https';
import { writeFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import {
  ADMIN_ROUTES,
  PUBLIC_ROUTES,
  formatMeasurementTable,
  median,
  parseMeasureArgs,
  signAdminSessionToken,
} from './lib/measure-page-load-lib.mjs';

async function fetchAdminTokenVersion() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const key = (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY)?.trim();
  if (!url || !key) {
    throw new Error('NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SECRET_KEY are required.');
  }

  const supabase = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data, error } = await supabase
    .from('admin_session_state')
    .select('token_version')
    .eq('id', 'global')
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to read admin token_version: ${error.message}`);
  }
  return typeof data?.token_version === 'number' ? data.token_version : 0;
}

function measureHttpOnce(targetUrl, cookieHeader) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const transport = parsed.protocol === 'https:' ? https : http;
    const start = performance.now();

    const req = transport.request(
      parsed,
      {
        method: 'GET',
        headers: cookieHeader ? { Cookie: cookieHeader } : {},
      },
      (res) => {
        const ttfbMs = performance.now() - start;
        let bytes = 0;
        res.on('data', (chunk) => {
          bytes += chunk.length;
        });
        res.on('end', () => {
          const totalMs = performance.now() - start;
          resolve({
            status: res.statusCode ?? 0,
            ttfbMs,
            totalMs,
            htmlBytes: bytes,
          });
        });
      },
    );

    req.on('error', reject);
    req.setTimeout(20_000, () => {
      req.destroy(new Error(`HTTP timeout after 20s for ${parsed.pathname}`));
    });
    req.end();
  });
}

async function measureBrowserRoutes(baseUrl, routes, adminToken) {
  const { chromium } = await import('@playwright/test');
  const browser = await chromium.launch({ headless: true });

  const results = new Map();
  let clientNav = null;

  try {
    const parsedBase = new URL(baseUrl);
    const context = await browser.newContext();
    await context.addCookies([
      {
        name: 'admin_session',
        value: adminToken,
        domain: parsedBase.hostname,
        path: '/',
        httpOnly: true,
        sameSite: 'Lax',
        secure: parsedBase.protocol === 'https:',
      },
    ]);

    for (const entry of routes) {
      const page = await context.newPage();
      await page.addInitScript(() => {
        window.__measureVitals = { fcp: null, lcp: null };
        try {
          new PerformanceObserver((list) => {
            for (const item of list.getEntries()) {
              if (item.name === 'first-contentful-paint' && window.__measureVitals.fcp === null) {
                window.__measureVitals.fcp = item.startTime;
              }
            }
          }).observe({ type: 'paint', buffered: true });
        } catch {}
        try {
          new PerformanceObserver((list) => {
            const entries = list.getEntries();
            if (entries.length > 0) {
              window.__measureVitals.lcp = entries[entries.length - 1].startTime;
            }
          }).observe({ type: 'largest-contentful-paint', buffered: true });
        } catch {}
      });

      let actionCount = 0;
      let adminApiGetCount = 0;
      let totalBytes = 0;
      let scriptBytes = 0;
      let scriptCount = 0;

      page.on('request', (req) => {
        const method = req.method();
        const url = new URL(req.url());
        if (method === 'POST' && req.headers()['next-action']) {
          actionCount += 1;
        } else if (method === 'GET' && url.pathname.startsWith('/api/admin/')) {
          adminApiGetCount += 1;
        }
      });

      page.on('response', async (res) => {
        try {
          const req = res.request();
          const resourceType = req.resourceType();
          const headers = res.headers();
          const contentLen = Number.parseInt(headers['content-length'] || '', 10);
          let size = Number.isFinite(contentLen) && contentLen > 0 ? contentLen : 0;
          if (size === 0 && resourceType === 'script') {
            const buf = await res.body().catch(() => null);
            if (buf) size = buf.length;
          }
          totalBytes += size;
          if (resourceType === 'script') {
            scriptBytes += size;
            scriptCount += 1;
          }
        } catch {}
      });

      await page.goto(`${baseUrl}${entry.route}`, { waitUntil: 'networkidle', timeout: 25_000 }).catch(() => {});
      await page.waitForTimeout(400);

      const perf = await page.evaluate(() => {
        const v = window.__measureVitals || { fcp: null, lcp: null };
        const resources = performance.getEntriesByType('resource');
        let resTotalBytes = 0;
        let resScriptBytes = 0;
        let resScriptCount = 0;
        for (const r of resources) {
          const size = r.encodedBodySize || r.transferSize || 0;
          resTotalBytes += size;
          if (r.initiatorType === 'script' || /\.js(\?|$)/.test(r.name)) {
            resScriptBytes += size;
            resScriptCount += 1;
          }
        }
        return {
          fcpMs: v.fcp !== null ? Math.round(v.fcp * 10) / 10 : null,
          lcpMs: v.lcp !== null ? Math.round(v.lcp * 10) / 10 : null,
          resTotalBytes,
          resScriptBytes,
          resScriptCount,
        };
      });

      results.set(entry.route, {
        fcpMs: perf.fcpMs,
        lcpMs: perf.lcpMs,
        totalKb: Math.round(((perf.resTotalBytes || totalBytes) / 1024) * 10) / 10,
        scriptKb: Math.round(((perf.resScriptBytes || scriptBytes) / 1024) * 10) / 10,
        scriptCount: perf.resScriptCount || scriptCount,
        actionCount,
        adminApiGetCount,
      });

      await page.close();
    }

    // Measure client-side navigation: /admin/menu -> /admin/orders
    const navPage = await context.newPage();
    await navPage.goto(`${baseUrl}/admin/menu`, { waitUntil: 'networkidle', timeout: 25_000 }).catch(() => {});
    await navPage.waitForTimeout(400);

    let navActionCount = 0;
    let navAdminApiGetCount = 0;
    navPage.on('request', (req) => {
      const method = req.method();
      const url = new URL(req.url());
      if (method === 'POST' && req.headers()['next-action']) {
        navActionCount += 1;
      } else if (method === 'GET' && url.pathname.startsWith('/api/admin/')) {
        navAdminApiGetCount += 1;
      }
    });

    const navStart = performance.now();
    const ordersLink = navPage.locator('a[href="/admin/orders"]').first();
    if ((await ordersLink.count()) > 0) {
      await ordersLink.click();
      await navPage.waitForURL('**/admin/orders', { timeout: 15_000 });
      await navPage.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
      await navPage.waitForTimeout(400);
      clientNav = {
        from: '/admin/menu',
        to: '/admin/orders',
        durationMs: Math.round((performance.now() - navStart) * 10) / 10,
        actionCount: navActionCount,
        adminApiGetCount: navAdminApiGetCount,
      };
    }
    await navPage.close();
    await context.close();
  } finally {
    await browser.close();
  }

  return { results, clientNav };
}

async function main() {
  const opts = parseMeasureArgs(process.argv.slice(2));
  const tokenVersion = await fetchAdminTokenVersion();
  const adminToken = await signAdminSessionToken(tokenVersion);
  const cookieHeader = `admin_session=${adminToken}`;

  const routeDefs = [
    ...ADMIN_ROUTES.map((route) => ({ route, auth: true })),
    ...PUBLIC_ROUTES.map((route) => ({ route, auth: false })),
  ];

  const httpResults = new Map();
  for (const entry of routeDefs) {
    const samples = [];
    for (let i = 0; i < opts.runs; i += 1) {
      samples.push(
        await measureHttpOnce(`${opts.baseUrl}${entry.route}`, entry.auth ? cookieHeader : ''),
      );
    }
    const last = samples[samples.length - 1];
    httpResults.set(entry.route, {
      status: last.status,
      ttfbMs: median(samples.map((s) => s.ttfbMs)),
      totalMs: median(samples.map((s) => s.totalMs)),
      htmlBytes: last.htmlBytes,
    });
  }

  let browserData = { results: new Map(), clientNav: null };
  if (!opts.skipBrowser) {
    browserData = await measureBrowserRoutes(opts.baseUrl, routeDefs, adminToken);
  }

  const report = {
    baseUrl: opts.baseUrl,
    runs: opts.runs,
    measuredAt: new Date().toISOString(),
    routes: routeDefs.map((entry) => {
      const httpMetrics = httpResults.get(entry.route) || {};
      const browserMetrics = browserData.results.get(entry.route) || {};
      return {
        route: entry.route,
        auth: entry.auth,
        status: httpMetrics.status ?? null,
        ttfbMs: httpMetrics.ttfbMs ?? null,
        totalMs: httpMetrics.totalMs ?? null,
        htmlBytes: httpMetrics.htmlBytes ?? null,
        totalKb: browserMetrics.totalKb ?? null,
        scriptKb: browserMetrics.scriptKb ?? null,
        scriptCount: browserMetrics.scriptCount ?? null,
        fcpMs: browserMetrics.fcpMs ?? null,
        lcpMs: browserMetrics.lcpMs ?? null,
        actionCount: browserMetrics.actionCount ?? null,
        adminApiGetCount: browserMetrics.adminApiGetCount ?? null,
      };
    }),
    clientNav: browserData.clientNav,
  };

  if (opts.outPath) {
    writeFileSync(opts.outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }

  if (opts.jsonOnly) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatMeasurementTable(report));
    console.log('\n--- JSON ---');
    console.log(JSON.stringify(report, null, 2));
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : 'Measurement failed');
  process.exit(1);
});
