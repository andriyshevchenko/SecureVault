// Typed application errors. Every error that reaches the HTTP layer or the CLI
// carries a stable machine-readable `code` (the dashboard switches on it) and a
// message that is safe to show to the user — never a secret value, token or
// raw upstream payload.

export class AppError extends Error {
  constructor(code, message, status = 500, details = undefined) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = status;
    if (details !== undefined) this.details = details;
  }
}

export const ErrorCodes = Object.freeze({
  VALIDATION: 'VALIDATION',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  NOT_CONFIGURED: 'NOT_CONFIGURED',
  AUTH_REQUIRED: 'AUTH_REQUIRED',
  FORBIDDEN: 'FORBIDDEN',
  PROVIDER_UNAVAILABLE: 'PROVIDER_UNAVAILABLE',
  PROVIDER_ERROR: 'PROVIDER_ERROR',
  BUSY: 'BUSY',
  BAD_REQUEST: 'BAD_REQUEST',
});

export const validation = (message, details) => new AppError(ErrorCodes.VALIDATION, message, 400, details);
export const notFound = (message) => new AppError(ErrorCodes.NOT_FOUND, message, 404);
export const conflict = (message) => new AppError(ErrorCodes.CONFLICT, message, 409);
export const notConfigured = (message = 'SecureVault is not connected to a secret provider yet. Open the dashboard to finish setup.') =>
  new AppError(ErrorCodes.NOT_CONFIGURED, message, 503);
export const authRequired = (message = 'Sign-in to Azure is required. Open the SecureVault dashboard and sign in.') =>
  new AppError(ErrorCodes.AUTH_REQUIRED, message, 401);
export const forbidden = (message) => new AppError(ErrorCodes.FORBIDDEN, message, 403);
export const busy = (message) => new AppError(ErrorCodes.BUSY, message, 409);

export function isAppError(err) {
  return err instanceof AppError;
}
