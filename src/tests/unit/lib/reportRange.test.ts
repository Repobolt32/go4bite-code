import { describe, it, expect } from 'vitest';
import {
  REPORT_DEFAULT_DAYS,
  REPORT_MAX_DAYS,
  getTodayIstDate,
  getDefaultReportRange,
  resolveReportRange,
  getIstDayBoundsUtc,
  enumerateReportDates,
  formatReportRangeHeading,
  istDateStringToDate,
  dateToIstDateString,
} from '@/lib/reportRange';

describe('reportRange', () => {
  describe('constants and IST default range', () => {
    it('exports expected range limits', () => {
      expect(REPORT_DEFAULT_DAYS).toBe(7);
      expect(REPORT_MAX_DAYS).toBe(90);
    });

    it('computes today in IST across UTC midnight boundary', () => {
      // 2026-12-18T18:29:59Z is 2026-12-18 23:59:59 IST
      expect(getTodayIstDate(new Date('2026-12-18T18:29:59.999Z'))).toBe('2026-12-18');
      // 2026-12-18T18:30:00Z is 2026-12-19 00:00:00 IST
      expect(getTodayIstDate(new Date('2026-12-18T18:30:00.000Z'))).toBe('2026-12-19');
    });

    it('returns inclusive 7-day default range ending today IST', () => {
      const now = new Date('2026-12-18T10:00:00+05:30');
      expect(getDefaultReportRange(now)).toEqual({
        start: '2026-12-12',
        end: '2026-12-18',
      });
    });

    it('handles month boundary when computing default 7-day range', () => {
      const now = new Date('2026-03-02T09:00:00+05:30');
      expect(getDefaultReportRange(now)).toEqual({
        start: '2026-02-24',
        end: '2026-03-02',
      });
    });
  });

  describe('resolveReportRange', () => {
    const now = new Date('2026-12-18T12:00:00+05:30');
    const defaultRange = { start: '2026-12-12', end: '2026-12-18' };

    it('falls back to default 7-day range when input is omitted or incomplete', () => {
      expect(resolveReportRange(undefined, now)).toEqual(defaultRange);
      expect(resolveReportRange({}, now)).toEqual(defaultRange);
      expect(resolveReportRange({ start: '2026-12-10' }, now)).toEqual(defaultRange);
      expect(resolveReportRange({ end: '2026-12-18' }, now)).toEqual(defaultRange);
    });

    it('falls back to default when dates are malformed or non-existent calendar dates', () => {
      expect(resolveReportRange({ start: 'bad', end: '2026-12-18' }, now)).toEqual(defaultRange);
      expect(resolveReportRange({ start: '2026-12-1', end: '2026-12-18' }, now)).toEqual(defaultRange);
      expect(resolveReportRange({ start: '2026-02-30', end: '2026-03-05' }, now)).toEqual(defaultRange);
      expect(resolveReportRange({ start: '2026-02-29', end: '2026-03-05' }, now)).toEqual(defaultRange);
      expect(resolveReportRange({ start: '2026-13-01', end: '2026-12-18' }, now)).toEqual(defaultRange);
    });

    it('accepts valid multi-day and single-day ranges', () => {
      expect(resolveReportRange({ start: '2026-12-01', end: '2026-12-10' }, now)).toEqual({
        start: '2026-12-01',
        end: '2026-12-10',
      });
      expect(resolveReportRange({ start: '2026-12-18', end: '2026-12-18' }, now)).toEqual({
        start: '2026-12-18',
        end: '2026-12-18',
      });
    });

    it('accepts leap-day Feb 29 in a leap year', () => {
      const leapNow = new Date('2028-03-05T12:00:00+05:30');
      expect(resolveReportRange({ start: '2028-02-28', end: '2028-03-01' }, leapNow)).toEqual({
        start: '2028-02-28',
        end: '2028-03-01',
      });
    });

    it('swaps inverted ranges', () => {
      expect(resolveReportRange({ start: '2026-12-15', end: '2026-12-10' }, now)).toEqual({
        start: '2026-12-10',
        end: '2026-12-15',
      });
    });

    it('falls back to default when end date is in the future (IST)', () => {
      expect(resolveReportRange({ start: '2026-12-15', end: '2026-12-19' }, now)).toEqual(defaultRange);
      // Even if inverted with a future date
      expect(resolveReportRange({ start: '2026-12-19', end: '2026-12-15' }, now)).toEqual(defaultRange);
    });

    it('allows exactly 90 inclusive days and rejects 91+ days back to default', () => {
      // 2026-09-20 through 2026-12-18: Sep has 11 days (20..30), Oct 31, Nov 30, Dec 18 -> 11+31+30+18 = 90 days
      expect(resolveReportRange({ start: '2026-09-20', end: '2026-12-18' }, now)).toEqual({
        start: '2026-09-20',
        end: '2026-12-18',
      });
      // 2026-09-19 through 2026-12-18 -> 91 days -> fallback to default
      expect(resolveReportRange({ start: '2026-09-19', end: '2026-12-18' }, now)).toEqual(defaultRange);
    });
  });

  describe('getIstDayBoundsUtc', () => {
    it('computes inclusive IST start midnight and exclusive end+1 midnight in UTC', () => {
      // 2026-12-12 00:00:00+05:30 = 2026-12-11T18:30:00.000Z
      // 2026-12-19 00:00:00+05:30 = 2026-12-18T18:30:00.000Z
      expect(getIstDayBoundsUtc('2026-12-12', '2026-12-18')).toEqual({
        startIso: '2026-12-11T18:30:00.000Z',
        endExclusiveIso: '2026-12-18T18:30:00.000Z',
      });
    });

    it('handles single-day bounds and year rollover cleanly', () => {
      expect(getIstDayBoundsUtc('2026-12-31', '2026-12-31')).toEqual({
        startIso: '2026-12-30T18:30:00.000Z',
        endExclusiveIso: '2026-12-31T18:30:00.000Z',
      });
    });
  });

  describe('enumerateReportDates', () => {
    it('enumerates ascending dates across month boundaries and handles single-day ranges', () => {
      expect(enumerateReportDates('2026-11-29', '2026-12-02')).toEqual([
        '2026-11-29',
        '2026-11-30',
        '2026-12-01',
        '2026-12-02',
      ]);
      expect(enumerateReportDates('2026-12-18', '2026-12-18')).toEqual(['2026-12-18']);
    });
  });

  describe('formatReportRangeHeading', () => {
    it('formats multi-day and single-day ranges in en-IN Asia/Kolkata without Invalid Date', () => {
      expect(formatReportRangeHeading('2026-12-12', '2026-12-18')).toBe('12 Dec 2026 – 18 Dec 2026');
      expect(formatReportRangeHeading('2026-12-18', '2026-12-18')).toBe('18 Dec 2026');
      expect(formatReportRangeHeading('invalid', '2026-12-18')).toBe('');
    });
  });

  describe('istDateStringToDate & dateToIstDateString', () => {
    it('round-trips valid IST YYYY-MM-DD dates without timezone shift', () => {
      const date = istDateStringToDate('2026-12-10');
      expect(date).toBeInstanceOf(Date);
      expect(date?.toISOString()).toBe('2026-12-09T18:30:00.000Z');
      expect(dateToIstDateString(date!)).toBe('2026-12-10');
    });

    it('returns undefined / empty string for invalid inputs', () => {
      expect(istDateStringToDate('2026-02-30')).toBeUndefined();
      expect(istDateStringToDate('not-a-date')).toBeUndefined();
      expect(dateToIstDateString(new Date('invalid'))).toBe('');
    });
  });
});
