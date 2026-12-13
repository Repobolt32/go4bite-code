import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockVerify = vi.fn();

vi.mock('@/app/actions/returnOtpActions', () => ({
  verifyReturnHandbackOtp: (...args: unknown[]) => mockVerify(...args),
}));

vi.mock('@/lib/navigation', () => ({
  buildGoogleMapsDirUrl: () => 'https://www.google.com/maps/dir/?api=1&destination=1,1&travelmode=driving',
}));

import ReturnToRestaurantCard from '@/components/rider/ReturnToRestaurantCard';

const ORDER_ID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const SESSION_TOKEN = 'sess-tok-123';

function renderCard(props: Partial<React.ComponentProps<typeof ReturnToRestaurantCard>> = {}) {
  return render(
    <ReturnToRestaurantCard
      orderId={ORDER_ID}
      restoLat={12.97}
      restoLng={77.59}
      sessionToken={SESSION_TOKEN}
      {...props}
    />,
  );
}

describe('ReturnToRestaurantCard — handback OTP entry (R-2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders nav link + 6-digit input + Verify handback button', () => {
    renderCard();
    expect(screen.getByTestId(`return-nav-${ORDER_ID}`)).toBeInTheDocument();
    const input = screen.getByTestId(`return-otp-input-${ORDER_ID}`) as HTMLInputElement;
    expect(input).toBeInTheDocument();
    expect(screen.getByTestId(`return-otp-submit-${ORDER_ID}`)).toBeInTheDocument();
    expect(screen.getByText('Verify handback')).toBeInTheDocument();
  });

  it('wrong-code error surfaces and does not show done state', async () => {
    mockVerify.mockResolvedValue({ success: false, error: 'Wrong code — check with the restaurant' });
    renderCard();
    const input = screen.getByTestId(`return-otp-input-${ORDER_ID}`) as HTMLInputElement;
    const btn = screen.getByTestId(`return-otp-submit-${ORDER_ID}`);
    fireEvent.change(input, { target: { value: '999999' } });
    fireEvent.click(btn);
    await waitFor(() => expect(mockVerify).toHaveBeenCalledWith(SESSION_TOKEN, ORDER_ID, '999999'));
    expect(await screen.findByText('Wrong code — check with the restaurant')).toBeInTheDocument();
    expect(screen.queryByText('Handback recorded — waiting for restaurant confirmation')).not.toBeInTheDocument();
  });

  it('success shows Handback recorded state and calls onVerified', async () => {
    mockVerify.mockResolvedValue({ success: true });
    const onVerified = vi.fn();
    renderCard({ onVerified });
    const input = screen.getByTestId(`return-otp-input-${ORDER_ID}`) as HTMLInputElement;
    const btn = screen.getByTestId(`return-otp-submit-${ORDER_ID}`);
    fireEvent.change(input, { target: { value: '654321' } });
    fireEvent.click(btn);
    await waitFor(() => expect(mockVerify).toHaveBeenCalledWith(SESSION_TOKEN, ORDER_ID, '654321'));
    expect(await screen.findByText('Handback recorded — waiting for restaurant confirmation')).toBeInTheDocument();
    expect(onVerified).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId(`return-otp-input-${ORDER_ID}`)).not.toBeInTheDocument();
  });

  it('calls verifyReturnHandbackOtp with trimmed code and surfaces network error', async () => {
    mockVerify.mockRejectedValue(new Error('network down'));
    renderCard();
    const input = screen.getByTestId(`return-otp-input-${ORDER_ID}`) as HTMLInputElement;
    const btn = screen.getByTestId(`return-otp-submit-${ORDER_ID}`);
    fireEvent.change(input, { target: { value: ' 123456 ' } });
    fireEvent.click(btn);
    await waitFor(() => expect(mockVerify).toHaveBeenCalledWith(SESSION_TOKEN, ORDER_ID, '123456'));
    expect(await screen.findByText('Network error — try again')).toBeInTheDocument();
  });
});

describe('ReturnToRestaurantCard — order identity (issue #95)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows friendly order id, customer, callable phone, total, and cancellation details', () => {
    renderCard({
      friendlyId: 'AB-1042',
      customerName: 'Asha Verma',
      customerPhone: '+91 98765 43210',
      cancelReason: 'Customer cancelled after pickup',
      customerHelpMessage: 'Please hand it back at the counter',
      totalAmount: 349,
    });

    expect(screen.getByTestId(`return-order-id-${ORDER_ID}`)).toHaveTextContent('#AB-1042');
    expect(screen.getByTestId(`return-customer-${ORDER_ID}`)).toHaveTextContent('Asha Verma');
    const phone = screen.getByTestId(`return-phone-${ORDER_ID}`);
    expect(phone).toHaveTextContent('+91 98765 43210');
    expect(phone).toHaveAttribute('href', 'tel:+91 98765 43210');
    expect(screen.getByTestId(`return-total-${ORDER_ID}`)).toHaveTextContent('₹349');
    expect(screen.getByTestId(`return-cancel-reason-${ORDER_ID}`)).toHaveTextContent(
      'Customer cancelled after pickup',
    );
    expect(screen.getByTestId(`return-help-message-${ORDER_ID}`)).toHaveTextContent(
      'Please hand it back at the counter',
    );
  });

  it('falls back safely when every identity field is missing', () => {
    renderCard();

    expect(screen.getByTestId(`return-order-id-${ORDER_ID}`)).toHaveTextContent(
      `#${ORDER_ID.slice(0, 8)}`,
    );
    expect(screen.getByTestId(`return-customer-${ORDER_ID}`)).toHaveTextContent('Name unavailable');
    expect(screen.getByTestId(`return-phone-${ORDER_ID}`)).toHaveTextContent('Phone unavailable');
    expect(screen.queryByTestId(`return-total-${ORDER_ID}`)).not.toBeInTheDocument();
    expect(screen.queryByTestId(`return-cancel-reason-${ORDER_ID}`)).not.toBeInTheDocument();
    expect(screen.queryByTestId(`return-help-message-${ORDER_ID}`)).not.toBeInTheDocument();
    // Handback flow stays available with no identity.
    expect(screen.getByTestId(`return-otp-input-${ORDER_ID}`)).toBeInTheDocument();
    expect(screen.getByTestId(`return-otp-submit-${ORDER_ID}`)).toBeInTheDocument();
  });

  it('shows the customer help message when there is no cancel reason', () => {
    renderCard({ customerHelpMessage: 'Call me when you reach the gate' });

    expect(screen.getByTestId(`return-help-message-${ORDER_ID}`)).toHaveTextContent(
      'Call me when you reach the gate',
    );
    expect(screen.queryByTestId(`return-cancel-reason-${ORDER_ID}`)).not.toBeInTheDocument();
  });
});
