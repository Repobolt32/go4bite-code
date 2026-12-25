import { render, screen, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/app/actions/returnOtpActions', () => ({
  getOrderReturnOtp: vi.fn(),
}));

import ReturnOtpPanel from '@/components/owner/ReturnOtpPanel';
import { getOrderReturnOtp } from '@/app/actions/returnOtpActions';

const orderId = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';

describe('ReturnOtpPanel — single Return Code row with silent auto-rotation (#199)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders Return Code and the 4-digit code without a countdown or removed helper/attempt text', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-24T10:00:00.000Z'));
    vi.mocked(getOrderReturnOtp).mockResolvedValue({
      success: true,
      data: {
        otp: '4821',
        expiresAt: new Date('2026-12-24T10:01:00.000Z').toISOString(),
        attempts: 0,
        lockedUntil: null,
      },
    });

    render(<ReturnOtpPanel orderId={orderId} />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByText('Return Code:')).toBeInTheDocument();
    expect(screen.getByTestId('return-otp-code')).toHaveTextContent('4821');
    expect(screen.queryByTestId('return-otp-countdown')).not.toBeInTheDocument();
    expect(screen.getByTestId('return-otp-panel')).not.toHaveTextContent(/\d+s\b/);

    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(screen.queryByTestId('return-otp-countdown')).not.toBeInTheDocument();
    expect(screen.getByTestId('return-otp-code')).toHaveTextContent('4821');

    expect(screen.queryByText(/RET-/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Wrong attempts/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Read this code to the rider/i)).not.toBeInTheDocument();
  });

  it('auto-rotates the code when the TTL expires', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-24T10:00:00.000Z'));
    vi.mocked(getOrderReturnOtp)
      .mockResolvedValueOnce({
        success: true,
        data: {
          otp: '1111',
          expiresAt: new Date('2026-12-24T10:00:05.000Z').toISOString(),
          attempts: 0,
          lockedUntil: null,
        },
      })
      .mockResolvedValueOnce({
        success: true,
        data: {
          otp: '2222',
          expiresAt: new Date('2026-12-24T10:01:05.000Z').toISOString(),
          attempts: 0,
          lockedUntil: null,
        },
      });

    render(<ReturnOtpPanel orderId={orderId} />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('return-otp-code')).toHaveTextContent('1111');

    await act(async () => {
      vi.advanceTimersByTime(5000);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getOrderReturnOtp).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('return-otp-code')).toHaveTextContent('2222');
  });

  it('retries when the server returns the same expired code (clock skew) until a future TTL lands', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-24T10:00:00.000Z'));
    const expiredAt = new Date('2026-12-24T10:00:05.000Z').toISOString();
    vi.mocked(getOrderReturnOtp)
      .mockResolvedValueOnce({
        success: true,
        data: { otp: '1111', expiresAt: expiredAt, attempts: 0, lockedUntil: null },
      })
      .mockResolvedValueOnce({
        success: true,
        data: { otp: '1111', expiresAt: expiredAt, attempts: 0, lockedUntil: null },
      })
      .mockResolvedValueOnce({
        success: true,
        data: {
          otp: '2222',
          expiresAt: new Date('2026-12-24T10:01:05.000Z').toISOString(),
          attempts: 0,
          lockedUntil: null,
        },
      });

    render(<ReturnOtpPanel orderId={orderId} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('return-otp-code')).toHaveTextContent('1111');

    await act(async () => {
      vi.advanceTimersByTime(5000);
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getOrderReturnOtp).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('return-otp-code')).toHaveTextContent('1111');
    expect(screen.queryByTestId('return-otp-countdown')).not.toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getOrderReturnOtp).toHaveBeenCalledTimes(3);
    expect(screen.getByTestId('return-otp-code')).toHaveTextContent('2222');
  });

  it('renders nothing when no code is available', async () => {
    vi.mocked(getOrderReturnOtp).mockResolvedValue({
      success: true,
      data: { otp: null, expiresAt: null, attempts: 0, lockedUntil: null },
    });

    const { container } = render(<ReturnOtpPanel orderId={orderId} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container).toBeEmptyDOMElement();
  });
});
