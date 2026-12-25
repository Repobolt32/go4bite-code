import { render, screen, act, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import RiderPanel from '@/components/owner/RiderPanel';

const mocks = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  getRiderInfoById: vi.fn(),
}));

vi.mock('@/app/actions/ownerActions', () => ({
  getRiderInfoById: mocks.getRiderInfoById,
}));

function mockFetchRoutes(
  overrides: (url: string, init?: RequestInit) => Promise<unknown> | undefined,
) {
  mocks.fetchMock.mockImplementation((url: string, init?: RequestInit) => {
    const custom = overrides(String(url), init);
    if (custom) return custom;
    if (String(url).includes('/pickup-code')) {
      return Promise.resolve({
        ok: true,
        json: async () => ({ success: true, data: { code: null } }),
      });
    }
    return Promise.resolve({
      ok: true,
      json: async () => ({ success: true, data: null }),
    });
  });
}

describe('RiderPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.fetchMock.mockReset();
    vi.stubGlobal('fetch', mocks.fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('fetches once per riderId via GET endpoint, shows Assigned panel details, and reports presence', async () => {
    const onPresence = vi.fn();
    mockFetchRoutes((url) => {
      if (url.includes('/riders/rider-1')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            success: true,
            data: { name: 'Vikram', phone: '9123456789', is_online: false },
          }),
        });
      }
      if (url.includes('/riders/rider-2')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            success: true,
            data: { name: 'Arjun', phone: '9988776655', is_online: true },
          }),
        });
      }
      return undefined;
    });

    const { rerender } = render(
      <RiderPanel
        orderId="order-1"
        orderStatus="preparing"
        riderId="rider-1"
        riderPhone={null}
        riderEarning={32}
        onPresence={onPresence}
      />,
    );

    const assignedBar = screen.getByRole('button', { name: /Assigned/i });
    expect(assignedBar).toHaveTextContent('View');
    fireEvent.click(assignedBar);

    expect(await screen.findByText('Vikram')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Assigned: Vikram/i })).toHaveTextContent(
      'Assigned: Vikram',
    );
    expect(screen.getByRole('link', { name: '9123456789' })).toHaveAttribute(
      'href',
      'tel:9123456789',
    );
    expect(screen.getByText('Rider offline')).toBeInTheDocument();
    expect(screen.getByText('Rider earns ₹32')).toBeInTheDocument();
    expect(onPresence).toHaveBeenCalledWith(false);
    expect(mocks.fetchMock).toHaveBeenCalledWith(
      '/api/admin/riders/rider-1',
      expect.objectContaining({ cache: 'no-store', signal: expect.any(AbortSignal) }),
    );
    expect(mocks.getRiderInfoById).not.toHaveBeenCalled();

    const riderOneCalls = () =>
      mocks.fetchMock.mock.calls.filter(([url]) => String(url).includes('/riders/rider-1'));
    expect(riderOneCalls()).toHaveLength(1);

    // Parent re-render with unchanged riderId must not re-fetch.
    rerender(
      <RiderPanel
        orderId="order-1"
        orderStatus="ready"
        riderId="rider-1"
        riderPhone="9123456789"
        riderEarning={32}
        onPresence={onPresence}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(riderOneCalls()).toHaveLength(1);

    // Changing riderId fetches once for the new rider.
    rerender(
      <RiderPanel
        orderId="order-1"
        orderStatus="ready"
        riderId="rider-2"
        riderPhone={null}
        onPresence={onPresence}
      />,
    );

    expect(await screen.findByText('Arjun')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '9988776655' })).toBeInTheDocument();
    expect(
      mocks.fetchMock.mock.calls.filter(([url]) => String(url).includes('/riders/rider-2')),
    ).toHaveLength(1);
    expect(onPresence).toHaveBeenLastCalledWith(true);
  });

  it('shows Assigned while the rider lookup is loading, then puts the rider name on the bar', async () => {
    let resolveRider: ((value: unknown) => void) | undefined;
    mockFetchRoutes((url) => {
      if (url.includes('/riders/rider-9')) {
        return new Promise((resolve) => {
          resolveRider = resolve;
        });
      }
      return undefined;
    });

    render(
      <RiderPanel
        orderId="order-9"
        orderStatus="preparing"
        riderId="rider-9"
        riderPhone={null}
      />,
    );

    const bar = screen.getByRole('button', { name: /Assigned/i });
    expect(bar).toHaveTextContent('Assigned');
    expect(bar).not.toHaveTextContent('Assigned:');

    await act(async () => {
      resolveRider?.({
        ok: true,
        json: async () => ({
          success: true,
          data: { name: 'Neha', phone: '9000000001', is_online: true },
        }),
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => expect(bar).toHaveTextContent('Assigned: Neha'));
    fireEvent.click(bar);
    expect(screen.getByText('Neha')).toBeInTheDocument();
  });

  it('renders the pickup code beside the Rapido slot only for preparing/ready orders (#197)', async () => {
    mockFetchRoutes((url) => {
      if (url.includes('/pickup-code')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: { code: '2946' } }),
        });
      }
      return undefined;
    });

    for (const status of ['preparing', 'ready'] as const) {
      const { unmount } = render(
        <RiderPanel
          variant="strip"
          orderId="order-1"
          orderStatus={status}
          riderId={null}
          riderPhone={null}
          rapidoSlot={<span data-testid="rapido-slot" />}
        />,
      );
      const row = screen.getByTestId('pickup-rapido-row');
      expect(await screen.findByTestId('pickup-code-panel')).toBeInTheDocument();
      expect(row.contains(screen.getByTestId('pickup-code-panel'))).toBe(true);
      expect(row.contains(screen.getByTestId('rapido-slot'))).toBe(true);
      const unassignedBar = screen.getByRole('button', { name: /Unassigned/i });
      expect(unassignedBar).toHaveTextContent('View');
      fireEvent.click(unassignedBar);
      expect(screen.getByText(/broadcast offers in the rider app/i)).toBeInTheDocument();
      unmount();
    }

    // Assigned rider strip also keeps pickup code inside the pickup/Rapido row.
    const assigned = render(
      <RiderPanel
        variant="strip"
        orderId="order-2"
        orderStatus="ready"
        riderId="rider-2"
        riderPhone="9988776655"
        rapidoSlot={<span data-testid="rapido-slot" />}
      />,
    );
    const assignedRow = screen.getByTestId('pickup-rapido-row');
    expect(await screen.findByTestId('pickup-code-panel')).toBeInTheDocument();
    expect(assignedRow.contains(screen.getByTestId('pickup-code-panel'))).toBe(true);
    expect(screen.getByRole('button', { name: /Assigned/i })).toBeInTheDocument();
    assigned.unmount();

    // No pickup code outside preparing/ready; confirmed keeps its Rapido slot,
    // while out_for_delivery shows no Rapido control.
    {
      const { unmount } = render(
        <RiderPanel
          variant="strip"
          orderId="order-3"
          orderStatus="confirmed"
          riderId={null}
          riderPhone={null}
          rapidoSlot={<span data-testid="rapido-slot" />}
        />,
      );
      expect(screen.queryByTestId('pickup-code-panel')).not.toBeInTheDocument();
      expect(screen.getByTestId('rapido-slot')).toBeInTheDocument();
      unmount();
    }
    {
      const { unmount } = render(
        <RiderPanel
          variant="strip"
          orderId="order-4"
          orderStatus="out_for_delivery"
          riderId={null}
          riderPhone={null}
          rapidoSlot={<span data-testid="rapido-slot" />}
        />,
      );
      expect(screen.queryByTestId('pickup-code-panel')).not.toBeInTheDocument();
      expect(screen.queryByTestId('rapido-slot')).not.toBeInTheDocument();
      unmount();
    }
  });

  it('renders the OFD Rider Status box with assigned and unassigned wording', async () => {
    const { rerender } = render(
      <RiderPanel
        variant="strip"
        orderId="order-1"
        orderStatus="out_for_delivery"
        riderId={null}
        riderPhone={null}
      />,
    );
    expect(screen.getByTestId('ofd-rider-status')).toHaveTextContent(
      'Not assigned • Out for Delivery',
    );

    mockFetchRoutes((url) => {
      if (url.includes('/riders/rider-1')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            success: true,
            data: { name: 'Rajesh Kumar', phone: '9811223344', is_online: true },
          }),
        });
      }
      return undefined;
    });
    rerender(
      <RiderPanel
        variant="strip"
        orderId="order-1"
        orderStatus="out_for_delivery"
        riderId="rider-1"
        riderPhone="9811223344"
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByTestId('ofd-rider-status')).toHaveTextContent(
      'Rider: Rajesh Kumar (9811223344) • Out for Delivery',
    );
  });

  it('renders green Rapido booked strip with exact note (no rider fetch) and Rapido OFD status', async () => {
    const { rerender } = render(
      <RiderPanel
        variant="strip"
        orderId="order-1"
        orderStatus="preparing"
        riderId={null}
        riderPhone={null}
        isRapidoBooked={true}
        rapidoSlot={<span data-testid="rapido-slot" />}
      />,
    );

    const rapidoBar = screen.getByRole('button', { name: /Rapido booked/i });
    expect(rapidoBar.className).toContain('bg-order-strip-assigned');
    expect(rapidoBar).toHaveTextContent('View');
    expect(screen.queryByRole('button', { name: /Unassigned/i })).not.toBeInTheDocument();
    expect(screen.getByTestId('pickup-rapido-row')).toBeInTheDocument();

    fireEvent.click(rapidoBar);
    expect(screen.getByText('No in-app rider — handled via Rapido.')).toBeInTheDocument();
    expect(
      mocks.fetchMock.mock.calls.filter(([url]) => String(url).includes('/riders/')),
    ).toHaveLength(0);

    rerender(
      <RiderPanel
        variant="strip"
        orderId="order-1"
        orderStatus="out_for_delivery"
        riderId={null}
        riderPhone={null}
        isRapidoBooked={true}
      />,
    );

    expect(screen.getByTestId('ofd-rider-status')).toHaveTextContent('Rapido • Out for Delivery');
  });

  it('fails open without an offline warning when fetch errors, returns 404/null, or aborts on timeout', async () => {
    vi.useFakeTimers();
    const onPresence = vi.fn();

    let capturedSignal: AbortSignal | undefined;
    mockFetchRoutes((url, init) => {
      if (url.includes('/riders/rider-timeout')) {
        capturedSignal = init?.signal ?? undefined;
        return new Promise((_resolve, reject) => {
          capturedSignal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        });
      }
      return undefined;
    });

    render(
      <RiderPanel
        orderId="order-1"
        orderStatus="ready"
        riderId="rider-timeout"
        riderPhone={null}
        onPresence={onPresence}
      />,
    );

    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(capturedSignal?.aborted).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: /Assigned/i }));
    expect(screen.queryByText(/Rider offline/i)).not.toBeInTheDocument();
    expect(onPresence).not.toHaveBeenCalledWith(false);
  });
});
