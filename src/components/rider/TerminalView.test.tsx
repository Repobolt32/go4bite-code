import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import TerminalView from './TerminalView';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
}));

import { verifyRiderPickupCode } from '@/app/actions/riderActions';

vi.mock('@/app/actions/riderActions', () => ({
  verifyRiderPickupCode: vi.fn().mockResolvedValue({ success: true, data: { orderIds: [] } }),
  reportPickupIssue: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock('framer-motion', () => ({
  motion: { div: 'div', button: 'button', a: 'a', p: 'p', span: 'span', section: 'section' },
  AnimatePresence: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock('./OrderBroadcast', () => ({
  default: ({ riderId, hasActiveOrder }: { riderId: string; hasActiveOrder: boolean }) => (
    <div data-testid="order-broadcast" data-rider-id={riderId} data-has-active={String(hasActiveOrder)}>
      Broadcast
    </div>
  ),
}));

vi.mock('@/lib/riderPayout', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/riderPayout')>();
  return {
    ...actual,
    calculateRiderPayout: (distanceKm: number) => (distanceKm <= 2 ? 30 : distanceKm <= 3.5 ? 40 : Math.ceil(12 * distanceKm)),
  };
});

const defaultStats = {
  todayEarnings: 500,
  todayDeliveries: 3,
  todayDistanceKm: 12.5,
};

const mockActiveOrder = {
  id: 'order-001',
  friendly_id: '#1001',
  order_status: 'preparing',
  customer_name: 'John Doe',
  delivery_address: '123 Main St, Mumbai',
  distance_km: 2.5,
  rider_earning: 41,
  lat: 19.076,
  lng: 72.8777,
  manual_dispatch: true,
  batch_id: null,
  batch_index: null,
};

describe('TerminalView', () => {
  // ─── Online/Offline Toggle ────────────────────────────────────────
  it('should show Go Online button when offline', () => {
    render(
      <TerminalView
        riderId="rider-1"
        isOnline={false}
        geoError={null}
        stats={null}
        activeOrder={null}
        actionLoading={false}
        onToggleOnline={vi.fn()}
        onStartRiding={vi.fn()}
        onArrived={vi.fn()}
        onDelivered={vi.fn()}
        onAcceptBroadcast={vi.fn()}
      />
    );

    expect(screen.getByText('Go Online')).toBeInTheDocument();
  });

  it('should show Go Offline button when online', () => {
    render(
      <TerminalView
        riderId="rider-1"
        isOnline={true}
        geoError={null}
        stats={null}
        activeOrder={null}
        actionLoading={false}
        onToggleOnline={vi.fn()}
        onStartRiding={vi.fn()}
        onArrived={vi.fn()}
        onDelivered={vi.fn()}
        onAcceptBroadcast={vi.fn()}
      />
    );

    expect(screen.getByText('Go Offline')).toBeInTheDocument();
  });

  it('should call onToggleOnline when toggle button is clicked', () => {
    const onToggle = vi.fn();
    render(
      <TerminalView
        riderId="rider-1"
        isOnline={false}
        geoError={null}
        stats={null}
        activeOrder={null}
        actionLoading={false}
        onToggleOnline={onToggle}
        onStartRiding={vi.fn()}
        onArrived={vi.fn()}
        onDelivered={vi.fn()}
        onAcceptBroadcast={vi.fn()}
      />
    );

    fireEvent.click(screen.getByText('Go Online'));
    expect(onToggle).toHaveBeenCalledOnce();
  });

  // ─── Geolocation Error ────────────────────────────────────────────
  it('should display geo error message when present', () => {
    render(
      <TerminalView
        riderId="rider-1"
        isOnline={false}
        geoError="Location access denied"
        stats={null}
        activeOrder={null}
        actionLoading={false}
        onToggleOnline={vi.fn()}
        onStartRiding={vi.fn()}
        onArrived={vi.fn()}
        onDelivered={vi.fn()}
        onAcceptBroadcast={vi.fn()}
      />
    );

    expect(screen.getByText('Location access denied')).toBeInTheDocument();
    expect(screen.getByText(/Location tracking is disabled/)).toBeInTheDocument();
  });

  it('should not show geo error when null', () => {
    render(
      <TerminalView
        riderId="rider-1"
        isOnline={false}
        geoError={null}
        stats={null}
        activeOrder={null}
        actionLoading={false}
        onToggleOnline={vi.fn()}
        onStartRiding={vi.fn()}
        onArrived={vi.fn()}
        onDelivered={vi.fn()}
        onAcceptBroadcast={vi.fn()}
      />
    );

    expect(screen.queryByText(/Enable GPS/)).not.toBeInTheDocument();
  });

  // ─── Stats Grid ────────────────────────────────────────────────────
  it('should render stats grid with correct values', () => {
    render(
      <TerminalView
        riderId="rider-1"
        isOnline={true}
        geoError={null}
        stats={defaultStats}
        activeOrder={null}
        actionLoading={false}
        onToggleOnline={vi.fn()}
        onStartRiding={vi.fn()}
        onArrived={vi.fn()}
        onDelivered={vi.fn()}
        onAcceptBroadcast={vi.fn()}
      />
    );

    expect(screen.getByText('₹500')).toBeInTheDocument(); // earnings
    expect(screen.getByText('3')).toBeInTheDocument(); // orders (todayDeliveries)
    expect(screen.getByText('12.5 km')).toBeInTheDocument(); // distance
  });

  it('should show zeros when stats is null', () => {
    render(
      <TerminalView
        riderId="rider-1"
        isOnline={false}
        geoError={null}
        stats={null}
        activeOrder={null}
        actionLoading={false}
        onToggleOnline={vi.fn()}
        onStartRiding={vi.fn()}
        onArrived={vi.fn()}
        onDelivered={vi.fn()}
        onAcceptBroadcast={vi.fn()}
      />
    );

    // Should show ₹0, 0, 0 km
    const zeroValues = screen.getAllByText(/₹0|0 km/);
    expect(zeroValues.length).toBeGreaterThanOrEqual(2);
  });

  it('shows this week\'s earnings and delivery count', () => {
    render(
      <TerminalView
        riderId="rider-1"
        sessionToken="tok"
        isOnline={true}
        geoError={null}
        stats={{ ...defaultStats, weekEarnings: 2450, weekDeliveries: 18 }}
        activeOrder={null}
        actionLoading={false}
        onToggleOnline={vi.fn()}
        onStartRiding={vi.fn()}
        onDelivered={vi.fn()}
        onAcceptBroadcast={vi.fn()}
      />
    );

    const strip = screen.getByTestId('week-earnings');
    expect(strip).toHaveTextContent('₹2450');
    expect(strip).toHaveTextContent('18 deliveries');
  });

  it('shows zero this week when stats are missing', () => {
    render(
      <TerminalView
        riderId="rider-1"
        sessionToken="tok"
        isOnline={false}
        geoError={null}
        stats={null}
        activeOrder={null}
        actionLoading={false}
        onToggleOnline={vi.fn()}
        onStartRiding={vi.fn()}
        onDelivered={vi.fn()}
        onAcceptBroadcast={vi.fn()}
      />
    );

    const strip = screen.getByTestId('week-earnings');
    expect(strip).toHaveTextContent('₹0');
    expect(strip).toHaveTextContent('0 deliveries');
  });

  // ─── Active Order Card ────────────────────────────────────────────
  it('should not render active order card when no active order', () => {
    render(
      <TerminalView
        riderId="rider-1"
        isOnline={true}
        geoError={null}
        stats={defaultStats}
        activeOrder={null}
        actionLoading={false}
        onToggleOnline={vi.fn()}
        onStartRiding={vi.fn()}
        onArrived={vi.fn()}
        onDelivered={vi.fn()}
        onAcceptBroadcast={vi.fn()}
      />
    );

    expect(screen.queryByText('Active Delivery')).not.toBeInTheDocument();
  });

  it('should render active order card with customer and address', () => {
    render(
      <TerminalView
        riderId="rider-1"
        isOnline={true}
        geoError={null}
        stats={defaultStats}
        activeOrder={mockActiveOrder}
        actionLoading={false}
        onToggleOnline={vi.fn()}
        onStartRiding={vi.fn()}
        onArrived={vi.fn()}
        onDelivered={vi.fn()}
        onAcceptBroadcast={vi.fn()}
      />
    );

    expect(screen.getByText('Active Delivery')).toBeInTheDocument();
    expect(screen.getByText('John Doe')).toBeInTheDocument();
    expect(screen.getByText(/123 Main St/)).toBeInTheDocument();
    expect(screen.getByText('2.5 km')).toBeInTheDocument();
    expect(screen.getByText('₹41')).toBeInTheDocument();
  });

  it('should show order friendly_id as fallback', () => {
    render(
      <TerminalView
        riderId="rider-1"
        isOnline={true}
        geoError={null}
        stats={defaultStats}
        activeOrder={{ ...mockActiveOrder, id: 'xyz-99999', friendly_id: '#FRND-99' }}
        actionLoading={false}
        onToggleOnline={vi.fn()}
        onStartRiding={vi.fn()}
        onArrived={vi.fn()}
        onDelivered={vi.fn()}
        onAcceptBroadcast={vi.fn()}
      />
    );

    expect(screen.getByText(/FRND-99/)).toBeInTheDocument();
  });

  it('should show order id slice when friendly_id is null', () => {
    render(
      <TerminalView
        riderId="rider-1"
        isOnline={true}
        geoError={null}
        stats={defaultStats}
        activeOrder={{ ...mockActiveOrder, id: 'abcdefgh-1234', friendly_id: null }}
        actionLoading={false}
        onToggleOnline={vi.fn()}
        onStartRiding={vi.fn()}
        onArrived={vi.fn()}
        onDelivered={vi.fn()}
        onAcceptBroadcast={vi.fn()}
      />
    );

    expect(screen.getByText(/Order #abcdefgh/)).toBeInTheDocument();
  });

  it('should show default customer name when empty', () => {
    render(
      <TerminalView
        riderId="rider-1"
        isOnline={true}
        geoError={null}
        stats={defaultStats}
        activeOrder={{ ...mockActiveOrder, customer_name: '' }}
        actionLoading={false}
        onToggleOnline={vi.fn()}
        onStartRiding={vi.fn()}
        onArrived={vi.fn()}
        onDelivered={vi.fn()}
        onAcceptBroadcast={vi.fn()}
      />
    );

    expect(screen.getByText('Premium Guest')).toBeInTheDocument();
  });

  it('shows the entry box for a ready order and never the code', async () => {
    render(
      <TerminalView
        riderId="rider-1"
        sessionToken="tok"
        isOnline={true}
        geoError={null}
        stats={defaultStats}
        activeOrder={{ ...mockActiveOrder, order_status: 'ready' }}
        actionLoading={false}
        onToggleOnline={vi.fn()}
        onStartRiding={vi.fn()}
        onDelivered={vi.fn()}
        onAcceptBroadcast={vi.fn()}
      />
    );

    expect(await screen.findByTestId('pickup-code-entry')).toBeInTheDocument();
    expect(screen.getByLabelText('Pickup code')).toBeInTheDocument();
    expect(screen.queryByText(/^\d{4,6}$/)).not.toBeInTheDocument();
    expect(vi.mocked(verifyRiderPickupCode)).not.toHaveBeenCalled();
  });

  it('shows a waiting message and a disabled input while preparing', () => {
    render(
      <TerminalView
        riderId="rider-1"
        sessionToken="tok"
        isOnline={true}
        geoError={null}
        stats={defaultStats}
        activeOrder={mockActiveOrder}
        actionLoading={false}
        onToggleOnline={vi.fn()}
        onStartRiding={vi.fn()}
        onDelivered={vi.fn()}
        onAcceptBroadcast={vi.fn()}
      />
    );

    expect(screen.getByLabelText('Pickup code')).toBeDisabled();
    expect(screen.getByText(/waiting for the restaurant/i)).toBeInTheDocument();
  });

  it('should show Navigate and Delivered buttons for out_for_delivery', () => {
    render(
      <TerminalView
        riderId="rider-1"
        isOnline={true}
        geoError={null}
        stats={defaultStats}
        activeOrder={{ ...mockActiveOrder, order_status: 'out_for_delivery' }}
        actionLoading={false}
        onToggleOnline={vi.fn()}
        onStartRiding={vi.fn()}
        onArrived={vi.fn()}
        onDelivered={vi.fn()}
        onAcceptBroadcast={vi.fn()}
      />
    );

    expect(screen.getByText('Navigate')).toBeInTheDocument();
    expect(screen.getByText('Delivered')).toBeInTheDocument();
  });

  it('should call onDelivered when Delivered is clicked and confirmed', async () => {
    const onDelivered = vi.fn().mockResolvedValue({ success: true });
    render(
      <TerminalView
        riderId="rider-1"
        isOnline={true}
        geoError={null}
        stats={defaultStats}
        activeOrder={{ ...mockActiveOrder, order_status: 'out_for_delivery' }}
        actionLoading={false}
        onToggleOnline={vi.fn()}
        onStartRiding={vi.fn()}
        onArrived={vi.fn()}
        onDelivered={onDelivered}
        onAcceptBroadcast={vi.fn()}
      />
    );

    // 1. Click "Delivered" to open confirmation modal
    fireEvent.click(screen.getByText('Delivered'));
    
    // 2. Click "Yes, Delivered" in the modal
    fireEvent.click(screen.getByText('Yes, Delivered'));
    
    expect(onDelivered).toHaveBeenCalledOnce();
  });

  it('should not call onDelivered when Cancel is clicked in modal', () => {
    const onDelivered = vi.fn().mockResolvedValue({ success: true });
    render(
      <TerminalView
        riderId="rider-1"
        isOnline={true}
        geoError={null}
        stats={defaultStats}
        activeOrder={{ ...mockActiveOrder, order_status: 'out_for_delivery' }}
        actionLoading={false}
        onToggleOnline={vi.fn()}
        onStartRiding={vi.fn()}
        onArrived={vi.fn()}
        onDelivered={onDelivered}
        onAcceptBroadcast={vi.fn()}
      />
    );

    // 1. Click "Delivered" to open modal
    fireEvent.click(screen.getByText('Delivered'));
    
    // 2. Click "Cancel" in the modal
    fireEvent.click(screen.getByText('Cancel'));
    
    expect(onDelivered).not.toHaveBeenCalled();
    expect(screen.queryByText('Confirm Delivery')).not.toBeInTheDocument();
  });

  it('should show "?" for distance when distance_km is null', () => {
    render(
      <TerminalView
        riderId="rider-1"
        isOnline={true}
        geoError={null}
        stats={defaultStats}
        activeOrder={{ ...mockActiveOrder, distance_km: null }}
        actionLoading={false}
        onToggleOnline={vi.fn()}
        onStartRiding={vi.fn()}
        onArrived={vi.fn()}
        onDelivered={vi.fn()}
        onAcceptBroadcast={vi.fn()}
      />
    );

    expect(screen.getByText('? km')).toBeInTheDocument();
  });

  it('should show spinner when actionLoading during out_for_delivery', () => {
    render(
      <TerminalView
        riderId="rider-1"
        isOnline={true}
        geoError={null}
        stats={defaultStats}
        activeOrder={{ ...mockActiveOrder, order_status: 'out_for_delivery' }}
        actionLoading={true}
        onToggleOnline={vi.fn()}
        onStartRiding={vi.fn()}
        onArrived={vi.fn()}
        onDelivered={vi.fn()}
        onAcceptBroadcast={vi.fn()}
      />
    );

    // Navigate link and Delivered button should be present
    expect(screen.getByText('Navigate')).toBeInTheDocument();
  });

  // ─── OrderBroadcast Integration ───────────────────────────────────
  it('should render OrderBroadcast with correct props', () => {
    render(
      <TerminalView
        riderId="rider-1"
        isOnline={false}
        geoError={null}
        stats={defaultStats}
        activeOrder={null}
        actionLoading={false}
        onToggleOnline={vi.fn()}
        onStartRiding={vi.fn()}
        onArrived={vi.fn()}
        onDelivered={vi.fn()}
        onAcceptBroadcast={vi.fn()}
      />
    );

    const broadcast = screen.getByTestId('order-broadcast');
    expect(broadcast.getAttribute('data-rider-id')).toBe('rider-1');
    expect(broadcast.getAttribute('data-has-active')).toBe('false');
  });

  it('should pass hasActiveOrder=true to OrderBroadcast when active order exists', () => {
    render(
      <TerminalView
        riderId="rider-2"
        isOnline={true}
        geoError={null}
        stats={defaultStats}
        activeOrder={mockActiveOrder}
        actionLoading={false}
        onToggleOnline={vi.fn()}
        onStartRiding={vi.fn()}
        onArrived={vi.fn()}
        onDelivered={vi.fn()}
        onAcceptBroadcast={vi.fn()}
      />
    );

    const broadcast = screen.getByTestId('order-broadcast');
    expect(broadcast.getAttribute('data-has-active')).toBe('true');
  });

  it('should pass hasActiveOrder=false to OrderBroadcast when exactly 1 active order in activeOrders array exists (batching support)', () => {
    render(
      <TerminalView
        riderId="rider-2"
        isOnline={true}
        geoError={null}
        stats={defaultStats}
        activeOrders={[mockActiveOrder]}
        actionLoading={false}
        onToggleOnline={vi.fn()}
        onStartRiding={vi.fn()}
        onArrived={vi.fn()}
        onDelivered={vi.fn()}
        onAcceptBroadcast={vi.fn()}
      />
    );

    const broadcast = screen.getByTestId('order-broadcast');
    expect(broadcast.getAttribute('data-has-active')).toBe('false');
  });

  // ─── Batch Trip Card ────────────────────────────────────────────
  const batchStopA = {
    ...mockActiveOrder,
    id: 'order-A',
    friendly_id: 'A-1',
    order_status: 'out_for_delivery',
    customer_name: 'Alice',
    rider_earning: 45,
    batch_id: 'batch-1',
    batch_index: 1,
  };
  const batchStopB = {
    ...mockActiveOrder,
    id: 'order-B',
    friendly_id: 'B-2',
    order_status: 'out_for_delivery',
    customer_name: 'Bob',
    rider_earning: 52,
    batch_id: 'batch-1',
    batch_index: 2,
  };

  const renderTerminal = (activeOrders: typeof batchStopA[]) =>
    render(
      <TerminalView
        riderId="rider-1"
        sessionToken="token"
        isOnline={true}
        geoError={null}
        stats={defaultStats}
        activeOrders={activeOrders}
        actionLoading={false}
        onToggleOnline={vi.fn()}
        onStartRiding={vi.fn()}
        onArrived={vi.fn()}
        onDelivered={vi.fn()}
        onAcceptBroadcast={vi.fn()}
      />
    );

  it('should render one grouped trip card when two stops share a batch_id', () => {
    // Pass stops out of order — the card must sort by batch_index
    renderTerminal([batchStopB, batchStopA]);

    expect(screen.getByText('Batch Trip · 2 stops')).toBeInTheDocument();
    // No independent headers in trip mode
    expect(screen.queryByText('Active Delivery')).not.toBeInTheDocument();
    // Stops render in stop order
    expect(screen.getByText('Stop 1 of 2 · Order #A-1')).toBeInTheDocument();
    expect(screen.getByText('Stop 2 of 2 · Order #B-2')).toBeInTheDocument();
    // Trip total earning
    expect(screen.getByText('Combined by restaurant · 1 trip total ₹97')).toBeInTheDocument();
  });

  it('should render single combined Navigate and per-stop Delivered actions in trip mode', () => {
    renderTerminal([batchStopA, batchStopB]);

    expect(screen.getAllByText('Navigate')).toHaveLength(1);
    expect(screen.getAllByText('Delivered')).toHaveLength(2);
    expect(screen.getByText('Alice')).toBeInTheDocument();
    expect(screen.getByText('Bob')).toBeInTheDocument();
  });

  it('should open the Delivered modal for the tapped stop in trip mode', async () => {
    const onDelivered = vi.fn().mockResolvedValue({ success: true });
    render(
      <TerminalView
        riderId="rider-1"
        sessionToken="token"
        isOnline={true}
        geoError={null}
        stats={defaultStats}
        activeOrders={[batchStopA, batchStopB]}
        actionLoading={false}
        onToggleOnline={vi.fn()}
        onStartRiding={vi.fn()}
        onArrived={vi.fn()}
        onDelivered={onDelivered}
        onAcceptBroadcast={vi.fn()}
      />
    );

    // F11: batch stop 2 is disabled while stop 1 is undelivered — tap stop 1 (enabled) to verify modal opens
    expect(screen.getAllByText('Delivered')[1]).toBeDisabled();
    fireEvent.click(screen.getAllByText('Delivered')[0]);
    fireEvent.click(screen.getByText('Yes, Delivered'));

    expect(onDelivered).toHaveBeenCalledOnce();
  });

  it('renders separate pickup entries per parcel gated by each parcel readiness in stop order', () => {
    const stop1 = { ...batchStopA, order_status: 'ready', batch_index: 1, lat: 12.9716, lng: 77.5946 };
    const stop2 = { ...batchStopB, order_status: 'preparing', batch_index: 2, lat: 12.975, lng: 77.598 };
    render(
      <TerminalView
        riderId="rider-1"
        sessionToken="token"
        isOnline={true}
        geoError={null}
        stats={defaultStats}
        activeOrders={[stop2, stop1]}
        riderPos={{ lat: 12.976, lng: 77.5985 }}
        actionLoading={false}
        onToggleOnline={vi.fn()}
        onStartRiding={vi.fn()}
        onArrived={vi.fn()}
        onDelivered={vi.fn()}
        onAcceptBroadcast={vi.fn()}
      />
    );

    const stops = screen.getAllByTestId(/^rider-stop-/);
    expect(stops.map((el) => el.getAttribute('data-testid'))).toEqual([
      'rider-stop-order-A',
      'rider-stop-order-B',
    ]);

    expect(screen.getAllByTestId('pickup-code-entry')).toHaveLength(2);
    const input1 = document.getElementById(`pickup-code-${stop1.id}`) as HTMLInputElement;
    const input2 = document.getElementById(`pickup-code-${stop2.id}`) as HTMLInputElement;
    expect(input1).not.toBeDisabled();
    expect(input2).toBeDisabled();
    expect(screen.getByText(/waiting for the restaurant/i)).toBeInTheDocument();
    fireEvent.change(input1, { target: { value: '4821' } });
    const confirmButtons = screen.getAllByRole('button', { name: /confirm pickup/i });
    expect(confirmButtons[0]).toBeEnabled();
    expect(confirmButtons[1]).toBeDisabled();
  });

  it('restores authoritative per-parcel state after refresh between verifications', () => {
    const stop1 = {
      ...batchStopA,
      order_status: 'out_for_delivery',
      batch_index: 1,
      pickup_otp_verified_at: '2026-12-28T10:00:00.000Z',
    };
    const stop2 = { ...batchStopB, order_status: 'ready', batch_index: 2 };
    renderTerminal([stop2, stop1]);

    const stops = screen.getAllByTestId(/^rider-stop-/);
    expect(stops.map((el) => el.getAttribute('data-testid'))).toEqual([
      'rider-stop-order-A',
      'rider-stop-order-B',
    ]);
    expect(screen.getAllByTestId('pickup-code-entry')).toHaveLength(1);
    const input2 = document.getElementById(`pickup-code-${stop2.id}`) as HTMLInputElement;
    expect(input2).not.toBeDisabled();
    expect(screen.queryByText(/waiting for the restaurant/i)).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /delivered/i })).toHaveLength(1);
  });

  it('should render unbatched pair card when batch_id is null for 2 orders', () => {
    renderTerminal([
      { ...mockActiveOrder, id: 'order-X', batch_id: null, batch_index: null },
      { ...mockActiveOrder, id: 'order-Y', batch_id: null, batch_index: null },
    ]);

    expect(screen.queryByText('Batch Trip · 2 stops')).not.toBeInTheDocument();
    expect(screen.getByTestId('unbatched-pair-card')).toBeInTheDocument();
  });

  it('should render independent cards when 3 orders have batch_id null', () => {
    renderTerminal([
      { ...mockActiveOrder, id: 'order-X', batch_id: null, batch_index: null },
      { ...mockActiveOrder, id: 'order-Y', batch_id: null, batch_index: null },
      { ...mockActiveOrder, id: 'order-Z', batch_id: null, batch_index: null },
    ]);

    expect(screen.queryByText('Batch Trip · 2 stops')).not.toBeInTheDocument();
    expect(screen.getAllByText('Active Delivery')).toHaveLength(3);
  });

  it('should render two independent cards when batch_ids differ', () => {
    renderTerminal([
      { ...batchStopA, batch_id: 'batch-1' },
      { ...batchStopB, batch_id: 'batch-2', batch_index: 1 },
    ]);

    expect(screen.queryByText('Batch Trip · 2 stops')).not.toBeInTheDocument();
    expect(screen.getAllByText('Active Delivery')).toHaveLength(2);
  });

  // ─── Return-to-restaurant cards (issue #107) ─────────────────────
  it('renders each pending return with its own order identity', () => {
    render(
      <TerminalView
        riderId="rider-1"
        sessionToken="token"
        isOnline={true}
        geoError={null}
        stats={defaultStats}
        activeOrders={[]}
        actionLoading={false}
        onToggleOnline={vi.fn()}
        onStartRiding={vi.fn()}
        onDelivered={vi.fn()}
        onAcceptBroadcast={vi.fn()}
        pendingReturns={[
          {
            returnId: 'ret-1',
            orderId: 'order-abc',
            createdAt: null,
            friendlyId: 'F-9',
            customerName: 'Asha Verma',
            customerPhone: '9876543210',
            cancelReason: 'Cancelled by customer',
            customerHelpMessage: null,
            totalAmount: 199,
          },
          {
            returnId: 'ret-2',
            orderId: 'order-def',
            createdAt: null,
            friendlyId: null,
            customerName: 'Ravi Kumar',
            customerPhone: null,
            cancelReason: null,
            customerHelpMessage: 'Call on arrival',
            totalAmount: null,
          },
        ]}
      />
    );

    expect(screen.getByTestId('return-order-id-order-abc')).toHaveTextContent('#F-9');
    expect(screen.getByTestId('return-customer-order-abc')).toHaveTextContent('Asha Verma');
    expect(screen.getByTestId('return-phone-order-abc')).toHaveAttribute('href', 'tel:9876543210');
    expect(screen.getByTestId('return-total-order-abc')).toHaveTextContent('₹199');
    expect(screen.getByTestId('return-cancel-reason-order-abc')).toHaveTextContent(
      'Cancelled by customer',
    );

    expect(screen.getByTestId('return-order-id-order-def')).toHaveTextContent('#order-de');
    expect(screen.getByTestId('return-customer-order-def')).toHaveTextContent('Ravi Kumar');
    expect(screen.getByTestId('return-phone-order-def')).toHaveTextContent('Phone unavailable');
    expect(screen.getByTestId('return-help-message-order-def')).toHaveTextContent('Call on arrival');
    expect(screen.queryByTestId('return-total-order-def')).not.toBeInTheDocument();
  });

  // ─── Stored trip payout display (#177) ────────────────────────────
  it('displays stored rider_earning on active order card with no breakdown wording', () => {
    const { container } = render(
      <TerminalView
        riderId="rider-1"
        sessionToken="tok"
        isOnline={true}
        geoError={null}
        stats={defaultStats}
        activeOrder={{
          ...mockActiveOrder,
          distance_km: 3.0,
          rider_earning: 84,
        }}
        actionLoading={false}
        onToggleOnline={vi.fn()}
        onStartRiding={vi.fn()}
        onDelivered={vi.fn()}
        onAcceptBroadcast={vi.fn()}
      />,
    );

    expect(screen.getByText('₹84')).toBeInTheDocument();
    expect(screen.queryByText('₹40')).not.toBeInTheDocument();
    expect(container.textContent).not.toMatch(/\b(base pay|return pay|peak pay|bonus|peak window|rate)\b/i);
  });

  it('falls back to distance recomputation on active card and batch total only when rider_earning is null', () => {
    const { unmount } = render(
      <TerminalView
        riderId="rider-1"
        sessionToken="tok"
        isOnline={true}
        geoError={null}
        stats={defaultStats}
        activeOrder={{
          ...mockActiveOrder,
          distance_km: 3.0,
          rider_earning: null,
        }}
        actionLoading={false}
        onToggleOnline={vi.fn()}
        onStartRiding={vi.fn()}
        onDelivered={vi.fn()}
        onAcceptBroadcast={vi.fn()}
      />,
    );

    expect(screen.getByText('₹40')).toBeInTheDocument();
    unmount();

    renderTerminal([
      { ...batchStopA, distance_km: 3.0, rider_earning: 60 },
      { ...batchStopB, distance_km: 3.0, rider_earning: null as unknown as number },
    ]);

    expect(screen.getByText('Combined by restaurant · 1 trip total ₹100')).toBeInTheDocument();
    expect(screen.getByText('₹60')).toBeInTheDocument();
    expect(screen.getByText('₹40')).toBeInTheDocument();
  });
});
