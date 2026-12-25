import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  verifyRapidoDropToken: vi.fn(),
  from: vi.fn(),
}));

vi.mock('@/lib/rapidoDropToken', async () => {
  const actual = await vi.importActual<typeof import('@/lib/rapidoDropToken')>(
    '@/lib/rapidoDropToken',
  );
  return {
    ...actual,
    verifyRapidoDropToken: mocks.verifyRapidoDropToken,
  };
});

vi.mock('@/lib/supabaseAdmin', () => ({
  supabaseAdmin: { from: mocks.from },
}));

import RapidoDropPage, { metadata, dynamic } from '@/app/drop/[token]/page';

const ORDER_ID = '123e4567-e89b-12d3-a456-426614174000';
const UNAVAILABLE =
  'Link expired or no longer available — open the Rapido panel on the dashboard again.';

const ELIGIBLE_ORDER = {
  customer_name: 'Jane Doe',
  customer_phone: '9876543210',
  delivery_address: '123 MG Road, Bengaluru',
  lat: 12.9716,
  lng: 77.5946,
  order_status: 'ready',
  rider_id: null,
  deleted_at: null,
};

type QueryResult = { data: unknown; error: { message: string } | null };

let queryResult: QueryResult;
let queryCalls: Array<[string, ...unknown[]]>;

function resetQuery() {
  queryCalls = [];
  mocks.from.mockImplementation(() => {
    const chain: Record<string, unknown> = {};
    for (const method of ['select', 'eq', 'in', 'is', 'maybeSingle', 'single']) {
      chain[method] = (...args: unknown[]) => {
        queryCalls.push([method, ...args]);
        if (method === 'maybeSingle' || method === 'single') {
          return Promise.resolve(queryResult);
        }
        return chain;
      };
    }
    return chain;
  });
}

async function renderPage(token = 'valid-token') {
  const page = await RapidoDropPage({ params: Promise.resolve({ token }) });
  return render(page);
}

describe('Rapido Drop Page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.verifyRapidoDropToken.mockResolvedValue({ valid: true, orderId: ORDER_ID });
    queryResult = { data: ELIGIBLE_ORDER, error: null };
    resetQuery();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('is dynamic and tells crawlers not to index or follow', () => {
    expect(dynamic).toBe('force-dynamic');
    expect(metadata.robots).toMatchObject({ index: false, follow: false });
  });

  it('renders the four receiver rows with copy buttons and a Rapido button for an eligible order', async () => {
    const { container } = await renderPage();

    expect(mocks.verifyRapidoDropToken).toHaveBeenCalledWith('valid-token');
    expect(mocks.from).toHaveBeenCalledWith('orders');
    expect(queryCalls).toContainEqual(['eq', 'id', ORDER_ID]);

    expect(screen.getByText('Jane Doe')).toBeInTheDocument();
    expect(screen.getByText('9876543210')).toBeInTheDocument();
    expect(screen.getByText('123 MG Road, Bengaluru')).toBeInTheDocument();
    expect(screen.getByText('12.9716, 77.5946')).toBeInTheDocument();

    expect(screen.getByRole('button', { name: /copy receiver name/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /copy phone/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /copy address/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /copy location/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /rapido/i })).toBeInTheDocument();

    // Nothing beyond the receiver fields: no order id, pickup, COD, or Maps link.
    const text = container.textContent ?? '';
    expect(text).not.toContain(ORDER_ID);
    expect(text).not.toMatch(/maps\.google|goo\.gl|plus code/i);
    expect(text).not.toMatch(/₹|cod\b/i);
  });

  it('renders the preparing status as eligible too', async () => {
    queryResult = { data: { ...ELIGIBLE_ORDER, order_status: 'preparing' }, error: null };

    await renderPage();

    expect(screen.getByText('Jane Doe')).toBeInTheDocument();
    expect(screen.queryByText(UNAVAILABLE)).not.toBeInTheDocument();
  });

  it('hides the Location row when lat or lng is missing', async () => {
    queryResult = { data: { ...ELIGIBLE_ORDER, lat: null, lng: null }, error: null };

    await renderPage();

    expect(screen.getByText('Jane Doe')).toBeInTheDocument();
    expect(screen.queryByText('Location')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /copy location/i })).not.toBeInTheDocument();
  });

  it('hides the Location row when only one coordinate is present', async () => {
    queryResult = { data: { ...ELIGIBLE_ORDER, lat: 12.9716, lng: null }, error: null };

    await renderPage();

    expect(screen.queryByText('Location')).not.toBeInTheDocument();
    expect(screen.queryByText(/12\.9716/)).not.toBeInTheDocument();
  });

  it('rejects an invalid or expired token without querying the database or exposing PII', async () => {
    mocks.verifyRapidoDropToken.mockResolvedValue({ valid: false, error: 'jwt expired' });

    const { container } = await renderPage('expired-token');

    expect(screen.getByText(UNAVAILABLE)).toBeInTheDocument();
    expect(mocks.from).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('Jane Doe');
    expect(container.textContent).not.toContain('9876543210');
    expect(container.textContent).not.toContain('123 MG Road');
    expect(container.textContent).not.toContain('12.9716');
  });

  it.each([
    ['cancelled', { order_status: 'cancelled', rider_id: null }],
    ['delivered', { order_status: 'delivered', rider_id: null }],
    ['confirmed', { order_status: 'confirmed', rider_id: null }],
    ['out for delivery', { order_status: 'out_for_delivery', rider_id: null }],
    ['rider assigned', { order_status: 'ready', rider_id: 'rider-uuid-1' }],
    ['soft deleted', { order_status: 'ready', rider_id: null, deleted_at: '2026-12-21T09:00:00Z' }],
  ])('renders the unavailable state without PII for a %s order', async (_label, override) => {
    queryResult = { data: { ...ELIGIBLE_ORDER, ...override }, error: null };

    const { container } = await renderPage();

    expect(screen.getByText(UNAVAILABLE)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /copy/i })).not.toBeInTheDocument();
    expect(container.textContent).not.toContain('Jane Doe');
    expect(container.textContent).not.toContain('9876543210');
    expect(container.textContent).not.toContain('123 MG Road');
    expect(container.textContent).not.toContain('12.9716');
  });

  it('renders unavailable when the order no longer exists or the lookup errors', async () => {
    queryResult = { data: null, error: null };
    let view = await renderPage();
    expect(screen.getByText(UNAVAILABLE)).toBeInTheDocument();
    view.unmount();

    queryResult = { data: null, error: { message: 'db down' } };
    view = await renderPage();
    expect(screen.getByText(UNAVAILABLE)).toBeInTheDocument();
    expect(view.container.textContent).not.toContain('Jane Doe');
  });

  it('re-checks eligibility in code even if the row slips past the query', async () => {
    queryResult = {
      data: { ...ELIGIBLE_ORDER, order_status: 'cancelled' },
      error: null,
    };

    await renderPage();

    expect(screen.getByText(UNAVAILABLE)).toBeInTheDocument();
  });
});
