// Minimal Azure Resource Manager REST client. We only need a handful of calls,
// so plain fetch keeps the dependency (and supply-chain) footprint small.
import { AppError, ErrorCodes, forbidden } from '../../errors.js';
import { ARM_SCOPE } from './auth.js';
import { mapAzureError } from './errors.js';

export const ARM_ENDPOINT = 'https://management.azure.com';
const MAX_RETRIES = 4;

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class ArmError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'ArmError';
    this.statusCode = status;
    this.code = code;
  }
}

export class ArmClient {
  /**
   * @param {{ getToken: (scope: string, opts?: {tenantId?: string}) => Promise<{token: string}>, fetchImpl?: typeof fetch, sleep?: (ms:number)=>Promise<void>, endpoint?: string }} options
   */
  constructor({ getToken, fetchImpl = globalThis.fetch, sleep = defaultSleep, endpoint = ARM_ENDPOINT }) {
    this.getToken = getToken;
    this.fetch = fetchImpl;
    this.sleep = sleep;
    this.endpoint = endpoint;
  }

  async request(method, pathOrUrl, { apiVersion, body, tenantId, query } = {}) {
    const url = new URL(pathOrUrl.startsWith('http') ? pathOrUrl : this.endpoint + pathOrUrl);
    if (apiVersion && !url.searchParams.has('api-version')) url.searchParams.set('api-version', apiVersion);
    for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, v);
    if (url.origin !== new URL(this.endpoint).origin) throw new Error('Refusing to call a non-ARM endpoint');

    for (let attempt = 0; ; attempt++) {
      const { token } = await this.getToken(ARM_SCOPE, tenantId ? { tenantId } : undefined);
      let res;
      try {
        res = await this.fetch(url, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
      } catch (err) {
        if (attempt < MAX_RETRIES) {
          await this.sleep(1000 * 2 ** attempt);
          continue;
        }
        throw mapAzureError(err, 'calling Azure Resource Manager');
      }

      if ((res.status === 429 || res.status >= 500) && attempt < MAX_RETRIES) {
        const retryAfter = Number(res.headers.get('retry-after'));
        await this.sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 30) * 1000 : 1000 * 2 ** attempt);
        continue;
      }

      const text = await res.text();
      let json = null;
      if (text) {
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
      }
      if (!res.ok) {
        const code = json?.error?.code ?? `HTTP${res.status}`;
        throw new ArmError(res.status, code, json?.error?.message ?? `ARM request failed with HTTP ${res.status}`);
      }
      return { status: res.status, body: json, headers: res.headers };
    }
  }

  /** Collects `value` across pages. `options.method` applies to the first request only (e.g. POST list actions). */
  async list(path, options = {}) {
    const { method = 'GET', ...rest } = options;
    const items = [];
    let next = path;
    let first = true;
    while (next) {
      const { body } = await this.request(first ? method : 'GET', next, first ? rest : { tenantId: rest.tenantId });
      first = false;
      items.push(...(body?.value ?? []));
      next = body?.nextLink ?? null;
    }
    return items;
  }
}

/** Converts ARM failures into user-facing AppErrors. */
export function mapArmError(err, action) {
  if (err instanceof ArmError) {
    if (err.statusCode === 401) return mapAzureError({ statusCode: 401 }, action);
    if (err.statusCode === 403 || err.code === 'AuthorizationFailed') {
      return forbidden(`Your account is not allowed to ${action}. ${err.code === 'AuthorizationFailed' ? '' : `(${err.code})`}`.trim());
    }
    if (err.code === 'SubscriptionNotFound' || err.code === 'InvalidSubscriptionId') {
      return new AppError(ErrorCodes.VALIDATION, 'The subscription was not found or you do not have access to it.', 400);
    }
    if (err.code === 'ReadOnlyDisabledSubscription' || err.code === 'SubscriptionNotRegistered' || err.code === 'DisallowedOperation') {
      return new AppError(ErrorCodes.VALIDATION, `The subscription cannot be used (${err.code}). Make sure it is active.`, 400);
    }
    if (err.code === 'RequestDisallowedByPolicy') {
      return new AppError(ErrorCodes.FORBIDDEN, `An Azure Policy in your subscription blocked the request to ${action}.`, 403);
    }
    return new AppError(ErrorCodes.PROVIDER_ERROR, `Azure could not ${action} (${err.code}).`, 502);
  }
  return mapAzureError(err, action);
}
