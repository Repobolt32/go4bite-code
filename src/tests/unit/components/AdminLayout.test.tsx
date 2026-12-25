import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, fireEvent, waitFor } from '@testing-library/react';
import AdminLayout from '@/app/admin/layout';
import { acceptOrder, getAdminLayoutSnapshot } from '@/app/actions/ownerActions';
import { updateAppSettings } from '@/app/actions/settingsActions';
import { emitDeliveryStatus } from '@/lib/deliveryStatus';

// Mock useRouter, usePathname
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => '/admin/orders',
}));

// Mock action functions
vi.mock('@/app/actions/authActions', () => ({
  logout: vi.fn(),
}));
vi.mock('@/app/actions/settingsActions', () => ({
  updateAppSettings: vi.fn().mockResolvedValue({ success: true }),
}));
vi.mock('@/app/actions/ownerActions', () => ({
  acceptOrder: vi.fn().mockResolvedValue({ success: true }),
  getAdminLayoutSnapshot: vi.fn().mockResolvedValue({
    success: true,
    data: {
      deliveryEnabled: true,
      confirmedOrders: [],
      freeWindowSeconds: 30,
      cancelledOrders: [],
      autoCompleted: [],
    },
  }),
}));

vi.mock('@/lib/printing/client', () => ({
  printReceipt: mocks.printReceipt,
  canPrint: () => false,
  PRINT_SKIPPED: 'PRINT_SKIPPED_NO_ELECTRON',
}));

// Mock Lucide icons
vi.mock('lucide-react', () => ({
  ShoppingBag: () => null,
  LogOut: () => null,
  Bell: () => null,
  ChefHat: () => null,
  ChevronRight: () => null,
  Menu: () => null,
  X: () => null,
  BarChart3: () => null,
  Phone: () => null,
  MessageSquare: () => null,
  AlertTriangle: () => null,
  Clock: () => null,
  ExternalLink: () => null,
  History: () => null,
  Tag: () => null,
  Bike: () => null,
  CreditCard: () => null,
  Settings: () => null,
  Star: () => null,
}));

// Mock components
vi.mock('@/components/admin/AdminSearchBar', () => ({
  default: () => <div data-testid="search-bar" />,
}));

const mocks = vi.hoisted(() => ({
  mockChannel: vi.fn(),
  mockOn: vi.fn(),
  mockSubscribe: vi.fn(),
  mockRemoveChannel: vi.fn(),
  mockSelect: vi.fn(),
  mockEq: vi.fn(),
  mockSingle: vi.fn(),
  mockGte: vi.fn(),
  mockOrder: vi.fn(),
  mockFrom: vi.fn(),
  printReceipt: vi.fn().mockResolvedValue({ ok: true }),
}));

vi.mock('@/lib/supabase', () => {
  const chain = {
    select: mocks.mockSelect,
    eq: mocks.mockEq,
    single: mocks.mockSingle,
    gte: mocks.mockGte,
    order: mocks.mockOrder,
  };
  mocks.mockFrom.mockReturnValue(chain);
  mocks.mockSelect.mockReturnValue(chain);
  mocks.mockEq.mockReturnValue(chain);
  mocks.mockSingle.mockReturnValue(chain);
  mocks.mockGte.mockReturnValue(chain);
  mocks.mockOrder.mockReturnValue(chain);

  return {
    supabase: {
      from: mocks.mockFrom,
      channel: mocks.mockChannel,
      removeChannel: mocks.mockRemoveChannel,
    },
  };
});

// Electron API mock
const mockElectronAPI = {
  showBellWindow: vi.fn(),
  hideBellWindow: vi.fn(),
  updateTrayBadge: vi.fn(),
  playNotificationSound: vi.fn(),
  onAcceptOrderFromBell: vi.fn(() => vi.fn()),
  onDismissOrderFromBell: vi.fn(() => vi.fn()),
};

const mockOrderData = {
  id: '00000000-0000-0000-0000-000000000001',
  friendly_id: '#1001',
  customer_name: 'Test Customer',
  customer_phone: '9876543210',
  delivery_address: '123 Test St',
  order_status: 'confirmed',
  payment_status: 'paid',
  payment_method: 'online',
  total_amount: 500,
  items: [{ name: 'Test Item', quantity: 2, price: 250 }],
  created_at: '2026-05-19T10:00:00Z',
};

describe('AdminLayout Electron Bell Triggers', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    mocks.mockChannel.mockReturnValue({
      on: mocks.mockOn.mockImplementation((_event: string, _filter: unknown, _callback: (...args: unknown[]) => void) => {
        return mocks.mockChannel();
      }),
      subscribe: mocks.mockSubscribe,
    });

    // Default Supabase query mock: empty tables
    mocks.mockFrom.mockReturnValue({
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({ data: null, error: null }),
      gte: vi.fn().mockReturnThis(),
      order: vi.fn().mockResolvedValue({ data: [], error: null }),
    });
  });

  it('should render children and not trigger bell when no confirmed orders exist', async () => {
    // Set up Electron API on window
    const win = window as unknown as { electronAPI: typeof mockElectronAPI };
    win.electronAPI = mockElectronAPI;
    mockElectronAPI.showBellWindow.mockClear();
    mockElectronAPI.updateTrayBadge.mockClear();

    render(
      <AdminLayout>
        <div data-testid="admin-child">Dashboard Content</div>
      </AdminLayout>
    );

    expect(screen.getByTestId('admin-child')).toBeInTheDocument();
    expect(mockElectronAPI.showBellWindow).not.toHaveBeenCalled();

    delete (window as unknown as Record<string, unknown>).electronAPI;
  });

  it('should call showBellWindow and updateTrayBadge when confirmed orders are loaded', async () => {
    const win = window as unknown as { electronAPI: typeof mockElectronAPI };
    win.electronAPI = mockElectronAPI;
    mockElectronAPI.showBellWindow.mockClear();
    mockElectronAPI.updateTrayBadge.mockClear();

    // Mock initial snapshot fetch to return 1 order
    vi.mocked(getAdminLayoutSnapshot).mockResolvedValueOnce({
      success: true,
      data: {
        deliveryEnabled: true,
        confirmedOrders: [mockOrderData as unknown as never],
        freeWindowSeconds: 30,
        cancelledOrders: [],
        autoCompleted: [],
      },
    });

    await act(async () => {
      render(
        <AdminLayout>
          <div>Content</div>
        </AdminLayout>
      );
    });

    expect(mockElectronAPI.showBellWindow).toHaveBeenCalledWith({
      id: mockOrderData.id,
      customer_name: mockOrderData.customer_name,
      items_summary: '2x Test Item',
      total_amount: mockOrderData.total_amount,
    });
    expect(mockElectronAPI.updateTrayBadge).toHaveBeenCalledWith(1);

    delete (window as unknown as Record<string, unknown>).electronAPI;
  });

  it('accepts bell orders without auto-printing KOT (manual print only)', async () => {
    const win = window as unknown as { electronAPI: typeof mockElectronAPI };
    win.electronAPI = mockElectronAPI;

    render(
      <AdminLayout>
        <div>Content</div>
      </AdminLayout>
    );

    const bellAccept = mockElectronAPI.onAcceptOrderFromBell.mock
      .calls[0][0] as (orderData: { id: string }) => Promise<void>;
    await act(async () => {
      await bellAccept({ id: '00000000-0000-0000-0000-000000000001' });
    });

    expect(vi.mocked(acceptOrder)).toHaveBeenCalledWith('00000000-0000-0000-0000-000000000001');
    expect(mocks.printReceipt).not.toHaveBeenCalled();

    delete (window as unknown as Record<string, unknown>).electronAPI;
  });

  it('anchors the bell countdown on paid_at and reveals Accept with it', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-06T10:00:00.000Z'));
    try {
      const win = window as unknown as { electronAPI: typeof mockElectronAPI };
      win.electronAPI = mockElectronAPI;
      mockElectronAPI.showBellWindow.mockClear();

      vi.mocked(getAdminLayoutSnapshot).mockResolvedValueOnce({
        success: true,
        data: {
          deliveryEnabled: true,
          confirmedOrders: [
            {
              ...mockOrderData,
              // Created 10 minutes ago, paid 20 seconds ago: only the payment
              // anchor can keep this order inside the window.
              created_at: '2026-12-06T09:50:00.000Z',
              paid_at: '2026-12-06T09:59:40.000Z',
            } as unknown as never,
          ],
          freeWindowSeconds: 30,
          cancelledOrders: [],
          autoCompleted: [],
        },
      });

      await act(async () => {
        render(
          <AdminLayout>
            <div>Content</div>
          </AdminLayout>
        );
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(mockElectronAPI.showBellWindow).not.toHaveBeenCalled();
      expect(screen.queryByTestId('new-order-popup')).toBeNull();

      await act(async () => {
        vi.advanceTimersByTime(10_000);
      });

      // Bell/ring and the Accept button become available together.
      expect(mockElectronAPI.showBellWindow).toHaveBeenCalled();
      expect(screen.getByTestId('new-order-popup')).toBeInTheDocument();
      expect(screen.getByText('Accept Order')).toBeInTheDocument();
      // The stale "Auto-reject in 5 min" copy is gone (real default: 30 min).
      expect(screen.getByText('Auto-reject if not accepted')).toBeInTheDocument();
      expect(screen.queryByText(/Auto-reject in 5 min/i)).toBeNull();
    } finally {
      vi.useRealTimers();
      delete (window as unknown as Record<string, unknown>).electronAPI;
    }
  });

  it('drives the client countdown with the server-provided free-cancel window', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-06T10:00:00.000Z'));
    try {
      const win = window as unknown as { electronAPI: typeof mockElectronAPI };
      win.electronAPI = mockElectronAPI;
      mockElectronAPI.showBellWindow.mockClear();

      vi.mocked(getAdminLayoutSnapshot).mockResolvedValueOnce({
        success: true,
        data: {
          deliveryEnabled: true,
          confirmedOrders: [
            {
              ...mockOrderData,
              created_at: '2026-12-06T09:40:00.000Z',
              paid_at: '2026-12-06T09:59:15.000Z', // 45 s ago
            } as unknown as never,
          ],
          freeWindowSeconds: 60,
          cancelledOrders: [],
          autoCompleted: [],
        },
      });

      await act(async () => {
        render(
          <AdminLayout>
            <div>Content</div>
          </AdminLayout>
        );
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(screen.queryByTestId('new-order-popup')).toBeNull();

      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });

      expect(screen.getByTestId('new-order-popup')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
      delete (window as unknown as Record<string, unknown>).electronAPI;
    }
  });
});

class MockAudio {
  loop = false;
  currentTime = 0;
  play = vi.fn().mockResolvedValue(undefined);
  pause = vi.fn();
  constructor() {
    audioInstances.push(this);
  }
}

let audioInstances: MockAudio[] = [];

function mockConfirmedOrderOnce(deliveryEnabled = true) {
  vi.mocked(getAdminLayoutSnapshot).mockResolvedValueOnce({
    success: true,
    data: {
      deliveryEnabled,
      confirmedOrders: [mockOrderData as unknown as never],
      freeWindowSeconds: 30,
      cancelledOrders: [],
      autoCompleted: [],
    },
  });
}

async function renderLayoutAndSettle() {
  await act(async () => {
    render(
      <AdminLayout>
        <div data-testid="admin-child">Dashboard Content</div>
      </AdminLayout>,
    );
  });
  await waitFor(() => expect(screen.getByTestId('delivery-toggle')).not.toBeDisabled());
  await waitFor(() => expect(screen.getByTestId('new-order-popup')).toBeInTheDocument());
}

describe('AdminLayout owner bell online state', () => {
  beforeEach(() => {
    audioInstances = [];
    vi.stubGlobal('Audio', MockAudio);
    delete (window as unknown as Record<string, unknown>).electronAPI;
    vi.mocked(getAdminLayoutSnapshot).mockResolvedValue({
      success: true,
      data: {
        deliveryEnabled: true,
        confirmedOrders: [],
        freeWindowSeconds: 30,
        cancelledOrders: [],
        autoCompleted: [],
      },
    });
    vi.mocked(updateAppSettings).mockResolvedValue({ success: true });
    vi.mocked(acceptOrder).mockResolvedValue({
      success: true,
    } as unknown as Awaited<ReturnType<typeof acceptOrder>>);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    delete (window as unknown as Record<string, unknown>).electronAPI;
  });

  it('labels the top-bar online toggle as Store', async () => {
    mockConfirmedOrderOnce();
    await renderLayoutAndSettle();

    expect(screen.getByText('Store')).toBeInTheDocument();
    expect(screen.queryByText('Delivery')).not.toBeInTheDocument();
  });

  it('silences the bell when the header toggle goes offline and rings again online', async () => {
    mockConfirmedOrderOnce();
    await renderLayoutAndSettle();

    expect(audioInstances).toHaveLength(1);
    expect(audioInstances[0].play).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(screen.getByTestId('delivery-toggle'));
      await Promise.resolve();
    });

    expect(updateAppSettings).toHaveBeenCalledWith({ delivery_enabled: false });
    expect(audioInstances[0].pause).toHaveBeenCalledTimes(1);
    // The order stays visible as a non-audio badge.
    expect(screen.getByTestId('new-order-popup')).toBeInTheDocument();
    expect(audioInstances).toHaveLength(1);

    await act(async () => {
      fireEvent.click(screen.getByTestId('delivery-toggle'));
      await Promise.resolve();
    });

    await waitFor(() => expect(updateAppSettings).toHaveBeenLastCalledWith({ delivery_enabled: true }));
    await waitFor(() => expect(audioInstances).toHaveLength(2));
    expect(audioInstances[1].play).toHaveBeenCalledTimes(1);
  });

  it('silences the bell immediately when the orders dashboard broadcasts offline', async () => {
    mockConfirmedOrderOnce();
    await renderLayoutAndSettle();
    expect(audioInstances[0].play).toHaveBeenCalledTimes(1);

    await act(async () => {
      emitDeliveryStatus(false);
    });

    expect(audioInstances[0].pause).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('new-order-popup')).toBeInTheDocument();

    await act(async () => {
      emitDeliveryStatus(true);
    });

    expect(audioInstances).toHaveLength(2);
    expect(audioInstances[1].play).toHaveBeenCalledTimes(1);
  });

  it('stops the ring when the last confirmed order is accepted from the bell', async () => {
    mockConfirmedOrderOnce();
    await renderLayoutAndSettle();
    expect(audioInstances[0].play).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(screen.getByText('Accept Order'));
      await Promise.resolve();
    });

    await waitFor(() => expect(screen.queryByTestId('new-order-popup')).toBeNull());
    expect(acceptOrder).toHaveBeenCalledWith(mockOrderData.id);
    expect(audioInstances[0].pause).toHaveBeenCalled();
  });

  it('does not poll while the tab is hidden and refreshes on visibility restore', async () => {
    vi.useFakeTimers();
    const hiddenSpy = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    try {
      await act(async () => {
        render(
          <AdminLayout>
            <div data-testid="admin-child">Dashboard Content</div>
          </AdminLayout>,
        );
      });
      await act(async () => {
        await Promise.resolve();
      });

      // The mount-time load calls the consolidated snapshot once; timer ticks stay quiet.
      expect(getAdminLayoutSnapshot).toHaveBeenCalledTimes(1);
      vi.mocked(getAdminLayoutSnapshot).mockClear();

      await act(async () => {
        vi.advanceTimersByTime(30_000);
      });

      expect(getAdminLayoutSnapshot).not.toHaveBeenCalled();

      hiddenSpy.mockReturnValue(false);
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });

      expect(getAdminLayoutSnapshot).toHaveBeenCalledTimes(1);
      expect(getAdminLayoutSnapshot).toHaveBeenCalledWith({ includeSettings: false });
    } finally {
      hiddenSpy.mockRestore();
    }
  });

  it('makes one snapshot call on mount and one per 15s poll tick when visible and online', async () => {
    vi.useFakeTimers();
    const hiddenSpy = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    try {
      await act(async () => {
        render(
          <AdminLayout>
            <div data-testid="admin-child">Dashboard Content</div>
          </AdminLayout>,
        );
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(getAdminLayoutSnapshot).toHaveBeenCalledTimes(1);
      expect(getAdminLayoutSnapshot).toHaveBeenNthCalledWith(1);
      vi.mocked(getAdminLayoutSnapshot).mockClear();

      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });
      expect(getAdminLayoutSnapshot).toHaveBeenCalledTimes(1);
      expect(getAdminLayoutSnapshot).toHaveBeenLastCalledWith({ includeSettings: false });

      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });
      expect(getAdminLayoutSnapshot).toHaveBeenCalledTimes(2);
    } finally {
      hiddenSpy.mockRestore();
    }
  });

  it('does not ring or poll while the owner is offline', async () => {
    vi.useFakeTimers();
    mockConfirmedOrderOnce(false);

    try {
      await act(async () => {
        render(
          <AdminLayout>
            <div data-testid="admin-child">Dashboard Content</div>
          </AdminLayout>,
        );
      });
      await act(async () => {
        await Promise.resolve();
      });

      // Pending orders remain visible as a badge, but never ring.
      expect(screen.getByTestId('new-order-popup')).toBeInTheDocument();
      expect(audioInstances).toHaveLength(0);

      vi.mocked(getAdminLayoutSnapshot).mockClear();
      await act(async () => {
        vi.advanceTimersByTime(30_000);
      });
      expect(getAdminLayoutSnapshot).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('hides the Electron bell while offline but keeps the tray badge', async () => {
    const win = window as unknown as { electronAPI: typeof mockElectronAPI };
    win.electronAPI = mockElectronAPI;
    mockConfirmedOrderOnce(false);

    await act(async () => {
      render(
        <AdminLayout>
          <div data-testid="admin-child">Dashboard Content</div>
        </AdminLayout>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    await waitFor(() => expect(mockElectronAPI.updateTrayBadge).toHaveBeenLastCalledWith(1));
    expect(mockElectronAPI.showBellWindow).not.toHaveBeenCalled();
    expect(mockElectronAPI.hideBellWindow).toHaveBeenCalled();
  });
});

describe('AdminLayout sidebar navigation and bell deep links', () => {
  beforeEach(() => {
    delete (window as unknown as Record<string, unknown>).electronAPI;
    vi.mocked(getAdminLayoutSnapshot).mockResolvedValue({
      success: true,
      data: {
        deliveryEnabled: true,
        confirmedOrders: [],
        freeWindowSeconds: 30,
        cancelledOrders: [
          {
            id: 'cancel-uuid-1',
            friendly_id: 'G4B-77',
            customer_name: 'Deep Link User',
            customer_phone: '9876500000',
            order_status: 'cancelled',
            cancelled_by: 'customer',
            cancel_reason: 'Changed mind',
            customer_help_message: null,
            created_at: '2026-12-21T10:00:00.000Z',
          } as unknown as never,
        ],
        autoCompleted: [],
      },
    });
  });

  it('renders a single Orders sidebar link with active pill styling and retires Cancelled Orders', async () => {
    await act(async () => {
      render(
        <AdminLayout>
          <div>Content</div>
        </AdminLayout>,
      );
    });

    const ordersLink = screen.getByRole('link', { name: 'Orders' });
    expect(ordersLink).toHaveAttribute('href', '/admin/orders');
    expect(ordersLink.className).toContain('rounded-full');
    expect(ordersLink.className).toContain('bg-[#E61D49]');
    expect(ordersLink.className).toContain('text-white');

    expect(screen.queryByRole('link', { name: 'Cancelled Orders' })).not.toBeInTheDocument();
  });

  it('points bell cancelled order links and View All Cancelled Orders to /admin/orders?view=cancelled', async () => {
    await act(async () => {
      render(
        <AdminLayout>
          <div>Content</div>
        </AdminLayout>,
      );
    });

    fireEvent.click(screen.getByTestId('admin-bell'));

    expect(screen.getByTestId('view-all-cancelled-btn')).toHaveAttribute(
      'href',
      '/admin/orders?view=cancelled',
    );
    const orderDeepLink = screen.getByRole('link', { name: /G4B-77/i });
    expect(orderDeepLink).toHaveAttribute(
      'href',
      '/admin/orders?view=cancelled&order=G4B-77',
    );
  });
});
