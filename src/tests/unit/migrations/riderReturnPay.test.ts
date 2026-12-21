import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const MIGRATION_PATH = resolve('supabase/migrations/20261222000000_rider_return_pay.sql');

describe('20261222000000_rider_return_pay migration', () => {
  it('adds return pay settings columns and bounds constraint on app_settings', () => {
    const sql = readFileSync(MIGRATION_PATH, 'utf8');
    expect(sql).toMatch(/ALTER TABLE public\.app_settings/i);
    expect(sql).toMatch(/return_pay_enabled\s+BOOLEAN\s+NOT\s+NULL\s+DEFAULT\s+false/i);
    expect(sql).toMatch(/return_pay_per_km\s+INTEGER\s+NOT\s+NULL\s+DEFAULT\s+3/i);
    expect(sql).toMatch(/return_pay_per_km\s*>=\s*1\s+AND\s+return_pay_per_km\s*<=\s*1000/i);
  });

  it('adds nullable rider_base_pay and rider_return_pay columns to orders', () => {
    const sql = readFileSync(MIGRATION_PATH, 'utf8');
    expect(sql).toMatch(/ALTER TABLE public\.orders/i);
    expect(sql).toMatch(/rider_base_pay\s+NUMERIC\(10,2\)/i);
    expect(sql).toMatch(/rider_return_pay\s+NUMERIC\(10,2\)/i);
  });

  it('updates create_order_with_items with search_path pin, breakdown fields, and service_role-only grants', () => {
    const sql = readFileSync(MIGRATION_PATH, 'utf8');
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.create_order_with_items\(/i);
    expect(sql).toMatch(/SET search_path\s*=\s*public/i);
    expect(sql).toMatch(/rider_base_pay/i);
    expect(sql).toMatch(/rider_return_pay/i);
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.create_order_with_items\(jsonb, jsonb\)\s+FROM PUBLIC, anon, authenticated/i);
    expect(sql).toMatch(/GRANT EXECUTE ON FUNCTION public\.create_order_with_items\(jsonb, jsonb\)\s+TO service_role/i);
  });
});
