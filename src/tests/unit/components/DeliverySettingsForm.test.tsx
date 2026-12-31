import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  getAppSettings: vi.fn(),
  getRestaurantSettings: vi.fn(),
  updateAppSettings: vi.fn(),
  updateOperatingHours: vi.fn(),
  push: vi.fn(),
}));

vi.mock('@/app/actions/settingsActions', () => ({ getAppSettings: mocks.getAppSettings, updateAppSettings: mocks.updateAppSettings }));
vi.mock('@/app/actions/ownerActions', () => ({ getRestaurantSettings: mocks.getRestaurantSettings, updateOperatingHours: mocks.updateOperatingHours }));
vi.mock('@/components/ui/ToastProvider', () => ({ useToast: () => ({ push: mocks.push }) }));

import DeliverySettingsForm from '@/components/admin/DeliverySettingsForm';

describe('DeliverySettingsForm', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getAppSettings.mockResolvedValue({
      success: true,
      data: {
        delivery_flat_upto_2_km: 20,
        delivery_per_km_above_2: 12,
        rider_base_flat_upto_2_km: 20,
        rider_base_per_km_above_2: 12,
      },
    });
    mocks.getRestaurantSettings.mockResolvedValue({
      success: true,
      data: { open_time: '09:00:00', close_time: '22:00:00' },
    });
  });

  it('loads customer delivery charge and rider payout from separate columns, normalizes HH:MM:SS → HH:MM, and shows live preview', async () => {
    render(<DeliverySettingsForm />);
    await waitFor(() => expect(screen.getByLabelText('Opens at')).toHaveValue('09:00'));
    expect(screen.getByLabelText('Closes at')).toHaveValue('22:00');
    expect(screen.getByLabelText('Flat charge up to 2 km (₹)')).toHaveValue(20);
    expect(screen.getByLabelText('Per-km rate above 2 km (₹/km)')).toHaveValue(12);
    expect(screen.getByLabelText('Rider base pay flat up to 2 km (₹)')).toHaveValue(20);
    expect(screen.getByLabelText('Rider base pay per-km above 2 km (₹/km)')).toHaveValue(12);
    expect(screen.getByLabelText('Enable return pay')).not.toBeChecked();
    expect(screen.getByLabelText('Return pay rate (₹/km)')).toHaveValue(3);
    expect(screen.getByLabelText('Enable peak pay')).not.toBeChecked();
    expect(screen.getByLabelText('Peak pay start time')).toHaveValue('');
    expect(screen.getByLabelText('Peak pay end time')).toHaveValue('');
    expect(screen.getByLabelText('Peak pay amount (₹/order)')).toHaveValue(0);
    expect(screen.getByTestId('delivery-rate-preview')).toHaveTextContent(
      'Customer pays ₹20 · Rider earns ₹20 (Base ₹20 + Return ₹0 + Peak ₹0)',
    );
    expect(screen.getByTestId('delivery-rate-preview')).toHaveTextContent(
      'Customer pays ₹40 · Rider earns ₹40 (Base ₹40 + Return ₹0 + Peak ₹0)',
    );
  });

  it('previews customer charge and rider payout independently from their own columns', async () => {
    mocks.getAppSettings.mockResolvedValue({
      success: true,
      data: {
        delivery_flat_upto_2_km: 30,
        delivery_per_km_above_2: 20,
        rider_base_flat_upto_2_km: 25,
        rider_base_per_km_above_2: 15,
      },
    });

    render(<DeliverySettingsForm />);
    await waitFor(() => expect(screen.getByLabelText('Flat charge up to 2 km (₹)')).toHaveValue(30));

    const preview = screen.getByTestId('delivery-rate-preview');
    expect(preview).toHaveTextContent(
      'Customer pays ₹30 · Rider earns ₹25 (Base ₹25 + Return ₹0 + Peak ₹0)',
    );
    expect(preview).toHaveTextContent(
      'Customer pays ₹66 · Rider earns ₹50 (Base ₹50 + Return ₹0 + Peak ₹0)',
    );

    fireEvent.change(screen.getByLabelText('Flat charge up to 2 km (₹)'), { target: { value: '40' } });
    fireEvent.change(screen.getByLabelText('Per-km rate above 2 km (₹/km)'), { target: { value: '25' } });

    expect(preview).toHaveTextContent(
      'Customer pays ₹40 · Rider earns ₹25 (Base ₹25 + Return ₹0 + Peak ₹0)',
    );
    expect(preview).toHaveTextContent(
      'Customer pays ₹83 · Rider earns ₹50 (Base ₹50 + Return ₹0 + Peak ₹0)',
    );
  });

  it('renders separate Customer delivery charge and Rider payout sections with their controls and operating hours', async () => {
    mocks.getAppSettings.mockResolvedValue({
      success: true,
      data: {
        delivery_flat_upto_2_km: 30,
        delivery_per_km_above_2: 20,
        rider_base_flat_upto_2_km: 25,
        rider_base_per_km_above_2: 15,
      },
    });

    render(<DeliverySettingsForm />);
    const customerSection = await screen.findByRole('region', { name: 'Customer delivery charge' });
    const riderSection = screen.getByRole('region', { name: 'Rider payout' });
    await waitFor(() =>
      expect(within(customerSection).getByLabelText('Flat charge up to 2 km (₹)')).toHaveValue(30),
    );
    expect(within(customerSection).getByLabelText('Per-km rate above 2 km (₹/km)')).toHaveValue(20);
    expect(within(riderSection).getByLabelText('Rider base pay flat up to 2 km (₹)')).toHaveValue(25);
    expect(within(riderSection).getByLabelText('Rider base pay per-km above 2 km (₹/km)')).toHaveValue(15);
    expect(within(riderSection).getByLabelText('Enable return pay')).not.toBeChecked();
    expect(within(riderSection).getByLabelText('Return pay rate (₹/km)')).toHaveValue(3);
    expect(within(riderSection).getByLabelText('Enable peak pay')).not.toBeChecked();
    expect(within(riderSection).getByLabelText('Peak pay start time')).toHaveValue('');
    expect(within(riderSection).getByLabelText('Peak pay end time')).toHaveValue('');
    expect(within(riderSection).getByLabelText('Peak pay amount (₹/order)')).toHaveValue(0);
    expect(screen.getByLabelText('Opens at')).toHaveValue('09:00');
    expect(screen.getByLabelText('Closes at')).toHaveValue('22:00');
  });

  it('updates rider payout live when rider base pay changes and submits rider base fields with the full payload', async () => {
    mocks.getAppSettings.mockResolvedValue({
      success: true,
      data: {
        delivery_flat_upto_2_km: 30,
        delivery_per_km_above_2: 20,
        rider_base_flat_upto_2_km: 25,
        rider_base_per_km_above_2: 15,
      },
    });
    mocks.updateAppSettings.mockResolvedValue({ success: true });
    mocks.updateOperatingHours.mockResolvedValue({ success: true });

    render(<DeliverySettingsForm />);
    const riderFlat = await screen.findByLabelText('Rider base pay flat up to 2 km (₹)');
    const riderPerKm = screen.getByLabelText('Rider base pay per-km above 2 km (₹/km)');
    await waitFor(() => expect(riderFlat).toHaveValue(25));
    expect(screen.getByTestId('delivery-rate-preview')).toHaveTextContent(
      'Customer pays ₹30 · Rider earns ₹25 (Base ₹25 + Return ₹0 + Peak ₹0)',
    );
    expect(screen.getByTestId('delivery-rate-preview')).toHaveTextContent(
      'Customer pays ₹66 · Rider earns ₹50 (Base ₹50 + Return ₹0 + Peak ₹0)',
    );

    fireEvent.change(riderFlat, { target: { value: '' } });
    expect(screen.queryByTestId('delivery-rate-preview')).toBeNull();

    fireEvent.change(riderFlat, { target: { value: '40' } });
    fireEvent.change(riderPerKm, { target: { value: '22' } });
    const preview = screen.getByTestId('delivery-rate-preview');
    expect(preview).toHaveTextContent(
      'Customer pays ₹30 · Rider earns ₹40 (Base ₹40 + Return ₹0 + Peak ₹0)',
    );
    expect(preview).toHaveTextContent(
      'Customer pays ₹66 · Rider earns ₹73 (Base ₹73 + Return ₹0 + Peak ₹0)',
    );
    expect(preview).toHaveTextContent('Owner-funded gap ₹10');
    expect(preview).toHaveTextContent('Owner-funded gap ₹7');

    fireEvent.click(screen.getByRole('button', { name: /save delivery settings/i }));
    await waitFor(() =>
      expect(mocks.updateAppSettings).toHaveBeenCalledWith({
        delivery_flat_upto_2_km: 30,
        delivery_per_km_above_2: 20,
        rider_base_flat_upto_2_km: 40,
        rider_base_per_km_above_2: 22,
        return_pay_enabled: false,
        return_pay_per_km: 3,
        peak_pay_enabled: false,
        peak_pay_start: null,
        peak_pay_end: null,
        peak_pay_amount: 0,
        batching_enabled: true,
      }),
    );
  });

  it('shows the owner-funded gap when rider payout exceeds the customer delivery charge', async () => {
    mocks.getAppSettings.mockResolvedValue({
      success: true,
      data: {
        delivery_flat_upto_2_km: 10,
        delivery_per_km_above_2: 5,
        rider_base_flat_upto_2_km: 20,
        rider_base_per_km_above_2: 12,
      },
    });

    render(<DeliverySettingsForm />);
    const preview = await screen.findByTestId('delivery-rate-preview');
    await waitFor(() => expect(preview).toHaveTextContent('Owner-funded gap ₹10'));
    expect(preview).toHaveTextContent(
      'Customer pays ₹10 · Rider earns ₹20 (Base ₹20 + Return ₹0 + Peak ₹0) · Owner-funded gap ₹10',
    );
    expect(preview).toHaveTextContent(
      'Customer pays ₹17 · Rider earns ₹40 (Base ₹40 + Return ₹0 + Peak ₹0) · Owner-funded gap ₹23',
    );
  });

  it('omits the owner-funded gap when rider payout does not exceed the customer delivery charge', async () => {
    mocks.getAppSettings.mockResolvedValue({
      success: true,
      data: {
        delivery_flat_upto_2_km: 50,
        delivery_per_km_above_2: 25,
        rider_base_flat_upto_2_km: 20,
        rider_base_per_km_above_2: 12,
      },
    });

    render(<DeliverySettingsForm />);
    const preview = await screen.findByTestId('delivery-rate-preview');
    await waitFor(() => expect(preview).toHaveTextContent('Customer pays ₹50 · Rider earns ₹20'));
    expect(preview).toHaveTextContent(
      'Customer pays ₹50 · Rider earns ₹20 (Base ₹20 + Return ₹0 + Peak ₹0)',
    );
    expect(preview).toHaveTextContent(
      'Customer pays ₹83 · Rider earns ₹40 (Base ₹40 + Return ₹0 + Peak ₹0)',
    );
    expect(preview).not.toHaveTextContent(/Owner-funded gap/i);
  });

  it('rejects invalid rider base pay rate without calling the server', async () => {
    render(<DeliverySettingsForm />);
    const riderPerKm = await screen.findByLabelText('Rider base pay per-km above 2 km (₹/km)');
    await waitFor(() => expect(riderPerKm).toHaveValue(12));

    fireEvent.change(riderPerKm, { target: { value: '9' } });
    fireEvent.click(screen.getByRole('button', { name: /save delivery settings/i }));

    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(
        /Rider base pay per-km rate must be at least ₹10\/km/i,
      ),
    );
    expect(mocks.updateAppSettings).not.toHaveBeenCalled();
    expect(mocks.updateOperatingHours).not.toHaveBeenCalled();
  });

  it('updates live preview as rates change and rejects 2 * rate < flat without calling the server', async () => {
    render(<DeliverySettingsForm />);
    const flat = await screen.findByLabelText('Flat charge up to 2 km (₹)');
    const rate = screen.getByLabelText('Per-km rate above 2 km (₹/km)');
    await waitFor(() => expect(flat).toHaveValue(20));

    fireEvent.change(rate, { target: { value: '9' } });
    fireEvent.click(screen.getByRole('button', { name: /save delivery settings/i }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/at least ₹10\/km/i));
    expect(mocks.updateAppSettings).not.toHaveBeenCalled();
    expect(mocks.updateOperatingHours).not.toHaveBeenCalled();
  });

  it('saves customer delivery settings then operating hours and toasts success', async () => {
    mocks.updateAppSettings.mockResolvedValue({ success: true });
    mocks.updateOperatingHours.mockResolvedValue({ success: true });
    render(<DeliverySettingsForm />);
    await waitFor(() => expect(screen.getByLabelText('Opens at')).toHaveValue('09:00'));

    fireEvent.change(screen.getByLabelText('Flat charge up to 2 km (₹)'), { target: { value: '30' } });
    fireEvent.change(screen.getByLabelText('Per-km rate above 2 km (₹/km)'), { target: { value: '20' } });
    // Customer charge rises to ₹66 at 3.3 km while rider payout stays on its own columns.
    expect(screen.getByTestId('delivery-rate-preview')).toHaveTextContent(
      'Customer pays ₹66 · Rider earns ₹40',
    );

    fireEvent.click(screen.getByRole('button', { name: /save delivery settings/i }));
    await waitFor(() => expect(mocks.updateAppSettings).toHaveBeenCalledWith({
      delivery_flat_upto_2_km: 30,
      delivery_per_km_above_2: 20,
      rider_base_flat_upto_2_km: 20,
      rider_base_per_km_above_2: 12,
      return_pay_enabled: false,
      return_pay_per_km: 3,
      peak_pay_enabled: false,
      peak_pay_start: null,
      peak_pay_end: null,
      peak_pay_amount: 0,
      batching_enabled: true,
    }));
    expect(mocks.updateOperatingHours).toHaveBeenCalledWith('09:00', '22:00');
    expect(mocks.push).toHaveBeenCalledWith(expect.stringMatching(/saved/i), 'success');
  });

  it('toggles return pay, updates live preview breakdown, and persists return pay settings', async () => {
    mocks.getAppSettings.mockResolvedValue({
      success: true,
      data: {
        delivery_flat_upto_2_km: 20,
        delivery_per_km_above_2: 12,
        rider_base_flat_upto_2_km: 20,
        rider_base_per_km_above_2: 12,
        return_pay_enabled: false,
        return_pay_per_km: 3,
      },
    });
    mocks.updateAppSettings.mockResolvedValue({ success: true });
    mocks.updateOperatingHours.mockResolvedValue({ success: true });

    render(<DeliverySettingsForm />);
    const toggle = await screen.findByLabelText('Enable return pay');
    await waitFor(() => expect(toggle).not.toBeChecked());

    fireEvent.click(toggle);
    fireEvent.change(screen.getByLabelText('Return pay rate (₹/km)'), { target: { value: '4' } });

    expect(screen.getByTestId('delivery-rate-preview')).toHaveTextContent(
      'Customer pays ₹20 · Rider earns ₹28 (Base ₹20 + Return ₹8 + Peak ₹0)',
    );
    expect(screen.getByTestId('delivery-rate-preview')).toHaveTextContent(
      'Customer pays ₹40 · Rider earns ₹53 (Base ₹40 + Return ₹13 + Peak ₹0)',
    );
    expect(screen.getByTestId('delivery-rate-preview')).toHaveTextContent('Owner-funded gap ₹8');
    expect(screen.getByTestId('delivery-rate-preview')).toHaveTextContent('Owner-funded gap ₹13');

    fireEvent.click(screen.getByRole('button', { name: /save delivery settings/i }));
    await waitFor(() =>
      expect(mocks.updateAppSettings).toHaveBeenCalledWith({
        delivery_flat_upto_2_km: 20,
        delivery_per_km_above_2: 12,
        rider_base_flat_upto_2_km: 20,
        rider_base_per_km_above_2: 12,
        return_pay_enabled: true,
        return_pay_per_km: 4,
        peak_pay_enabled: false,
        peak_pay_start: null,
        peak_pay_end: null,
        peak_pay_amount: 0,
        batching_enabled: true,
      }),
    );
  });

  it('toggles peak pay, updates live preview with base + return + peak, and persists peak pay settings', async () => {
    mocks.updateAppSettings.mockResolvedValue({ success: true });
    mocks.updateOperatingHours.mockResolvedValue({ success: true });

    render(<DeliverySettingsForm />);
    const peakToggle = await screen.findByLabelText('Enable peak pay');
    await waitFor(() => expect(peakToggle).not.toBeChecked());

    fireEvent.click(peakToggle);
    fireEvent.change(screen.getByLabelText('Peak pay start time'), { target: { value: '19:00' } });
    fireEvent.change(screen.getByLabelText('Peak pay end time'), { target: { value: '22:00' } });
    fireEvent.change(screen.getByLabelText('Peak pay amount (₹/order)'), { target: { value: '15' } });

    expect(screen.getByTestId('delivery-rate-preview')).toHaveTextContent(
      'Customer pays ₹20 · Rider earns ₹35 (Base ₹20 + Return ₹0 + Peak ₹15)',
    );
    expect(screen.getByTestId('delivery-rate-preview')).toHaveTextContent(
      'Customer pays ₹40 · Rider earns ₹55 (Base ₹40 + Return ₹0 + Peak ₹15)',
    );

    fireEvent.click(screen.getByRole('button', { name: /save delivery settings/i }));
    await waitFor(() =>
      expect(mocks.updateAppSettings).toHaveBeenCalledWith({
        delivery_flat_upto_2_km: 20,
        delivery_per_km_above_2: 12,
        rider_base_flat_upto_2_km: 20,
        rider_base_per_km_above_2: 12,
        return_pay_enabled: false,
        return_pay_per_km: 3,
        peak_pay_enabled: true,
        peak_pay_start: '19:00',
        peak_pay_end: '22:00',
        peak_pay_amount: 15,
        batching_enabled: true,
      }),
    );
  });

  it('rejects invalid peak pay window or amount without calling the server', async () => {
    render(<DeliverySettingsForm />);
    const peakToggle = await screen.findByLabelText('Enable peak pay');
    await waitFor(() => expect(peakToggle).not.toBeChecked());

    fireEvent.click(peakToggle);
    fireEvent.change(screen.getByLabelText('Peak pay start time'), { target: { value: '22:00' } });
    fireEvent.change(screen.getByLabelText('Peak pay end time'), { target: { value: '19:00' } });
    fireEvent.change(screen.getByLabelText('Peak pay amount (₹/order)'), { target: { value: '15' } });
    fireEvent.click(screen.getByRole('button', { name: /save delivery settings/i }));

    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(/end time must be after start time/i),
    );
    expect(mocks.updateAppSettings).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Peak pay start time'), { target: { value: '19:00' } });
    fireEvent.change(screen.getByLabelText('Peak pay end time'), { target: { value: '22:00' } });
    fireEvent.change(screen.getByLabelText('Peak pay amount (₹/order)'), { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: /save delivery settings/i }));

    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(/between ₹1 and ₹1,000/i),
    );
    expect(mocks.updateAppSettings).not.toHaveBeenCalled();
  });

  it('rejects invalid return pay rate without calling the server', async () => {
    render(<DeliverySettingsForm />);
    const returnRate = await screen.findByLabelText('Return pay rate (₹/km)');
    await waitFor(() => expect(returnRate).toHaveValue(3));

    fireEvent.change(returnRate, { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: /save delivery settings/i }));

    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(/whole number between ₹1 and ₹1,000/i),
    );
    expect(mocks.updateAppSettings).not.toHaveBeenCalled();
  });

  it('blocks saving and disables return pay and peak pay controls when settings cannot be read', async () => {
    mocks.getAppSettings.mockResolvedValue({ success: false, error: 'Database unreachable' });
    render(<DeliverySettingsForm />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not load current delivery settings/i);
    expect(screen.getByLabelText('Enable return pay')).toBeDisabled();
    expect(screen.getByLabelText('Return pay rate (₹/km)')).toBeDisabled();
    expect(screen.getByLabelText('Enable peak pay')).toBeDisabled();
    expect(screen.getByLabelText('Peak pay start time')).toBeDisabled();
    expect(screen.getByLabelText('Peak pay end time')).toBeDisabled();
    expect(screen.getByLabelText('Peak pay amount (₹/order)')).toBeDisabled();
    expect(screen.getByLabelText('Flat charge up to 2 km (₹)')).toBeDisabled();
    expect(screen.getByLabelText('Per-km rate above 2 km (₹/km)')).toBeDisabled();
    expect(screen.getByLabelText('Rider base pay flat up to 2 km (₹)')).toBeDisabled();
    expect(screen.getByLabelText('Rider base pay per-km above 2 km (₹/km)')).toBeDisabled();
    const save = screen.getByRole('button', { name: /save delivery settings/i });
    expect(save).toBeDisabled();
    fireEvent.click(save);
    const form = save.closest('form');
    if (form) fireEvent.submit(form);
    expect(mocks.updateAppSettings).not.toHaveBeenCalled();
    expect(mocks.updateOperatingHours).not.toHaveBeenCalled();
  });

  it('loads the Automatic batching switch, renders helper copy, and saves off/on with the rest of the form', async () => {
    mocks.getAppSettings.mockResolvedValue({
      success: true,
      data: {
        delivery_flat_upto_2_km: 20,
        delivery_per_km_above_2: 12,
        rider_base_flat_upto_2_km: 20,
        rider_base_per_km_above_2: 12,
        batching_enabled: false,
      },
    });
    mocks.updateAppSettings.mockResolvedValue({ success: true });
    mocks.updateOperatingHours.mockResolvedValue({ success: true });

    render(<DeliverySettingsForm />);
    const toggle = await screen.findByLabelText('Automatic batching');
    await waitFor(() => expect(toggle).not.toBeChecked());
    expect(toggle.closest('label')).toHaveTextContent(
      /riders take one order at a time/i,
    );
    expect(toggle.closest('label')).toHaveTextContent(/first-order dispatch is unchanged/i);
    expect(toggle.closest('label')).toHaveTextContent(/trips already batched continue to completion/i);

    fireEvent.click(toggle);
    expect(toggle).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: /save delivery settings/i }));
    await waitFor(() =>
      expect(mocks.updateAppSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          batching_enabled: true,
          delivery_flat_upto_2_km: 20,
          delivery_per_km_above_2: 12,
          rider_base_flat_upto_2_km: 20,
          rider_base_per_km_above_2: 12,
        }),
      ),
    );
  });

  it('defaults Automatic batching to on when the row has no flag and keeps values on save failure', async () => {
    mocks.getAppSettings.mockResolvedValue({
      success: true,
      data: {
        delivery_flat_upto_2_km: 20,
        delivery_per_km_above_2: 12,
        rider_base_flat_upto_2_km: 20,
        rider_base_per_km_above_2: 12,
      },
    });
    mocks.updateAppSettings.mockResolvedValue({ success: false, error: 'Could not save settings.' });

    render(<DeliverySettingsForm />);
    const toggle = await screen.findByLabelText('Automatic batching');
    await waitFor(() => expect(toggle).toBeChecked());

    fireEvent.click(toggle);
    expect(toggle).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: /save delivery settings/i }));

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Could not save settings.'));
    expect(toggle).not.toBeChecked();
    expect(screen.getByLabelText('Flat charge up to 2 km (₹)')).toHaveValue(20);
    expect(mocks.updateOperatingHours).not.toHaveBeenCalled();
  });
});
