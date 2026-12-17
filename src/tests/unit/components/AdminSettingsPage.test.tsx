import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  }),
  getRestoCoordinatesFromDb: vi.fn(),
  locationProps: [] as Array<{
    initial: { lat: number; lng: number } | null;
    apiKey?: string;
  }>,
}));

vi.mock('next/navigation', () => ({
  redirect: mocks.redirect,
}));

vi.mock('@/lib/adminGuard', () => ({
  requireAdminSession: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/restoLocation', () => ({
  getRestoCoordinatesFromDb: mocks.getRestoCoordinatesFromDb,
}));

vi.mock('@/components/admin/DeliverySettingsForm', () => ({
  default: () => <div data-testid="merged-delivery-settings">Merged Delivery Form</div>,
}));
vi.mock('@/components/admin/RestaurantInfoForm', () => ({
  default: () => <div data-testid="restaurant-info-form" />,
}));
vi.mock('@/components/admin/LocationSettingsForm', () => ({
  default: (props: { initial: { lat: number; lng: number } | null; apiKey?: string }) => {
    mocks.locationProps.push(props);
    return <div data-testid="location-settings-form" />;
  },
}));
vi.mock('@/components/admin/OrderSettingsForm', () => ({
  default: () => <div data-testid="order-settings-form" />,
}));
vi.mock('@/components/admin/PrinterSettingsTab', () => ({
  default: () => <div data-testid="printer-settings-tab" />,
}));
vi.mock('@/components/admin/PaymentsSettingsForm', () => ({
  default: () => <div data-testid="payments-settings-form" />,
}));
vi.mock('@/components/admin/ChangePasswordForm', () => ({
  default: () => <div data-testid="change-password-form" />,
}));
vi.mock('@/components/admin/TotpSettings', () => ({
  default: () => <div data-testid="totp-settings" />,
}));

import AdminSettingsPage from '@/app/admin/settings/page';

const ALL_FORM_TEST_IDS = [
  'restaurant-info-form',
  'location-settings-form',
  'order-settings-form',
  'merged-delivery-settings',
  'printer-settings-tab',
  'payments-settings-form',
  'change-password-form',
  'totp-settings',
];

const TAB_CASES = [
  {
    tab: 'info',
    linkName: /^information$/i,
    href: '/admin/settings?tab=info',
    forms: ['restaurant-info-form', 'location-settings-form'],
  },
  {
    tab: 'orders',
    linkName: /^order handling$/i,
    href: '/admin/settings?tab=orders',
    forms: ['order-settings-form'],
  },
  {
    tab: 'delivery',
    linkName: /^delivery & payouts$/i,
    href: '/admin/settings?tab=delivery',
    forms: ['merged-delivery-settings'],
  },
  {
    tab: 'payments',
    linkName: /^payment setup$/i,
    href: '/admin/settings?tab=payments',
    forms: ['payments-settings-form'],
  },
  {
    tab: 'printer',
    linkName: /^printer setup$/i,
    href: '/admin/settings?tab=printer',
    forms: ['printer-settings-tab'],
  },
  {
    tab: 'password',
    linkName: /^change password$/i,
    href: '/admin/settings?tab=password',
    forms: ['change-password-form'],
  },
  {
    tab: 'security',
    linkName: /^security$/i,
    href: '/admin/settings?tab=security',
    forms: ['totp-settings'],
  },
] as const;

describe('AdminSettingsPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getRestoCoordinatesFromDb.mockResolvedValue({ lat: 24.8, lng: 85.0 });
    mocks.locationProps.length = 0;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('redirects ?tab=payout to ?tab=delivery so old links never 404', async () => {
    await expect(
      AdminSettingsPage({ searchParams: Promise.resolve({ tab: 'payout' }) }),
    ).rejects.toThrow('NEXT_REDIRECT:/admin/settings?tab=delivery');
    expect(mocks.redirect).toHaveBeenCalledWith('/admin/settings?tab=delivery');
  });

  it('renders a single "Delivery & payouts" nav tab and mounts DeliverySettingsForm', async () => {
    const ui = await AdminSettingsPage({ searchParams: Promise.resolve({ tab: 'delivery' }) });
    render(ui);

    expect(screen.getByRole('link', { name: /delivery & payouts/i })).toHaveAttribute(
      'href',
      '/admin/settings?tab=delivery',
    );
    expect(screen.queryByRole('link', { name: /^rider payout$/i })).not.toBeInTheDocument();
    expect(await screen.findByTestId('merged-delivery-settings')).toBeInTheDocument();
  });

  it.each(TAB_CASES)(
    'selects the $tab tab via ?tab= and shows only its forms',
    async ({ tab, linkName, href, forms }) => {
      const ui = await AdminSettingsPage({ searchParams: Promise.resolve({ tab }) });
      render(ui);

      const activeLink = screen.getByRole('link', { name: linkName });
      expect(activeLink).toHaveAttribute('href', href);
      expect(activeLink).toHaveAttribute('aria-current', 'page');
      for (const link of screen.getAllByRole('link')) {
        if (link === activeLink) continue;
        expect(link).not.toHaveAttribute('aria-current', 'page');
      }

      for (const formId of forms) {
        expect(await screen.findByTestId(formId)).toBeInTheDocument();
      }
      for (const formId of ALL_FORM_TEST_IDS) {
        if (forms.includes(formId as (typeof forms)[number])) continue;
        expect(screen.queryByTestId(formId)).not.toBeInTheDocument();
      }
    },
  );

  it.each([
    { label: 'no tab param', params: {} },
    { label: 'unknown tab', params: { tab: 'does-not-exist' } },
  ])('falls back to the Information tab for $label', async ({ params }) => {
    const ui = await AdminSettingsPage({ searchParams: Promise.resolve(params) });
    render(ui);

    expect(screen.getByRole('link', { name: /^information$/i })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(await screen.findByTestId('restaurant-info-form')).toBeInTheDocument();
    expect(await screen.findByTestId('location-settings-form')).toBeInTheDocument();
    for (const formId of ALL_FORM_TEST_IDS) {
      if (formId === 'restaurant-info-form' || formId === 'location-settings-form') continue;
      expect(screen.queryByTestId(formId)).not.toBeInTheDocument();
    }
  });

  it('passes server-fetched coordinates and maps API key to LocationSettingsForm', async () => {
    vi.stubEnv('NEXT_PUBLIC_GOOGLE_MAPS_API_KEY', 'test-maps-api-key');
    const ui = await AdminSettingsPage({ searchParams: Promise.resolve({ tab: 'info' }) });
    render(ui);

    expect(await screen.findByTestId('location-settings-form')).toBeInTheDocument();
    expect(mocks.locationProps).toHaveLength(1);
    expect(mocks.locationProps[0]).toEqual({
      initial: { lat: 24.8, lng: 85.0 },
      apiKey: 'test-maps-api-key',
    });
  });

  it('passes null coordinates when the server coordinate lookup fails', async () => {
    mocks.getRestoCoordinatesFromDb.mockRejectedValueOnce(new Error('db unavailable'));
    const ui = await AdminSettingsPage({ searchParams: Promise.resolve({ tab: 'info' }) });
    render(ui);

    expect(await screen.findByTestId('location-settings-form')).toBeInTheDocument();
    expect(mocks.locationProps).toHaveLength(1);
    expect(mocks.locationProps[0].initial).toBeNull();
  });
});
