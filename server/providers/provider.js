// The secret-provider contract.
//
// SecureVault keeps NOTHING sensitive on the local machine. Everything —
// secret values, secret metadata (title, notes, ...) and profiles — lives in
// a remote provider. A provider is a small, storage-shaped interface so new
// backends (AWS Secrets Manager, GCP Secret Manager, HashiCorp Vault, ...)
// can be added without touching business logic, which lives in VaultService.
//
// Two kinds of objects are stored:
//   * secret values  — opaque strings, only ever read by `securevault run`
//                      (and by migration to verify a transfer);
//   * documents      — small JSON objects in a named collection
//                      ('secret-meta' or 'profile').
//
// Implementations must:
//   * return `null` from getSecretValue / getDocument for a missing object;
//   * never resurrect a deleted object: writing to a name that is still
//     reserved by a deleted object must fail with AppError code CONFLICT;
//   * make delete* idempotent (deleting a missing object is not an error);
//   * throw AppError (server/errors.js) with code AUTH_REQUIRED, FORBIDDEN,
//     PROVIDER_UNAVAILABLE or PROVIDER_ERROR for infrastructure failures, and
//     never include secret material in error messages.

/**
 * @typedef {'secret-meta' | 'profile'} Collection
 *
 * @typedef {object} ProviderDescription
 * @property {string} kind          e.g. 'azure-keyvault'
 * @property {string} displayName   human-readable name for the dashboard
 * @property {Record<string, string>} [details] non-secret location details
 *
 * @typedef {object} SecretProvider
 * @property {() => ProviderDescription} describe
 * @property {() => Promise<void>} check  throws if the provider is not usable
 * @property {(collection: Collection) => Promise<Array<{ id: string, data: object }>>} listDocuments
 * @property {(collection: Collection, id: string) => Promise<object | null>} getDocument  fresh read of one document
 * @property {(collection: Collection, id: string, data: object) => Promise<void>} putDocument
 * @property {(collection: Collection, id: string) => Promise<void>} deleteDocument
 * @property {(id: string, value: string) => Promise<void>} setSecretValue
 * @property {(id: string) => Promise<string | null>} getSecretValue
 * @property {(id: string) => Promise<void>} deleteSecretValue
 */

export const COLLECTIONS = Object.freeze(['secret-meta', 'profile']);

const REQUIRED_METHODS = [
  'describe',
  'check',
  'listDocuments',
  'getDocument',
  'putDocument',
  'deleteDocument',
  'setSecretValue',
  'getSecretValue',
  'deleteSecretValue',
];

/** Fails fast if an object does not implement the provider contract. */
export function assertProvider(provider) {
  const missing = REQUIRED_METHODS.filter((m) => typeof provider?.[m] !== 'function');
  if (missing.length) {
    throw new TypeError(`Secret provider is missing methods: ${missing.join(', ')}`);
  }
  return provider;
}
