import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const MIGRATION_PATH = resolve('supabase/migrations/20261222000002_rider_peak_pay.sql');

describe('20261222000002_rider_peak_pay migration', () => {
  it('adds peak pay settings columns and check constraints on app_settings', () => {
    const sql = readFileSync(MIGRATION_PATH, 'utf8');
    expect(sql).toMatch(/ALTER TABLE public\.app_settings/i);
    expect(sql).toMatch(/peak_pay_enabled\s+BOOLEAN\s+NOT\s+NULL\s+DEFAULT\s+false/i);
    expect(sql).toMatch(/peak_pay_start\s+TEXT/i);
    expect(sql).toMatch(/peak_pay_end\s+TEXT/i);
    expect(sql).toMatch(/peak_pay_amount\s+INTEGER\s+NOT\s+NULL\s+DEFAULT\s+0/i);
    expect(sql).toMatch(/chk_app_settings_peak_pay/i);
    expect(sql).toMatch(/peak_pay_amount\s*>=\s*0/i);
    expect(sql).toMatch(/peak_pay_amount\s*<=\s*1000/i);
    expect(sql).toMatch(/peak_pay_start\s*<\s*peak_pay_end/i);
  });

  it('adds nullable rider_peak_pay column to orders', () => {
    const sql = readFileSync(MIGRATION_PATH, 'utf8');
    expect(sql).toMatch(/ALTER TABLE public\.orders/i);
    expect(sql).toMatch(/rider_peak_pay\s+NUMERIC\(10,2\)/i);
  });

  it('updates create_order_with_items with search_path pin, rider_peak_pay, and service_role-only grants', () => {
    const sql = readFileSync(MIGRATION_PATH, 'utf8');
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.create_order_with_items\(/i);
    expect(sql).toMatch(/SET search_path\s*=\s*public/i);
    expect(sql).toMatch(/rider_peak_pay/i);
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.create_order_with_items\(jsonb, jsonb\)\s+FROM PUBLIC, anon, authenticated/i);
    expect(sql).toMatch(/GRANT EXECUTE ON FUNCTION public\.create_order_with_items\(jsonb, jsonb\)\s+TO service_role/i);
  });
});
