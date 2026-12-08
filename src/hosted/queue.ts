import { SafeError } from '../types.js';

type Job = { key: string; owner: string; users: Set<string>; created: number; run: () => Promise<unknown>; promise: Promise<unknown>; resolve: (value: unknown) => void; reject: (error: unknown) => void };

/** One torrent is mutable state: serialize resolution, discovery and extraction together. */
export class FairQueue {
  private jobs = new Map<string, Job>();
  private pending: Job[] = [];
  private active?: Job;
  private lastOwner?: string;
  private scheduled = false;
  private closed = false;
  readonly metrics = { completed: 0, failed: 0, merged: 0, rejected: 0 };
  constructor(private readonly limits = { total: 8, perUser: 2, maxWaitMs: 120000 }, private readonly now = Date.now) {}
  has(key: string) { return this.jobs.has(key); }
  get status() { return { active: Number(!!this.active), queued: this.pending.length, ...this.metrics }; }
  submit<T>(user: string, key: string, run: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new SafeError('service_stopping'));
    const existing = this.jobs.get(key);
    if (existing?.users.has(user)) { this.metrics.merged++; return existing.promise as Promise<T>; }
    const used = [...this.jobs.values()].filter(j => j.users.has(user)).length;
    if (used >= this.limits.perUser || (!existing && this.jobs.size >= this.limits.total)) {
      this.metrics.rejected++;
      return Promise.reject(new SafeError(used >= this.limits.perUser ? 'user_queue_full' : 'queue_full'));
    }
    if (existing) { existing.users.add(user); this.metrics.merged++; return existing.promise as Promise<T>; }
    let resolve!: (value: unknown) => void, reject!: (error: unknown) => void;
    const promise = new Promise<unknown>((yes, no) => { resolve = yes; reject = no; });
    const job: Job = { key, owner: user, users: new Set([user]), created: this.now(), run, promise, resolve, reject };
    this.jobs.set(key, job); this.pending.push(job); this.schedule();
    return promise as Promise<T>;
  }
  private schedule() {
    if (this.scheduled || this.active) return;
    this.scheduled = true;
    queueMicrotask(() => { this.scheduled = false; void this.next(); });
  }
  private async next() {
    if (this.active || !this.pending.length) return;
    // Catalogs are short (index only) and block the Stremio list; run them before queued
    // extractions. The active job is never preempted: one torrent is mutable state.
    const catalogs = this.pending.filter(j => j.key.startsWith('catalog:'));
    const pool = catalogs.length ? catalogs : this.pending;
    const chosen = pool.find(j => j.owner !== this.lastOwner) ?? pool[0]!;
    const job = this.pending.splice(this.pending.indexOf(chosen), 1)[0]!;
    this.active = job; this.lastOwner = job.owner;
    try {
      if (this.now() - job.created >= this.limits.maxWaitMs) throw new SafeError('queue_wait_expired');
      job.resolve(await job.run()); this.metrics.completed++;
    } catch (error) { this.metrics.failed++; job.reject(error); }
    finally { this.jobs.delete(job.key); this.active = undefined; this.schedule(); }
  }
  async close() {
    this.closed = true;
    for (const job of this.pending.splice(0)) { this.jobs.delete(job.key); job.reject(new SafeError('service_stopping')); }
    await this.active?.promise.catch(() => {});
  }
}
