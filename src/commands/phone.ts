import { isBusinessScopedUserId } from '../services/business-scoped-user-id.js';

/**
 * Customer key for Telegram command handlers: a phone (digits only) or a
 * WhatsApp business-scoped user ID kept verbatim. A BSUID must never be
 * digit-stripped: "CO.1349…" would become a phantom phone that matches nothing.
 */
export function normalizeCommandPhone(value: string | undefined): string | null {
  if (!value) return null;
  if (isBusinessScopedUserId(value)) return value;
  const phone = value.replace(/[^0-9]/g, '');
  return phone.length >= 8 ? phone : null;
}

/**
 * Same rule as `normalizeCommandPhone` without the length floor, for the
 * commands that historically accepted any digit run. Returns '' for no input.
 */
export function commandCustomerKey(value: string | undefined): string {
  if (!value) return '';
  if (isBusinessScopedUserId(value)) return value;
  return value.replace(/\D/g, '');
}
