import type { AdvisorRequestMessage, AdvisorResultMessage, AdvisorSettleMessage } from '../../src/game/online/protocol';

type Consultation = Pick<AdvisorResultMessage, 'roundNumber' | 'turnId' | 'requestId' | 'status'>;

export interface AdvisorAccount {
  tokens: number;
  purchasedThisVisit: number;
  nextRequestNumber: number;
  last: Consultation | null;
}

export function createAdvisorAccount(initialTokens: number): AdvisorAccount {
  return { tokens: initialTokens, purchasedThisVisit: 0, nextRequestNumber: 1, last: null };
}

/** Called in the same storage transaction as the event that ends the consultation. */
export function refundPendingAdvice(account: AdvisorAccount | undefined): boolean {
  if (account?.last?.status !== 'AUTHORIZED') return false;
  account.tokens++;
  account.last.status = 'REFUNDED';
  return true;
}

/** The monotonically increasing nonce rejects old retries without keeping an unbounded history. */
export function processAdvisorMessage(
  account: AdvisorAccount | undefined,
  message: AdvisorRequestMessage | AdvisorSettleMessage,
  isCurrentTurn: boolean,
): { changed: boolean; result: AdvisorResultMessage } {
  const { roundNumber, turnId, requestId } = message;
  const identity = { roundNumber, turnId, requestId };
  let status: AdvisorResultMessage['status'] = 'REJECTED';
  let changed = false;
  if (account) {
    const last = account.last;
    if (last && last.requestId === requestId && last.roundNumber === roundNumber && last.turnId === turnId) {
      if (last.status === 'AUTHORIZED' && message.type === 'ADVISOR_SETTLE') {
        if (message.applied && isCurrentTurn) last.status = 'CONFIRMED';
        else refundPendingAdvice(account);
        changed = true;
      }
      status = last.status;
    } else if (message.type === 'ADVISOR_REQUEST' && isCurrentTurn && last?.status !== 'AUTHORIZED' &&
        requestId === account.nextRequestNumber && Number.isSafeInteger(requestId + 1)) {
      if (account.tokens > 0) {
        account.tokens--;
        status = 'AUTHORIZED';
      }
      account.last = { ...identity, status };
      account.nextRequestNumber++;
      changed = true;
    }
  }
  return { changed, result: { type: 'ADVISOR_RESULT', ...identity, status, tokens: account?.tokens ?? 0 } };
}
