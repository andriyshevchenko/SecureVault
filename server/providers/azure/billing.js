// Creating a dedicated Azure subscription for SecureVault, plus a monthly
// budget with email alerts — so the user never has to open the Azure portal.
//
// Azure only allows creating subscriptions programmatically for billing
// accounts under a Microsoft Customer Agreement (MCA — also used by many
// individual pay-as-you-go accounts), an Enterprise Agreement or a Partner
// Agreement. Older individual accounts (Microsoft Online Services Program)
// cannot; for those the dashboard falls back to choosing an existing
// subscription.
import { createHash } from 'crypto';
import { AppError, ErrorCodes, validation } from '../../errors.js';
import { ArmError, mapArmError } from './arm.js';

export const BILLING_API = '2020-05-01';
export const ALIAS_API = '2021-10-01';
export const BUDGET_API = '2024-08-01';
export const SUBSCRIPTION_API = '2022-12-01';
export const BUDGET_NAME = 'securevault-monthly';

/** Alert thresholds (percent of the monthly budget). At most 5 per budget. */
export const BUDGET_ALERTS = Object.freeze([
  { key: 'actual_50', threshold: 50, thresholdType: 'Actual' },
  { key: 'actual_80', threshold: 80, thresholdType: 'Actual' },
  { key: 'actual_100', threshold: 100, thresholdType: 'Actual' },
  { key: 'forecast_100', threshold: 100, thresholdType: 'Forecasted' },
]);

const SUBSCRIPTION_NAME = /^[^<>;|]{1,64}$/;
const EMAIL = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]{2,}$/;
const BILLING_SCOPE = /^\/providers\/Microsoft\.Billing\/billingAccounts\/[^/?#]+(\/(billingProfiles|enrollmentAccounts|customers)\/[^/?#]+(\/invoiceSections\/[^/?#]+)?)?$/i;
const MAX_BUDGET = 1_000_000;

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ input

export function validateNewSubscription(input) {
  const displayName = typeof input?.displayName === 'string' ? input.displayName.trim() : '';
  if (!SUBSCRIPTION_NAME.test(displayName)) throw validation('Subscription name must be 1-64 characters, without < > ; |');
  const billingScope = typeof input?.billingScope === 'string' ? input.billingScope : '';
  if (!BILLING_SCOPE.test(billingScope)) throw validation('Choose a billing account for the new subscription');
  return { displayName, billingScope };
}

export function validateBudget(input) {
  if (input === undefined || input === null) return null;
  const amount = Number(input.amount);
  if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_BUDGET) {
    throw validation(`Monthly budget must be a number between 1 and ${MAX_BUDGET}`);
  }
  const raw = Array.isArray(input.emails) ? input.emails : String(input.emails ?? '').split(/[,;\s]+/);
  const emails = [...new Set(raw.map((e) => String(e).trim()).filter(Boolean))];
  if (emails.length === 0) throw validation('Enter at least one email address for budget alerts');
  if (emails.length > 5) throw validation('Azure allows at most 5 email addresses per budget');
  const bad = emails.find((e) => !EMAIL.test(e));
  if (bad) throw validation(`Not a valid email address: ${bad}`);
  const currency = typeof input.currency === 'string' && /^[A-Z]{3}$/.test(input.currency) ? input.currency : null;
  return { amount: Math.round(amount * 100) / 100, emails, ...(currency ? { currency } : {}) };
}

/** "5 EUR" or just "5" when the currency is unknown. */
export function formatBudget(budget) {
  return budget.currency ? `${budget.amount} ${budget.currency}` : String(budget.amount);
}

/** Best email to pre-fill for alerts, from the ARM token claims. */
export function emailFromClaims(claims = {}) {
  const candidates = [claims.email, claims.upn, claims.unique_name, claims.preferred_username]
    .filter((v) => typeof v === 'string')
    // Personal Microsoft accounts appear as "live.com#user@outlook.com".
    .map((v) => v.replace(/^[a-z.]+#/i, ''));
  return candidates.find((v) => EMAIL.test(v) && !/#EXT#/i.test(v)) ?? '';
}

// ------------------------------------------------------------- discovery

async function listCreatableScopes(arm, account, tenantId) {
  const accountId = account.id ?? `/providers/Microsoft.Billing/billingAccounts/${account.name}`;
  // Preferred: Azure filters to the invoice sections where you may create subscriptions.
  try {
    const sections = await arm.list(`${accountId}/listInvoiceSectionsWithCreateSubscriptionPermission`, {
      method: 'POST',
      apiVersion: BILLING_API,
      tenantId,
    });
    return sections
      .filter((s) => s.invoiceSectionId)
      .map((s) => ({
        billingScope: s.invoiceSectionId,
        label: [s.billingProfileDisplayName, s.invoiceSectionDisplayName].filter(Boolean).join(' · ') || account.properties?.displayName,
        currency: s.billingProfileCurrency ?? null,
        accountName: account.properties?.displayName ?? '',
      }));
  } catch (err) {
    if (!(err instanceof ArmError) || ![400, 404, 405].includes(err.statusCode)) throw err;
  }
  // Fallback: walk billing profiles → invoice sections.
  const profiles = await arm.list(`${accountId}/billingProfiles`, { apiVersion: BILLING_API, tenantId });
  const scopes = [];
  for (const profile of profiles) {
    if (profile.properties?.status && profile.properties.status !== 'Active') continue;
    const sections = await arm.list(`${profile.id}/invoiceSections`, { apiVersion: BILLING_API, tenantId });
    for (const section of sections) {
      if (section.properties?.state && section.properties.state !== 'Active') continue;
      scopes.push({
        billingScope: section.id,
        label: [profile.properties?.displayName, section.properties?.displayName].filter(Boolean).join(' · '),
        currency: profile.properties?.currency ?? null,
        accountName: account.properties?.displayName ?? '',
      });
    }
  }
  return scopes;
}

/**
 * Can this user create a subscription from SecureVault?
 * @returns {Promise<{ canCreate: boolean, reason: 'ok'|'individual-legacy'|'no-billing-access'|'no-permission', scopes: Array<{billingScope:string,label:string,currency:string|null,accountName:string}> }>}
 */
export async function getSubscriptionCreationOptions(arm, { tenantId } = {}) {
  let accounts;
  try {
    accounts = await arm.list('/providers/Microsoft.Billing/billingAccounts', { apiVersion: BILLING_API, tenantId });
  } catch (err) {
    if (err instanceof ArmError && [401, 403, 404].includes(err.statusCode)) {
      return { canCreate: false, reason: 'no-billing-access', scopes: [] };
    }
    throw mapArmError(err, 'read your billing accounts');
  }
  const mca = accounts.filter(
    (a) => a.properties?.agreementType === 'MicrosoftCustomerAgreement' && (a.properties?.accountStatus ?? 'Active') === 'Active'
  );
  if (mca.length === 0) {
    const legacy = accounts.some((a) => a.properties?.agreementType === 'MicrosoftOnlineServicesProgram');
    return { canCreate: false, reason: legacy ? 'individual-legacy' : 'no-billing-access', scopes: [] };
  }
  const scopes = [];
  for (const account of mca) {
    try {
      scopes.push(...(await listCreatableScopes(arm, account, tenantId)));
    } catch (err) {
      if (!(err instanceof ArmError && [401, 403].includes(err.statusCode))) throw mapArmError(err, 'read your billing profiles');
    }
  }
  const unique = [...new Map(scopes.map((s) => [s.billingScope.toLowerCase(), s])).values()];
  return { canCreate: unique.length > 0, reason: unique.length > 0 ? 'ok' : 'no-permission', scopes: unique };
}

// -------------------------------------------------------------- creation

/**
 * Same user + billing scope + name → same alias → same subscription, so a
 * retry after a timeout never creates a second subscription.
 */
export function aliasNameFor({ principalId, billingScope, displayName }) {
  const hash = createHash('sha256').update(`${principalId}|${billingScope.toLowerCase()}|${displayName}`).digest('hex');
  return `securevault-${hash.slice(0, 24)}`;
}

function mapCreationError(err) {
  if (err instanceof ArmError) {
    const known = {
      SubscriptionCreationLimitReached: 'You have reached the maximum number of subscriptions for this billing account. Choose an existing subscription instead.',
      SubscriptionQuotaExceeded: 'You have reached the maximum number of subscriptions for this billing account. Choose an existing subscription instead.',
      BillingAccountInactive: 'This billing account is not active. Check your payment method in the Azure portal.',
      InvalidBillingScope: 'This billing account cannot be used to create subscriptions.',
      PaymentInstrumentRequired: 'A payment method is required on this billing account before a subscription can be created.',
    };
    if (known[err.code]) return new AppError(ErrorCodes.VALIDATION, known[err.code], 400);
    if (err.statusCode === 403 || err.code === 'AuthorizationFailed') {
      return new AppError(ErrorCodes.FORBIDDEN, 'Your account is not allowed to create subscriptions on this billing account.', 403);
    }
  }
  return mapArmError(err, 'create the subscription');
}

/**
 * Creates (or, on retry, finds) the subscription and waits until it exists.
 * @returns {Promise<{ subscriptionId: string, tenantId: string, displayName: string, created: boolean }>}
 */
export async function createSubscription(arm, { billingScope, displayName, principalId, homeTenantId, sleep = defaultSleep, timeoutMs = 10 * 60_000, now = Date.now }) {
  const alias = aliasNameFor({ principalId, billingScope, displayName });
  const path = `/providers/Microsoft.Subscription/aliases/${alias}`;

  let created = false;
  let body;
  try {
    ({ body } = await arm.request('GET', path, { apiVersion: ALIAS_API, tenantId: homeTenantId }));
  } catch (err) {
    if (!(err instanceof ArmError && err.statusCode === 404)) throw mapCreationError(err);
  }
  if (!body?.properties?.subscriptionId || body?.properties?.provisioningState === 'Failed') {
    try {
      ({ body } = await arm.request('PUT', path, {
        apiVersion: ALIAS_API,
        tenantId: homeTenantId,
        body: { properties: { displayName, billingScope, workload: 'Production' } },
      }));
      created = true;
    } catch (err) {
      throw mapCreationError(err);
    }
  }

  const deadline = now() + timeoutMs;
  while (body?.properties?.provisioningState !== 'Succeeded') {
    const state = body?.properties?.provisioningState;
    if (state === 'Failed' || state === 'Canceled') {
      throw new AppError(ErrorCodes.PROVIDER_ERROR, 'Azure could not create the subscription. Try again, or choose an existing subscription.', 502);
    }
    if (now() > deadline) {
      throw new AppError(ErrorCodes.PROVIDER_ERROR, 'Creating the subscription is taking longer than usual. Press "Try again" in a few minutes — it will be picked up, not created twice.', 504);
    }
    await sleep(5000);
    try {
      ({ body } = await arm.request('GET', path, { apiVersion: ALIAS_API, tenantId: homeTenantId }));
    } catch (err) {
      throw mapCreationError(err);
    }
  }

  const subscriptionId = body.properties.subscriptionId;
  // The subscription can take a moment to appear; it may also have been
  // cancelled since an earlier run with the same name.
  for (;;) {
    try {
      const { body: sub } = await arm.request('GET', `/subscriptions/${subscriptionId}`, { apiVersion: SUBSCRIPTION_API, tenantId: homeTenantId });
      if (sub?.state && sub.state !== 'Enabled') {
        throw new AppError(
          ErrorCodes.VALIDATION,
          `A subscription "${displayName}" created earlier is ${sub.state.toLowerCase()}. Choose a different name to create a new one.`,
          400
        );
      }
      return { subscriptionId, tenantId: sub?.tenantId ?? homeTenantId, displayName, created };
    } catch (err) {
      if (err instanceof AppError) throw err;
      const transient = err instanceof ArmError && [401, 403, 404].includes(err.statusCode);
      if (!transient || now() > deadline) throw mapCreationError(err);
      await sleep(5000);
    }
  }
}

/** Waits until the creator's Owner role on a brand-new subscription is effective. */
export async function waitForSubscriptionAccess(check, { sleep = defaultSleep, timeoutMs = 10 * 60_000, now = Date.now } = {}) {
  const deadline = now() + timeoutMs;
  let delay = 5000;
  for (;;) {
    let ready = false;
    try {
      ready = await check();
    } catch (err) {
      const transient = (err instanceof ArmError && [401, 403, 404].includes(err.statusCode)) || err?.code === ErrorCodes.FORBIDDEN;
      if (!transient) throw err;
    }
    if (ready) return;
    if (now() + delay > deadline) {
      throw new AppError(
        ErrorCodes.PROVIDER_ERROR,
        'The new subscription exists, but your access to it is not active yet. Press "Try again" in a few minutes — the same subscription will be used.',
        504
      );
    }
    await sleep(delay);
    delay = Math.min(delay * 1.5, 30_000);
  }
}

// ---------------------------------------------------------------- budget

export function firstDayOfMonthUtc(date = new Date()) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)).toISOString().replace('.000Z', 'Z');
}

export function budgetBody({ amount, emails }, { now = new Date(), eTag } = {}) {
  const notifications = {};
  for (const a of BUDGET_ALERTS) {
    notifications[a.key] = {
      enabled: true,
      operator: 'GreaterThan',
      threshold: a.threshold,
      thresholdType: a.thresholdType,
      contactEmails: emails,
      locale: 'en-us',
    };
  }
  return {
    ...(eTag ? { eTag } : {}),
    properties: {
      category: 'Cost',
      amount,
      timeGrain: 'Monthly',
      timePeriod: { startDate: firstDayOfMonthUtc(now) },
      notifications,
    },
  };
}

/**
 * Creates or updates SecureVault's monthly budget with email alerts.
 * Budgets only send emails — they never stop resources or spending.
 */
export async function ensureBudget(arm, { subscriptionId, tenantId, budget, sleep = defaultSleep, attempts = 5, now = () => new Date() }) {
  const path = `/subscriptions/${subscriptionId}/providers/Microsoft.Consumption/budgets/${BUDGET_NAME}`;
  let lastError;
  for (let i = 0; i < attempts; i++) {
    try {
      let eTag;
      try {
        const { body } = await arm.request('GET', path, { apiVersion: BUDGET_API, tenantId });
        eTag = body?.eTag;
      } catch (err) {
        if (!(err instanceof ArmError && err.statusCode === 404)) throw err;
      }
      await arm.request('PUT', path, { apiVersion: BUDGET_API, tenantId, body: budgetBody(budget, { now: now(), eTag }) });
      return;
    } catch (err) {
      lastError = err;
      // New subscriptions are often not ready for Cost Management yet.
      const transient = err instanceof ArmError && (err.statusCode >= 500 || [400, 403, 404, 409, 412].includes(err.statusCode));
      if (!transient || i === attempts - 1) break;
      await sleep(10_000 * (i + 1));
    }
  }
  throw mapArmError(lastError, 'set the monthly budget');
}
