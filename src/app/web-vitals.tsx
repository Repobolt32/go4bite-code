'use client';

import { useCallback, useEffect, useRef } from 'react';
import { usePathname } from 'next/navigation';
import { useReportWebVitals } from 'next/web-vitals';
import { measureNavTransition } from '@/lib/perf';
import { reportMetric } from '@/lib/metricReporter';

export interface WebVitalMetric {
  id: string;
  name: string;
  value: number;
  rating: 'good' | 'needs-improvement' | 'poor';
  delta: number;
  navigationType?: string;
}

export const TRACKED_WEB_VITALS = ['LCP', 'INP', 'CLS', 'FCP', 'TTFB'] as const;

export function formatWebVital(metric: WebVitalMetric): string {
  const formattedVal = metric.name === 'CLS' ? metric.value.toFixed(3) : `${Math.round(metric.value)}ms`;
  return `[web-vitals] ${metric.name}: ${formattedVal} (${metric.rating})`;
}

export function handleWebVital(metric: WebVitalMetric, route?: string): void {
  const line = formatWebVital(metric);
  console.log(line);
  if (route !== undefined) {
    reportMetric(
      {
        route,
        metric: metric.name,
        value: metric.value,
        rating: metric.rating,
        navigationType: metric.navigationType,
      },
      metric.id,
    );
  }
}

export function WebVitals() {
  const pathname = usePathname();
  const pathnameRef = useRef(pathname);
  const initialRef = useRef(true);

  useEffect(() => {
    pathnameRef.current = pathname;
    if (initialRef.current) {
      initialRef.current = false;
      return;
    }
    measureNavTransition(pathname);
  }, [pathname]);

  const reportVital = useCallback((metric: unknown) => {
    handleWebVital(metric as WebVitalMetric, pathnameRef.current);
  }, []);

  useReportWebVitals(reportVital);

  return null;
}
