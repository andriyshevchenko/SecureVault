// In-memory provider. Used by the test-suite only: it is NOT selectable from
// config, because a secret manager that silently keeps secrets in memory
// would lose them on restart and give a false sense of safety.
import { COLLECTIONS } from './provider.js';

export function createMemoryProvider() {
  const values = new Map();
  const docs = new Map(COLLECTIONS.map((c) => [c, new Map()]));

  const collection = (name) => {
    const c = docs.get(name);
    if (!c) throw new TypeError(`Unknown collection: ${name}`);
    return c;
  };

  return {
    // Exposed for assertions in tests.
    _values: values,
    _docs: docs,

    describe: () => ({ kind: 'memory', displayName: 'In-memory (tests only)', details: {} }),
    async check() {},
    async listDocuments(name) {
      return [...collection(name).entries()].map(([id, data]) => ({ id, data: structuredClone(data) }));
    },
    async getDocument(name, id) {
      const c = collection(name);
      return c.has(id) ? structuredClone(c.get(id)) : null;
    },
    async putDocument(name, id, data) {
      collection(name).set(id, structuredClone(data));
    },
    async deleteDocument(name, id) {
      collection(name).delete(id);
    },
    async setSecretValue(id, value) {
      values.set(id, value);
    },
    async getSecretValue(id) {
      return values.has(id) ? values.get(id) : null;
    },
    async deleteSecretValue(id) {
      values.delete(id);
    },
  };
}
