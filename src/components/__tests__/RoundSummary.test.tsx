// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { RoundSummary } from '../RoundSummary';
import { makePlayer, makeTank } from '../../game/__tests__/helpers';
import type { Color, RoundResult } from '../../types/game';

function installDialogPrototypeMocks() {
  const originalShowModal = Object.getOwnPropertyDescriptor(
    HTMLDialogElement.prototype,
    'showModal',
  );
  const originalClose = Object.getOwnPropertyDescriptor(
    HTMLDialogElement.prototype,
    'close',
  );

  const showModal = vi.fn(function (this: HTMLDialogElement) {
    this.setAttribute('open', '');
  });
  const close = vi.fn(function (this: HTMLDialogElement) {
    this.removeAttribute('open');
  });

  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    writable: true,
    value: showModal,
  });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true,
    writable: true,
    value: close,
  });

  return {
    showModal,
    close,
    restore() {
      if (originalShowModal) {
        Object.defineProperty(HTMLDialogElement.prototype, 'showModal', originalShowModal);
      } else {
        delete (HTMLDialogElement.prototype as Partial<HTMLDialogElement>).showModal;
      }
      if (originalClose) {
        Object.defineProperty(HTMLDialogElement.prototype, 'close', originalClose);
      } else {
        delete (HTMLDialogElement.prototype as Partial<HTMLDialogElement>).close;
      }
    },
  };
}

// Mock react-i18next
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      if (options && options.name !== undefined) {
        return `${key} ${options.name}`;
      }
      if (options && options.round !== undefined) {
        return `${key} ${options.round}`;
      }
      if (options && options.alive !== undefined && options.total !== undefined) {
        return `${key} ${options.alive}/${options.total}`;
      }
      if (options && options.damage !== undefined) {
        return `${key} ${options.damage}`;
      }
      if (options && options.destroyed !== undefined) {
        return `${key} ${options.destroyed}`;
      }
      return key;
    },
  }),
}));

describe('RoundSummary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cleanup();
  });

  const onNextRoundMock = vi.fn();
  const onNewGameMock = vi.fn();

  const player1 = makePlayer({
    id: 'p1',
    name: 'Player One',
    money: 1200,
    tank: makeTank('t1', 0, 0, { isDead: false, color: '#ff0000' as Color })
  });

  const player2 = makePlayer({
    id: 'p2',
    name: 'Player Two',
    money: 900,
    tank: makeTank('t2', 0, 0, { isDead: true, color: '#00ff00' as Color })
  });

  const defaultProps = {
    round: 3,
    players: [player1, player2],
    result: {
      damageDealt: { p1: 150, p2: 50 },
      earningsByPlayer: { p1: 384, p2: 0 },
      terrainDestroyed: 400,
      survivors: ['p1']
    } as RoundResult,
    roundOutcome: {
      isDraw: false,
      winner: player1
    },
    onNextRound: onNextRoundMock,
    onNewGame: onNewGameMock,
  };

  it('renders the round summary title correctly', () => {
    render(<RoundSummary {...defaultProps} />);
    expect(screen.getByText('round_summary_title 3')).toBeDefined();
  });

  it('renders outcome text for a winner', () => {
    render(<RoundSummary {...defaultProps} />);
    expect(screen.getByText('outcome_winner Player One')).toBeDefined();
  });

  it('renders outcome text for a draw', () => {
    render(<RoundSummary {...defaultProps} roundOutcome={{ isDraw: true, winner: null }} />);
    expect(screen.getByText('outcome_draw')).toBeDefined();
  });

  it('renders default outcome text if no winner or draw', () => {
    render(<RoundSummary {...defaultProps} roundOutcome={null} />);
    expect(screen.getByText('outcome_round_ended')).toBeDefined();
  });

  it('renders damage and terrain destroyed', () => {
    render(<RoundSummary {...defaultProps} />);
    // Damage: 150 + 50 = 200
    expect(screen.getByText(/damage_inflicted 200/)).toBeDefined();
    expect(screen.getByText(/terrain_destroyed 400/)).toBeDefined();
  });

  it('handles null result', () => {
    render(<RoundSummary {...defaultProps} result={null} />);
    expect(screen.getByText(/damage_inflicted 0/)).toBeDefined();
    expect(screen.getByText(/terrain_destroyed 0/)).toBeDefined();
  });

  it('renders player stats sorted by round earnings without showing total balances', () => {
    render(<RoundSummary {...defaultProps} />);

    // Check survivors count text (1 alive, 2 total)
    expect(screen.getByText('round_survivors 1/2')).toBeDefined();

    // Check if player names are rendered
    expect(screen.getByText('Player One')).toBeDefined();

    // For eliminated player
    expect(screen.getByText('Player Twoko_indicator')).toBeDefined();

    expect(screen.getByText('+384$')).toBeDefined();
    expect(screen.getByText('+0$')).toBeDefined();
    expect(screen.queryByText('1200$')).toBeNull();
  });

  it('calls onNextRound when clicking next round button and there are enough players', () => {
    render(<RoundSummary {...defaultProps} />);
    const nextRoundBtn = screen.getByText('btn_go_to_shop');
    fireEvent.click(nextRoundBtn);
    expect(onNextRoundMock).toHaveBeenCalledTimes(1);
    expect(nextRoundBtn.getAttribute('disabled')).toBeNull();
  });

  it('calls onNewGame when clicking new game button', () => {
    render(<RoundSummary {...defaultProps} />);
    const newGameBtn = screen.getByText('btn_return_to_menu');
    fireEvent.click(newGameBtn);
    expect(onNewGameMock).toHaveBeenCalledTimes(1);
  });

  it('disables next round button if less than 2 players', () => {
    render(<RoundSummary {...defaultProps} players={[player1]} />);
    const nextRoundBtn = screen.getByText('btn_go_to_shop');

    // Use HTML button's disabled property through getAttribute for more reliable assertion
    expect(nextRoundBtn.getAttribute('disabled')).not.toBeNull();

    // Click should be ignored natively if it is a <button disabled> but react-testing-library might still fire
    // unless we check disabled attribute
  });

  it('renders balance and next round button when freeWeapons is enabled', () => {
    render(<RoundSummary {...defaultProps} freeWeapons={true} />);
    expect(screen.getByText('btn_next_round')).toBeDefined();
    expect(screen.queryByText('btn_go_to_shop')).toBeNull();
    expect(screen.getByText(/round_survivors_free_weapons/)).toBeDefined();
    expect(screen.getAllByText(/round_summary_balance/)).toHaveLength(2);
  });

  it('renders a native <dialog> named by its h2 heading without redundant ARIA attributes', () => {
    render(<RoundSummary {...defaultProps} />);
    const dialog = screen.getByRole('dialog', { name: 'round_summary_title 3' });
    const heading = screen.getByRole('heading', { level: 2, name: 'round_summary_title 3' });

    expect(dialog.tagName).toBe('DIALOG');
    expect(dialog.getAttribute('role')).toBeNull();
    expect(dialog.getAttribute('aria-modal')).toBeNull();
    expect(dialog.getAttribute('aria-labelledby')).toBe(heading.id);
  });

  it('opens with showModal on mount, reopens on unexpected close, and closes on unmount', () => {
    const mocks = installDialogPrototypeMocks();
    try {
      const { unmount } = render(<RoundSummary {...defaultProps} />);
      const dialog = screen.getByRole('dialog', { name: 'round_summary_title 3' }) as HTMLDialogElement;

      expect(mocks.showModal).toHaveBeenCalledTimes(1);
      expect(dialog.hasAttribute('open')).toBe(true);

      dialog.removeAttribute('open');
      fireEvent(dialog, new Event('close'));
      expect(mocks.showModal).toHaveBeenCalledTimes(2);
      expect(dialog.hasAttribute('open')).toBe(true);

      unmount();
      expect(mocks.close).toHaveBeenCalledTimes(1);
    } finally {
      mocks.restore();
    }
  });

  it('focuses the primary continue button initially when >= 2 players', () => {
    render(<RoundSummary {...defaultProps} />);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'btn_go_to_shop' }));
  });

  it('focuses the return to menu button initially when fewer than 2 players', () => {
    render(<RoundSummary {...defaultProps} players={[player1]} />);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'btn_return_to_menu' }));
  });

  it('never focuses a disabled continue button and moves focus when online readiness changes', () => {
    const baseReadiness = { roundNumber: 3, readyCount: 1, humanCount: 2, preparationFailed: false };
    const { rerender } = render(
      <RoundSummary {...defaultProps} freeWeapons={true} onlineReadiness={null} />,
    );
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'btn_return_to_menu' }));

    rerender(
      <RoundSummary
        {...defaultProps}
        freeWeapons={true}
        onlineReadiness={{ ...baseReadiness, status: 'confirmed' }}
      />,
    );
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'btn_return_to_menu' }));

    rerender(
      <RoundSummary
        {...defaultProps}
        freeWeapons={true}
        onlineReadiness={{ ...baseReadiness, status: 'ready' }}
      />,
    );
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'btn_next_round' }));

    rerender(
      <RoundSummary
        {...defaultProps}
        freeWeapons={true}
        onlineReadiness={{ ...baseReadiness, status: 'confirmed', preparationFailed: true }}
      />,
    );
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'btn_retry' }));
  });

  it.each([
    ['CONFIRMATION', 'ready', 'free_round_confirmation_write_failed', 1],
    ['TRANSITION', 'confirmed', 'free_round_transition_write_failed', 2],
  ] as const)('announces a %s write failure and offers a single retry', (writeFailure, status, errorKey, readyCount) => {
    const readiness = { roundNumber: 3, readyCount, humanCount: 2, preparationFailed: false, writeFailure };
    const { rerender } = render(
      <RoundSummary {...defaultProps} freeWeapons onlineReadiness={{ ...readiness, status }} />,
    );
    const retry = screen.getByRole('button', { name: 'btn_retry' });
    expect(screen.getByRole('alert').textContent).toBe(errorKey);
    expect(document.activeElement).toBe(retry);
    expect(screen.getByRole('button', { name: 'btn_next_round' }).hasAttribute('disabled')).toBe(true);
    fireEvent.click(retry);
    expect(onNextRoundMock).toHaveBeenCalledTimes(1);

    rerender(<RoundSummary {...defaultProps} freeWeapons onlineReadiness={{ ...readiness, status: 'pending' }} />);
    expect(retry.hasAttribute('disabled')).toBe(true);
    expect(document.activeElement).toBe(screen.getByRole('dialog', { name: 'round_summary_title 3' }));
    expect(document.activeElement).not.toBe(screen.getByRole('button', { name: 'btn_return_to_menu' }));
    expect(screen.getByRole('status').textContent).toContain('free_round_retry_pending');
    fireEvent.click(retry);
    expect(onNextRoundMock).toHaveBeenCalledTimes(1);
  });

  it('intercepts cancel event and triggers onNextRound only when canContinue is true', () => {
    const { rerender } = render(<RoundSummary {...defaultProps} />);
    const dialog = screen.getByRole('dialog', { name: 'round_summary_title 3' });

    const cancelEvent = new Event('cancel', { cancelable: true });
    fireEvent(dialog, cancelEvent);
    expect(cancelEvent.defaultPrevented).toBe(true);
    expect(onNextRoundMock).toHaveBeenCalledTimes(1);

    rerender(<RoundSummary {...defaultProps} players={[player1]} />);
    const blockedCancelEvent = new Event('cancel', { cancelable: true });
    fireEvent(dialog, blockedCancelEvent);
    expect(blockedCancelEvent.defaultPrevented).toBe(true);
    expect(onNextRoundMock).toHaveBeenCalledTimes(1);
  });

  it('uses fluid modal and button classes without fixed 420px or 260px inline minWidth (#445)', () => {
    render(<RoundSummary {...defaultProps} />);
    const dialog = screen.getByRole('dialog', { name: 'round_summary_title 3' }) as HTMLDialogElement;
    const primaryBtn = screen.getByRole('button', { name: 'btn_go_to_shop' });

    expect(dialog.classList.contains('retro-modal-summary')).toBe(true);
    expect(dialog.style.minWidth).toBe('');
    expect(primaryBtn.classList.contains('round-summary-next-btn')).toBe(true);
    expect(primaryBtn.style.minWidth).toBe('');
  });

  it('uses a semantic list with decorative swatches and accessible contrast for low-contrast winner colors', () => {
    const blueWinner = makePlayer({
      id: 'p-blue',
      name: 'Blue Leader',
      money: 500,
      tank: makeTank('tb', 0, 0, { isDead: false, color: '#5555FF' }),
    });
    render(
      <RoundSummary
        {...defaultProps}
        players={[blueWinner, player2]}
        roundOutcome={{ isDraw: false, winner: blueWinner }}
      />
    );
    const list = screen.getByRole('list');
    expect(list.tagName).toBe('UL');
    expect(list.classList.contains('round-summary-list')).toBe(true);
    expect(document.querySelectorAll('.round-summary-row [aria-hidden="true"]').length).toBe(2);
    expect(screen.getByText('outcome_winner Blue Leader').style.color).toBe('rgb(127, 127, 255)');
    expect(screen.getByText('Blue Leader').style.color).toBe('rgb(127, 127, 255)');
  });

  it.each([
    ["#5555FF", "rgb(127, 127, 255)"],
    ["#B300FF", "rgb(204, 102, 255)"],
  ] as const)('keeps the name and KO indicator opaque for eliminated tanks of color %s', (color, accessibleColor) => {
    const eliminated = makePlayer({
      id: 'p-ko',
      name: 'Eliminated Player',
      tank: makeTank('tank-ko', 0, 0, { isDead: true, color }),
    });
    render(<RoundSummary {...defaultProps} players={[eliminated, player2]} />);

    const label = screen.getByText('Eliminated Playerko_indicator');
    const row = label.closest('li');
    expect(row?.style.opacity).toBe('');
    expect(label.style.opacity).toBe('');
    expect(label.style.color).toBe(accessibleColor);
    expect(row?.querySelector<HTMLElement>('[aria-hidden="true"]')?.style.opacity).toBe('0.55');
  });
});
