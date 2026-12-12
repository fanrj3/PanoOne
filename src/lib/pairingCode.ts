/** New controllers display a short, numeric code that is easy to read aloud. */
export const PAIRING_CODE_LENGTH = 6;

/** True when a value is a complete new-format pairing code. */
export function isSixDigitPairingCode(value: string): boolean {
  return /^\d{6}$/.test(value.trim());
}

/**
 * Generate a cryptographically secure six-digit pairing code.
 *
 * Bytes >= 250 are discarded before taking the remainder so each decimal
 * digit has the same probability.  Keeping the value as a string preserves
 * leading zeroes (for example, "004271").
 */
export function generatePairingCode(): string {
  const digits: string[] = [];
  const bytes = new Uint8Array(32);
  while (digits.length < PAIRING_CODE_LENGTH) {
    crypto.getRandomValues(bytes);
    for (const byte of bytes) {
      if (byte >= 250) continue;
      digits.push(String(byte % 10));
      if (digits.length === PAIRING_CODE_LENGTH) break;
    }
  }
  return digits.join("");
}
