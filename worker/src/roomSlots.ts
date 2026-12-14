/** Both creation endpoints validate the seat shape before resolving colors as a group. */
export function isRequestedRoomSlot(value: unknown): value is {
  type: 'human' | 'ai';
  aiProfile?: string;
  color?: unknown;
} {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return 'type' in value && (value.type === 'human' || value.type === 'ai')
    && (!('aiProfile' in value) || value.aiProfile === undefined || typeof value.aiProfile === 'string');
}
