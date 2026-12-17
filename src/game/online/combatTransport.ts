export const MAX_COMBAT_MESSAGE_BYTES = 64 * 1024;
// WebSocket text is delivered to the client as a string measured in UTF-16 code units.
export const MAX_COMBAT_TEXT_MESSAGE_LENGTH = 256 * 1024;

// Stateless encoder shared by every size check on the combat transport path.
const utf8Encoder = new TextEncoder();

export function utf8Bytes(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

export function encodedCombatBytes(value: unknown): number {
  return utf8Bytes(JSON.stringify(value));
}
