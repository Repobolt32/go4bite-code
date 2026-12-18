'use client';

import { useEffect, useRef, useState } from 'react';
import { DayPicker, type DateRange } from 'react-day-picker';
import 'react-day-picker/style.css';
import { Calendar, ChevronDown } from 'lucide-react';
import {
  REPORT_MAX_DAYS,
  dateToIstDateString,
  formatReportRangeHeading,
  getTodayIstDate,
  istDateStringToDate,
} from '@/lib/reportRange';

interface ReportRangePickerProps {
  start?: string;
  end?: string;
  onRangeSelect: (range: { start: string; end: string }) => void;
  disabled?: boolean;
}

function buildRangeFromStrings(start?: string, end?: string): DateRange | undefined {
  if (!start || !end) return undefined;
  const from = istDateStringToDate(start);
  const to = istDateStringToDate(end);
  if (!from || !to) return undefined;
  return { from, to };
}

/**
 * Popover calendar range picker operating strictly on IST calendar dates.
 * Supports two-click range selection, single-day selection (clicking the same
 * day twice), month/year dropdown jump, and disables future IST dates.
 */
export default function ReportRangePicker({
  start,
  end,
  onRangeSelect,
  disabled = false,
}: ReportRangePickerProps) {
  const [open, setOpen] = useState(false);
  const [draftRange, setDraftRange] = useState<DateRange | undefined>(() =>
    buildRangeFromStrings(start, end),
  );
  const [displayMonth, setDisplayMonth] = useState<Date | undefined>(() =>
    end ? istDateStringToDate(end) : undefined,
  );
  const [rangeHint, setRangeHint] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) {
      setDraftRange(buildRangeFromStrings(start, end));
    }
  }, [open, start, end]);

  useEffect(() => {
    if (!open) return;

    const handleMouseDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
        setRangeHint(null);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        setRangeHint(null);
      }
    };

    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const handleToggle = () => {
    if (disabled) return;
    if (!open) {
      const committed = buildRangeFromStrings(start, end);
      setDraftRange(committed);
      setDisplayMonth(committed?.to ?? committed?.from ?? istDateStringToDate(getTodayIstDate()));
      setRangeHint(null);
      setOpen(true);
    } else {
      setOpen(false);
      setRangeHint(null);
    }
  };

  const handleSelect = (nextRange: DateRange | undefined) => {
    const wasWaitingForEnd = Boolean(draftRange?.from && !draftRange.to);

    if (!nextRange?.from) {
      setDraftRange(undefined);
      setRangeHint(null);
      return;
    }

    if (!nextRange.to) {
      setDraftRange(nextRange);
      setRangeHint(
        wasWaitingForEnd
          ? `Maximum range is ${REPORT_MAX_DAYS} days — starting a new range from this date.`
          : 'Select an end date, or click the same day again for a 1-day report.',
      );
      return;
    }

    const fromStr = dateToIstDateString(nextRange.from);
    const toStr = dateToIstDateString(nextRange.to);
    if (!fromStr || !toStr) return;

    const [normalizedStart, normalizedEnd] =
      fromStr <= toStr ? [fromStr, toStr] : [toStr, fromStr];

    setDraftRange(nextRange);
    setRangeHint(null);
    setOpen(false);
    onRangeSelect({ start: normalizedStart, end: normalizedEnd });
  };

  const formattedRange = start && end ? formatReportRangeHeading(start, end) : '';
  const triggerLabel = formattedRange || 'Select date range';
  const todayDate = open ? istDateStringToDate(getTodayIstDate()) : undefined;

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        data-testid="report-range-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Report date range: ${triggerLabel}`}
        disabled={disabled}
        onClick={handleToggle}
        className="flex items-center gap-2.5 px-4 py-2.5 rounded-xl text-sm font-bold text-slate-700 bg-white hover:bg-slate-50 border border-slate-200 shadow-xs transition-all min-h-[44px] disabled:opacity-60"
      >
        <Calendar size={17} className="text-primary shrink-0" />
        <span>{triggerLabel}</span>
        <ChevronDown
          size={15}
          className={`text-slate-400 transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Select report date range"
          className="absolute left-0 sm:left-auto sm:right-0 mt-2 z-40 bg-white border border-slate-200 rounded-2xl shadow-xl p-4 w-max max-w-[calc(100vw-2rem)]"
        >
          <DayPicker
            mode="range"
            required
            resetOnSelect
            timeZone="Asia/Kolkata"
            captionLayout="dropdown"
            navLayout="around"
            max={REPORT_MAX_DAYS - 1}
            selected={draftRange}
            onSelect={handleSelect}
            month={displayMonth}
            onMonthChange={setDisplayMonth}
            today={todayDate}
            endMonth={todayDate}
            disabled={todayDate ? { after: todayDate } : undefined}
            style={{
              ['--rdp-accent-color' as string]: 'var(--color-primary, #E11D48)',
              ['--rdp-accent-background-color' as string]: '#ffe4e6',
              ['--rdp-day-height' as string]: '38px',
              ['--rdp-day-width' as string]: '38px',
              ['--rdp-day_button-height' as string]: '36px',
              ['--rdp-day_button-width' as string]: '36px',
            }}
          />
          {rangeHint && (
            <p className="mt-2 pt-2 border-t border-slate-100 text-xs font-medium text-slate-500 max-w-[270px]">
              {rangeHint}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
