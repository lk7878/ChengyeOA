import { SecurityError } from './security-errors';
import { WEAK_PASSWORDS } from './weak-passwords';

const USERNAME_PATTERN = /^[a-z0-9._-]{3,64}$/;

export function normalizeUsername(value: string): string {
  return value.trim().toLowerCase();
}

export function validateUsername(value: string): void {
  if (!USERNAME_PATTERN.test(normalizeUsername(value))) {
    throw new SecurityError('USERNAME_INVALID');
  }
}

const COMMON_PASSWORD = /^(?:password|passw0rd|qwerty(?:uiop)?|admin(?:istrator)?|letmein|welcome|abc123|iloveyou|changeme)[\d!@#$%^&*._-]*$/u;

export function validateTemporaryPassword(value: string, username: string): void {
  if (value.length > 128 || Array.from(value).length < 6 || value !== value.trim() || containsControlCharacter(value)) {
    throw new SecurityError('PASSWORD_INVALID');
  }
  // Normalize only for weak-password checks. The password itself is never rewritten.
  const folded = value.normalize('NFKC').toLowerCase();
  if (folded === normalizeUsername(username) || WEAK_PASSWORDS.has(folded) || COMMON_PASSWORD.test(folded)
    || /^(.)\1+$/u.test(folded) || '01234567890123456789'.includes(folded)
    || '98765432109876543210'.includes(folded)) {
    throw new SecurityError('PASSWORD_INVALID');
  }
}

export function validatePasswordLength(length: number, administrator: boolean): void {
  if (length < (administrator ? 12 : 10) || length > 128) {
    throw new SecurityError('PASSWORD_INVALID');
  }
}

export function validatePassword(value: string, username: string, administrator = false): void {
  validateTemporaryPassword(value, username);
  validatePasswordLength(Array.from(value).length, administrator);
}

function containsControlCharacter(value: string): boolean {
  return Array.from(value).some(character => {
    const code = character.charCodeAt(0);
    return code <= 0x1f || code === 0x7f;
  });
}
