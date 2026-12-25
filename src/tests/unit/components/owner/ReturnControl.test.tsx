import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/app/actions/ownerActions', () => ({
  confirmFoodReturn: vi.fn(() => Promise.resolve({ success: true })),
  forceCloseReturn: vi.fn(() => Promise.resolve({ success: true })),
}));

import ReturnControl from '@/components/owner/ReturnControl';
import { confirmFoodReturn, forceCloseReturn } from '@/app/actions/ownerActions';
import { RETURN_FORCE_CLOSE_MINUTES } from '@/lib/cancellation';

const orderId = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';

describe('ReturnControl — Case 1 handoff controls (#199)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(confirmFoodReturn).mockResolvedValue({ success: true });
    vi.mocked(forceCloseReturn).mockResolvedValue({ success: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders the code slot beside Confirm food returned and confirms a normal handback', async () => {
    const onDone = vi.fn();
    render(
      <ReturnControl
        orderId={orderId}
        maxPenalty={590}
        codeSlot={<span data-testid="code-slot">1234</span>}
        onDone={onDone}
      />,
    );

    expect(screen.getByTestId('code-slot')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm food returned' }));

    await waitFor(() => expect(confirmFoodReturn).toHaveBeenCalledWith(orderId, {}));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
  });

  it('opens the pink penalty panel with 100% preselected, calls onOpenPenalty, and submits 100% with a reason', async () => {
    const onOpenPenalty = vi.fn();
    render(
      <ReturnControl orderId={orderId} maxPenalty={590} onOpenPenalty={onOpenPenalty} />,
    );

    const penaltyTrigger = screen.getByRole('button', { name: 'Confirm with penalty' });
    expect(penaltyTrigger.className).toContain('bg-order-rapido-yellow');
    expect(penaltyTrigger.className).toContain('text-black');
    fireEvent.click(penaltyTrigger);

    expect(onOpenPenalty).toHaveBeenCalled();
    const panel = screen.getByTestId('penalty-panel');
    expect(panel).toBeInTheDocument();
    expect(panel).toHaveTextContent('SELECT PENALTY AMOUNT (Order value: ₹590)');
    expect(screen.getByText('100% Penalty — ₹590')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /100% Penalty/i })).toBeChecked();

    const fullPenalty = screen.getByRole('button', { name: 'Confirm with 100% Penalty (₹590)' });
    expect(fullPenalty.className).toContain('bg-[#D9303E]');
    fireEvent.click(fullPenalty);
    expect(await screen.findByText('Penalty reason is required')).toBeInTheDocument();
    expect(confirmFoodReturn).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Penalty reason'), {
      target: { value: 'Damaged box' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm with 100% Penalty (₹590)' }));

    await waitFor(() =>
      expect(confirmFoodReturn).toHaveBeenCalledWith(orderId, {
        withPenalty: true,
        penaltyReason: 'Damaged box',
        penaltyAmount: 590,
      }),
    );
  });

  it('custom penalty clamps to [1, cap], mirrors the submit label, and Cancel closes the panel', async () => {
    render(<ReturnControl orderId={orderId} maxPenalty={590} />);

    fireEvent.click(screen.getByRole('button', { name: 'Confirm with penalty' }));
    fireEvent.click(screen.getByRole('radio', { name: /Custom Penalty amount/i }));

    const amountInput = screen.getByLabelText('Custom penalty amount');
    fireEvent.change(amountInput, { target: { value: '999' } });
    fireEvent.blur(amountInput);
    expect(amountInput).toHaveValue(590);
    expect(screen.getByRole('button', { name: 'Confirm with ₹590 Penalty' })).toBeInTheDocument();

    fireEvent.change(amountInput, { target: { value: '0' } });
    fireEvent.blur(amountInput);
    expect(amountInput).toHaveValue(1);
    expect(screen.getByRole('button', { name: 'Confirm with ₹1 Penalty' })).toBeInTheDocument();

    fireEvent.change(amountInput, { target: { value: '125' } });
    fireEvent.change(screen.getByLabelText('Penalty reason'), {
      target: { value: 'Missing item' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm with ₹125 Penalty' }));

    await waitFor(() =>
      expect(confirmFoodReturn).toHaveBeenCalledWith(orderId, {
        withPenalty: true,
        penaltyReason: 'Missing item',
        penaltyAmount: 125,
      }),
    );
  });

  it('rejects empty or zero custom penalty instead of submitting ₹1', async () => {
    render(<ReturnControl orderId={orderId} maxPenalty={590} />);

    fireEvent.click(screen.getByRole('button', { name: 'Confirm with penalty' }));
    fireEvent.click(screen.getByRole('radio', { name: /Custom Penalty amount/i }));
    fireEvent.change(screen.getByLabelText('Penalty reason'), {
      target: { value: 'Missing item' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Confirm with Penalty' }));
    expect(
      await screen.findByText('Enter a penalty amount between ₹1 and ₹590'),
    ).toBeInTheDocument();
    expect(confirmFoodReturn).not.toHaveBeenCalled();

    const amountInput = screen.getByLabelText('Custom penalty amount');
    fireEvent.change(amountInput, { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm with Penalty' }));
    expect(confirmFoodReturn).not.toHaveBeenCalled();
  });

  it('shows the no-penalty message when the cap is zero', () => {
    render(<ReturnControl orderId={orderId} maxPenalty={0} />);

    fireEvent.click(screen.getByRole('button', { name: 'Confirm with penalty' }));
    expect(screen.getByText('No penalty possible on this order')).toBeInTheDocument();
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
  });

  it('Cancel link in the penalty panel closes it without calling the action', () => {
    render(<ReturnControl orderId={orderId} maxPenalty={100} />);

    fireEvent.click(screen.getByRole('button', { name: 'Confirm with penalty' }));
    expect(screen.getByTestId('penalty-panel')).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Cancel' })[0]);
    expect(screen.queryByTestId('penalty-panel')).not.toBeInTheDocument();
    expect(confirmFoodReturn).not.toHaveBeenCalled();
  });

  it('hides Food not returned until the return is overdue, then opens the force-close form and submits it', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-24T10:00:00.000Z'));
    const createdAt = new Date('2026-12-24T10:00:00.000Z').toISOString();

    render(<ReturnControl orderId={orderId} maxPenalty={590} returnCreatedAt={createdAt} />);
    expect(screen.queryByRole('button', { name: 'Food not returned' })).not.toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(RETURN_FORCE_CLOSE_MINUTES * 60_000);
    });

    const overdueButton = screen.getByRole('button', { name: 'Food not returned' });
    fireEvent.click(overdueButton);

    await act(async () => {
      await Promise.resolve();
    });

    const fcReason = screen.getByLabelText('Force close reason');
    const evidenceInput = screen.getByPlaceholderText('Evidence URL');
    const checkbox = screen.getByLabelText('Also deduct food cost (₹590) from payout');
    fireEvent.change(fcReason, { target: { value: 'Rider did not return food' } });
    fireEvent.change(evidenceInput, { target: { value: 'https://example.com/photo.jpg' } });
    fireEvent.click(checkbox);
    expect(checkbox).toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: 'Close return' }));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(forceCloseReturn).toHaveBeenCalledWith(orderId, {
      reason: 'Rider did not return food',
      evidenceUrl: 'https://example.com/photo.jpg',
      deductFoodCost: true,
    });
  });

  it('force close requires a reason of at least 3 characters', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-24T10:00:00.000Z'));
    const createdAt = new Date('2026-12-24T10:00:00.000Z').toISOString();

    render(<ReturnControl orderId={orderId} maxPenalty={100} returnCreatedAt={createdAt} />);
    act(() => {
      vi.advanceTimersByTime(RETURN_FORCE_CLOSE_MINUTES * 60_000);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Food not returned' }));

    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.change(screen.getByLabelText('Force close reason'), { target: { value: '  no  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Close return' }));

    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText('Reason is required to force-close')).toBeInTheDocument();
    expect(forceCloseReturn).not.toHaveBeenCalled();
  });

  it('shows the server error inline when confirm fails', async () => {
    vi.mocked(confirmFoodReturn).mockResolvedValueOnce({ success: false, error: 'Already returned' });
    render(<ReturnControl orderId={orderId} maxPenalty={100} />);

    fireEvent.click(screen.getByRole('button', { name: 'Confirm food returned' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Already returned');
  });
});
