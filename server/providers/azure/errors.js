// Maps Azure SDK / identity / network errors to AppErrors with messages that
// are safe to display. Upstream payloads are never forwarded verbatim.
import { AppError, ErrorCodes, authRequired, forbidden, isAppError } from '../../errors.js';

const AUTH_ERROR_NAMES = new Set([
  'AuthenticationRequiredError',
  'CredentialUnavailableError',
  'AuthenticationError',
  'AggregateAuthenticationError',
]);

const NETWORK_CODES = new Set(['ENOTFOUND', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENETUNREACH']);

const NETWORK_TEXT = /network_error|endpoints_resolution_error|endpoints? cannot be resolved|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|getaddrinfo|fetch failed|socket hang up|network request failed/i;

/** True for "could not reach Azure" failures — including ones MSAL wraps as auth errors. */
export function isNetworkError(err) {
  for (let e = err, depth = 0; e && depth < 4; e = e.cause, depth++) {
    if (isAppError(e)) return e.code === ErrorCodes.PROVIDER_UNAVAILABLE;
    if (NETWORK_CODES.has(e.code) || e.name === 'AbortError' && depth > 0) return true;
    if (NETWORK_TEXT.test(`${e.errorCode ?? ''} ${e.message ?? ''}`)) return true;
  }
  return false;
}

export function isAuthError(err) {
  if (!err) return false;
  if (isAppError(err)) return err.code === ErrorCodes.AUTH_REQUIRED;
  if (isNetworkError(err)) return false;
  if (AUTH_ERROR_NAMES.has(err.name)) return true;
  // MSAL surfaces expired/revoked refresh tokens as interaction_required etc.
  return /interaction_required|invalid_grant|login_required|consent_required|AADSTS50173|AADSTS700082/i.test(
    `${err.errorCode ?? ''} ${err.message ?? ''}`
  );
}

export function isTokenCachePersistenceError(err) {
  for (let e = err, depth = 0; e && depth < 4; e = e.cause, depth++) {
    if (e.name === 'PersistenceError' || /^(PersistenceError|.*persistence.*)$/i.test(e.errorCode ?? '')) return true;
    if (/system keyring|keychain|libsecret|DPAPI|Persistence (?:creation|verification)|Unable to (?:read from|write to) the/i.test(e.message ?? '')) return true;
  }
  return false;
}

/**
 * @param {unknown} err
 * @param {string} action human description, e.g. "reading from Key Vault"
 */
export function mapAzureError(err, action) {
  if (isAppError(err)) return err;
  if (isNetworkError(err)) {
    return new AppError(ErrorCodes.PROVIDER_UNAVAILABLE, `Could not reach Azure while ${action}. Check your internet connection.`, 503);
  }
  if (isTokenCachePersistenceError(err)) {
    return new AppError(
      ErrorCodes.PROVIDER_UNAVAILABLE,
      'The OS credential store (Keychain / keyring) could not be opened — it may be locked. Unlock it and try again.',
      503
    );
  }
  if (isAuthError(err)) {
    return authRequired('Your Azure sign-in has expired or is missing. Sign in again from the SecureVault dashboard.');
  }
  const status = err?.statusCode ?? err?.status;
  if (status === 401) {
    return authRequired('Azure rejected the sign-in. Sign in again from the SecureVault dashboard.');
  }
  if (status === 403) {
    return forbidden(
      `Access denied while ${action}. Your account needs the "Key Vault Secrets Officer" role on the vault ` +
        '(new role assignments can take a few minutes to apply).'
    );
  }
  if (err?.name === 'AbortError') {
    return new AppError(ErrorCodes.PROVIDER_UNAVAILABLE, `The request to Azure was interrupted while ${action}. Try again.`, 503);
  }
  const code = typeof err?.code === 'string' && /^[A-Za-z]+$/.test(err.code) ? ` (${err.code})` : '';
  return new AppError(ErrorCodes.PROVIDER_ERROR, `Azure returned an error while ${action}${code}.`, 502);
}
