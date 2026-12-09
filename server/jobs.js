// Tiny in-process job runner for long operations started from the dashboard
// (provisioning, migration). The dashboard polls GET /api/jobs/:id.
import { randomUUID } from 'crypto';
import { busy, isAppError } from './errors.js';

const KEEP_FINISHED = 20;

export class JobRunner {
  constructor() {
    this.jobs = new Map();
  }

  active(type) {
    return [...this.jobs.values()].find((j) => j.type === type && j.status === 'running') ?? null;
  }

  get(id) {
    const job = this.jobs.get(id);
    return job ? this.toPublic(job) : null;
  }

  latest(type) {
    const all = [...this.jobs.values()].filter((j) => j.type === type);
    return all.length ? this.toPublic(all[all.length - 1]) : null;
  }

  toPublic(job) {
    const { id, type, status, steps, result, error, startedAt, finishedAt } = job;
    return { id, type, status, steps: steps.map((s) => ({ ...s })), result, error, startedAt, finishedAt };
  }

  /**
   * @param {string} type
   * @param {(ctx: { step: (key: string, label: string) => { done: (detail?: string) => void, warn: (detail: string) => void, update: (detail: string) => void } }) => Promise<any>} fn
   */
  start(type, fn) {
    if (this.active(type)) throw busy('This operation is already running.');
    const job = { id: randomUUID(), type, status: 'running', steps: [], result: null, error: null, startedAt: Date.now(), finishedAt: null };
    this.jobs.set(job.id, job);
    this.prune();

    const step = (key, label) => {
      const s = { key, label, status: 'running', detail: null };
      job.steps.push(s);
      return {
        update: (detail) => {
          s.detail = detail;
        },
        done: (detail) => {
          s.status = 'done';
          if (detail !== undefined) s.detail = detail;
        },
        // Finished, but with something the user should know about.
        warn: (detail) => {
          s.status = 'warning';
          s.detail = detail;
        },
      };
    };

    job.promise = (async () => {
      try {
        job.result = (await fn({ step })) ?? null;
        job.status = 'succeeded';
      } catch (err) {
        job.status = 'failed';
        job.error = { code: err?.code ?? 'INTERNAL', message: isAppError(err) ? err.message : safeMessage(err) };
        const running = job.steps.find((s) => s.status === 'running');
        if (running) running.status = 'failed';
        if (!isAppError(err)) console.error(`Job ${type} failed:`, err);
      } finally {
        job.finishedAt = Date.now();
      }
    })();

    return this.toPublic(job);
  }

  prune() {
    const finished = [...this.jobs.values()].filter((j) => j.status !== 'running');
    for (const j of finished.slice(0, Math.max(0, finished.length - KEEP_FINISHED))) this.jobs.delete(j.id);
  }
}

function safeMessage(err) {
  const msg = String(err?.message ?? 'Unexpected error');
  return msg.length > 300 ? `${msg.slice(0, 300)}…` : msg;
}
