/**
 * Business-scoped user ID: ISO country code, a period, then alphanumerics
 * (`CO.13491208655302741918`). Phone numbers never contain letters or a period.
 * Kept dependency-free so webhook, client and command code can share it.
 */
const BUSINESS_SCOPED_USER_ID = /^[A-Z]{2}\.(ENT\.)?[A-Za-z0-9]{1,128}$/;

export function isBusinessScopedUserId(value: string): boolean {
  return BUSINESS_SCOPED_USER_ID.test(value);
}
