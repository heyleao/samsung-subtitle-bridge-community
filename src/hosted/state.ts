import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { constants } from 'node:fs';
import { mkdir, open, rename, unlink, readdir, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { SafeError } from '../types.js';
import { gzip, gunzip } from 'node:zlib';
import { promisify } from 'node:util';
import { hostedSrt } from './srt.js';

const compress = promisify(gzip);
const decompress = promisify(gunzip);

export const RETENTION = { completeMs: 48 * 3600000, transientMs: 3600000, maxBytes: 256 * 1024 * 1024 };
type Kind = 'complete' | 'preview';
export type Installation = { id: string; languages: string[] };
type CacheRow = { key: string; kind: Kind; bytes: number; touched: number };
export type InstallationRole = 'internal' | 'external';
export type Metric = 'catalog_hit' | 'catalog_cold' | 'catalog_error' | 'queue_wait' | 'resolve' | 'discover' | 'extract' | 'extract_error' | 'caption_hit' | 'delivery_complete' | 'delivery_preview' | 'delivery_error' | 'catalog_without_hash' | 'prepare' | 'source_retry';
const METRICS: Metric[] = ['catalog_hit', 'catalog_cold', 'catalog_error', 'queue_wait', 'resolve', 'discover', 'extract', 'extract_error', 'caption_hit', 'delivery_complete', 'delivery_preview', 'delivery_error', 'catalog_without_hash', 'prepare', 'source_retry'];
export type ErrorPhase = 'request' | 'limit' | 'queue' | 'resolve' | 'discover' | 'extract' | 'deliver';
const PHASES: ErrorPhase[] = ['request', 'limit', 'queue', 'resolve', 'discover', 'extract', 'deliver'];
/** Reduce any failure to a bounded, non-identifying code: never a message, path, URL or media name. */
export function errorCode(error: unknown): string {
  if (error instanceof SafeError && /^[a-z][a-z0-9_]{0,63}$/.test(error.code)) return error.code;
  if (error instanceof Error && error.name === 'TimeoutError') return 'timeout';
  if (error instanceof Error && error.name === 'AbortError') return 'aborted';
  if (error instanceof SyntaxError) return 'invalid_json';
  return 'unclassified';
}
/** One completed extraction, without owner, media name or exact size. */
export type ExtractionSample = { fileBytes: number; downloadedBytes: number | null; rangeBytes: number; requests: number; cues: number; elapsedMs: number; source: 'sidecar' | 'mkv'; segments?: number };
const MIB = 1024 * 1024;
const LATENCY_BUCKETS = [100, 500, 1000, 5000, 15000, 30000, 60000, 120000, 240000, 600000];
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

export class HostedState {
  private db: DatabaseSync;
  private pins = new Map<string, number>();
  private reading = new Map<string, Promise<string | null>>();
  private working = 0;
  private cleaning?: Promise<{ removed: number; bytes: number }>;
  constructor(readonly directory: string, readonly now = Date.now, private readonly retention = RETENTION) {
    this.db = new DatabaseSync(join(directory, 'hosted.sqlite'));
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000; PRAGMA cache_size=-2048;
      CREATE TABLE IF NOT EXISTS installations (id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, languages TEXT NOT NULL, touched INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS usage (owner TEXT NOT NULL, bucket TEXT NOT NULL, window INTEGER NOT NULL, count INTEGER NOT NULL, PRIMARY KEY(owner,bucket));
      CREATE TABLE IF NOT EXISTS cache (key TEXT NOT NULL, kind TEXT NOT NULL, bytes INTEGER NOT NULL, touched INTEGER NOT NULL, PRIMARY KEY(key,kind));
      CREATE TABLE IF NOT EXISTS catalogs (key TEXT PRIMARY KEY, value TEXT NOT NULL, touched INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS grants (owner TEXT NOT NULL, key TEXT NOT NULL, touched INTEGER NOT NULL, PRIMARY KEY(owner,key));
      CREATE TABLE IF NOT EXISTS installation_roles (owner TEXT PRIMARY KEY, role TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS stream_addons (owner TEXT PRIMARY KEY, sealed TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS signup_limits (key TEXT PRIMARY KEY, window INTEGER NOT NULL, count INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS signup_challenges (key TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS telemetry (day INTEGER NOT NULL, owner TEXT NOT NULL, metric TEXT NOT NULL, bucket INTEGER NOT NULL, count INTEGER NOT NULL, total_ms INTEGER NOT NULL, max_ms INTEGER NOT NULL, PRIMARY KEY(day,owner,metric,bucket));
      CREATE TABLE IF NOT EXISTS extraction_samples (at INTEGER NOT NULL, size_class_mib INTEGER NOT NULL, downloaded_mib INTEGER, range_kib INTEGER NOT NULL, requests INTEGER NOT NULL, cues INTEGER NOT NULL, elapsed_ms INTEGER NOT NULL, source TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS telemetry_errors (day INTEGER NOT NULL, owner TEXT NOT NULL, metric TEXT NOT NULL, phase TEXT NOT NULL, code TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY(day,owner,metric,phase,code));`);
    // Added after the first samples were recorded: older rows count as one segment.
    if (!this.db.prepare(`SELECT 1 FROM pragma_table_info('extraction_samples') WHERE name='segments'`).get())
      this.db.exec('ALTER TABLE extraction_samples ADD COLUMN segments INTEGER NOT NULL DEFAULT 1');
  }
  createInstallation(languages: string[], role: InstallationRole = 'internal', limit = 1000): { token: string; installation: Installation } {
    if (!Array.isArray(languages) || !languages.length || languages.length > 8 || languages.some(x => typeof x !== 'string' || !/^[a-z]{3}$/.test(x))) throw new SafeError('invalid_languages');
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new SafeError('invalid_installation_limit');
    if (Number(this.db.prepare('SELECT count(*) AS n FROM installations').get()!.n) >= limit) throw new SafeError('installation_capacity');
    const token = randomBytes(32).toString('hex'), id = randomBytes(16).toString('hex');
    const unique = [...new Set(languages)];
    this.db.prepare('INSERT INTO installations VALUES(?,?,?,?)').run(id, digest(token), JSON.stringify(unique), this.now());
    this.setRole(id, role);
    return { token, installation: { id, languages: unique } };
  }
  signupAttempt(key: string) {
    if (!/^[a-f0-9]{64}$/.test(key)) throw new SafeError('invalid_registration');
    const window = Math.floor(this.now() / 3600000);
    this.db.prepare('DELETE FROM signup_limits WHERE window<?').run(window - 24);
    if (!this.db.prepare('SELECT 1 FROM signup_limits WHERE key=?').get(key) && Number(this.db.prepare('SELECT count(*) AS n FROM signup_limits').get()!.n) >= 4096) throw new SafeError('registration_capacity');
    this.db.prepare('INSERT INTO signup_limits VALUES(?,?,1) ON CONFLICT(key) DO UPDATE SET count=CASE WHEN signup_limits.window=excluded.window THEN signup_limits.count+1 ELSE 1 END,window=excluded.window').run(key, window);
    if (Number(this.db.prepare('SELECT count FROM signup_limits WHERE key=?').get(key)!.count) > 5) throw new SafeError('registration_rate_limited');
  }
  claimChallenge(key: string) {
    if (!/^[a-f0-9]{64}$/.test(key)) throw new SafeError('invalid_registration');
    this.db.prepare('DELETE FROM signup_challenges WHERE expires<=?').run(this.now());
    if (Number(this.db.prepare('SELECT count(*) AS n FROM signup_challenges').get()!.n) >= 4096) throw new SafeError('registration_capacity');
    if (!this.db.prepare('INSERT OR IGNORE INTO signup_challenges VALUES(?,?)').run(key, this.now() + 600000).changes) throw new SafeError('invalid_registration');
  }
  setRole(owner: string, role: InstallationRole) {
    if (!['internal', 'external'].includes(role) || !this.db.prepare('SELECT 1 FROM installations WHERE id=?').get(owner)) throw new SafeError('invalid_installation_role');
    this.db.prepare('INSERT INTO installation_roles VALUES(?,?) ON CONFLICT(owner) DO UPDATE SET role=excluded.role').run(owner, role);
  }
  revoke(token: string): boolean {
    const installation = this.authenticate(token);
    if (!installation) return false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const table of ['grants', 'usage', 'stream_addons', 'installation_roles', 'telemetry', 'telemetry_errors']) this.db.prepare(`DELETE FROM ${table} WHERE owner=?`).run(installation.id);
      this.db.prepare('DELETE FROM installations WHERE id=?').run(installation.id);
      this.db.exec('COMMIT'); return true;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  record(owner: string, metric: Metric, elapsedMs = 0, failure?: { phase: ErrorPhase; code: string }) {
    if (!METRICS.includes(metric) || !Number.isFinite(elapsedMs) || elapsedMs < 0) throw new SafeError('invalid_metric');
    if (failure && (!PHASES.includes(failure.phase) || !/^[a-z][a-z0-9_-]{0,63}$/.test(failure.code))) throw new SafeError('invalid_metric');
    if (!this.db.prepare('SELECT 1 FROM installations WHERE id=?').get(owner)) return;
    const ms = Math.min(3600000, Math.round(elapsedMs));
    const bucket = LATENCY_BUCKETS.find(limit => ms <= limit) ?? 3600000;
    this.db.prepare(`INSERT INTO telemetry VALUES(?,?,?,?,1,?,?) ON CONFLICT(day,owner,metric,bucket) DO UPDATE SET count=telemetry.count+1,total_ms=telemetry.total_ms+excluded.total_ms,max_ms=max(telemetry.max_ms,excluded.max_ms)`).run(Math.floor(this.now() / 86400000), owner, metric, bucket, ms, ms);
    if (failure) this.db.prepare(`INSERT INTO telemetry_errors VALUES(?,?,?,?,?,1) ON CONFLICT(day,owner,metric,phase,code) DO UPDATE SET count=telemetry_errors.count+1`).run(Math.floor(this.now() / 86400000), owner, metric, failure.phase, failure.code);
  }
  recordExtraction(sample: ExtractionSample) {
    const whole = (n: number) => Number.isFinite(n) && n >= 0 ? Math.round(n) : 0;
    if (!['sidecar', 'mkv'].includes(sample.source)) throw new SafeError('invalid_metric');
    // 256 MiB size classes: enough to size limits, too coarse to identify a release.
    const sizeClass = Math.ceil(whole(sample.fileBytes) / (256 * MIB)) * 256;
    const downloaded = sample.downloadedBytes === null ? null : Math.round(whole(sample.downloadedBytes) / MIB);
    this.db.prepare('INSERT INTO extraction_samples(at,size_class_mib,downloaded_mib,range_kib,requests,cues,elapsed_ms,source,segments) VALUES(?,?,?,?,?,?,?,?,?)').run(this.now(), sizeClass, downloaded, Math.round(whole(sample.rangeBytes) / 1024), whole(sample.requests), whole(sample.cues), Math.min(whole(sample.elapsedMs), 3600000), sample.source, Math.min(Math.max(whole(sample.segments ?? 1), 1), 64));
    this.db.prepare('DELETE FROM extraction_samples WHERE rowid NOT IN (SELECT rowid FROM extraction_samples ORDER BY at DESC LIMIT 500)').run();
  }
  telemetry(days = 7) {
    if (!Number.isInteger(days) || days < 1 || days > 14) throw new SafeError('invalid_metric_window');
    const first = Math.floor(this.now() / 86400000) - days + 1;
    const rows = this.db.prepare(`SELECT t.day,coalesce(r.role,'unclassified') AS role,t.metric,t.bucket,sum(t.count) AS count,sum(t.total_ms) AS total_ms,max(t.max_ms) AS max_ms FROM telemetry t LEFT JOIN installation_roles r ON r.owner=t.owner WHERE t.day>=? GROUP BY t.day,role,t.metric,t.bucket ORDER BY t.day,role,t.metric,t.bucket`).all(first);
    const active = this.db.prepare(`SELECT t.day,coalesce(r.role,'unclassified') AS role,count(DISTINCT t.owner) AS installations FROM telemetry t LEFT JOIN installation_roles r ON r.owner=t.owner WHERE t.day>=? AND t.metric='delivery_complete' GROUP BY t.day,role ORDER BY t.day,role`).all(first);
    const errors = this.db.prepare(`SELECT e.day,coalesce(r.role,'unclassified') AS role,e.metric,e.phase,e.code,sum(e.count) AS count FROM telemetry_errors e LEFT JOIN installation_roles r ON r.owner=e.owner WHERE e.day>=? GROUP BY e.day,role,e.metric,e.phase,e.code ORDER BY e.day,role,e.metric,count DESC`).all(first);
    const extractions = this.db.prepare(`SELECT at,size_class_mib AS sizeClassMiB,downloaded_mib AS downloadedMiB,range_kib AS rangeKiB,requests,cues,elapsed_ms AS elapsedMs,source,segments FROM extraction_samples WHERE at>=? ORDER BY at DESC LIMIT 50`).all(first * 86400000);
    return { retentionDays: 14, windowDays: days, latencyBucketsMs: [...LATENCY_BUCKETS, 3600000], activeInstallations: active, measurements: rows, errors, extractions };
  }
  authenticate(token: string): Installation | undefined {
    if (!/^[a-f0-9]{64}$/.test(token)) return;
    const row = this.db.prepare('SELECT id,languages FROM installations WHERE token_hash=?').get(digest(token));
    if (!row) return;
    this.db.prepare('UPDATE installations SET touched=? WHERE id=?').run(this.now(), String(row.id));
    return { id: String(row.id), languages: JSON.parse(String(row.languages)) };
  }
  consume(owner: string, bucket: string, limit: number, durationMs: number): void {
    const window = Math.floor(this.now() / durationMs);
    this.db.prepare(`INSERT INTO usage VALUES(?,?,?,1) ON CONFLICT(owner,bucket) DO UPDATE SET count=CASE WHEN usage.window=excluded.window THEN usage.count+1 ELSE 1 END,window=excluded.window`).run(owner, bucket, window);
    const row = this.db.prepare('SELECT count FROM usage WHERE owner=? AND bucket=?').get(owner, bucket)!;
    if (Number(row.count) > limit) throw new SafeError('rate_limited');
  }
  /** Encrypted by AddonVault before it gets here. */
  setAddons(owner: string, sealed: string) {
    if (!/^v1\.[A-Za-z0-9_-]{39,16384}$/.test(sealed) || !this.db.prepare('SELECT 1 FROM installations WHERE id=?').get(owner)) throw new SafeError('invalid_addon_settings');
    this.db.prepare('INSERT INTO stream_addons VALUES(?,?) ON CONFLICT(owner) DO UPDATE SET sealed=excluded.sealed').run(owner, sealed);
  }
  addons(owner: string): string | undefined {
    const row = this.db.prepare('SELECT sealed FROM stream_addons WHERE owner=?').get(owner);
    return row ? String(row.sealed) : undefined;
  }
  /** Throws like consume() when the bucket is already spent, without charging it. */
  check(owner: string, bucket: string, limit: number, durationMs: number): void {
    const row = this.db.prepare('SELECT count FROM usage WHERE owner=? AND bucket=? AND window=?').get(owner, bucket, Math.floor(this.now() / durationMs));
    if (Number(row?.count ?? 0) >= limit) throw new SafeError('rate_limited');
  }
  grant(owner: string, key: string) {
    this.db.prepare('INSERT INTO grants VALUES(?,?,?) ON CONFLICT(owner,key) DO UPDATE SET touched=excluded.touched').run(owner, key, this.now());
    this.db.prepare('DELETE FROM grants WHERE owner=? AND key NOT IN (SELECT key FROM grants WHERE owner=? ORDER BY touched DESC LIMIT 500)').run(owner, owner);
  }
  permitted(owner: string, key: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM grants WHERE owner=? AND key=? AND touched>?').get(owner, key, this.now() - this.retention.completeMs);
  }
  available(key: string, kind: Kind = 'complete'): boolean {
    const ttl = kind === 'complete' ? this.retention.completeMs : this.retention.transientMs;
    return !!this.db.prepare('SELECT 1 FROM cache WHERE key=? AND kind=? AND touched>?').get(key, kind, this.now() - ttl);
  }
  catalog<T>(key: string): T | undefined {
    const row = this.db.prepare('SELECT value FROM catalogs WHERE key=? AND touched>?').get(key, this.now() - this.retention.completeMs);
    if (!row) return;
    this.db.prepare('UPDATE catalogs SET touched=? WHERE key=?').run(this.now(), key);
    return JSON.parse(String(row.value)) as T;
  }
  /** Fresh catalogs keyed by a request hash (64 hex), newest first, without touching them; for one-time index backfills. */
  catalogEntries(limit = 2000): { key: string; value: string }[] {
    return this.db.prepare("SELECT key, value FROM catalogs WHERE touched>? AND length(key)=64 ORDER BY touched DESC LIMIT ?").all(this.now() - this.retention.completeMs, limit)
      .map(row => ({ key: String(row.key), value: String(row.value) }));
  }
  saveCatalog(key: string, value: unknown) {
    const json = JSON.stringify(value);
    if (Buffer.byteLength(json) > 65536) throw new SafeError('catalog_budget');
    this.db.prepare('INSERT INTO catalogs VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,touched=excluded.touched').run(key, json, this.now());
  }
  pin(key: string) {
    this.pins.set(key, (this.pins.get(key) || 0) + 1);
    let released = false;
    return () => { if (released) return; released = true; const n = this.pins.get(key)! - 1; if (n) this.pins.set(key, n); else this.pins.delete(key); };
  }
  pinWork() { this.working++; let released = false; return () => { if (!released) { this.working--; released = true; } }; }
  private path(key: string, kind: Kind) {
    if (!/^[a-f0-9]{64}$/.test(key)) throw new SafeError('invalid_cache_key');
    return join(this.directory, `${key}${kind === 'preview' ? '.preview' : ''}.srt`);
  }
  read(key: string, kind: Kind = 'complete'): Promise<string | null> {
    const id = key + ':' + kind;
    const existing = this.reading.get(id);
    if (existing) return existing;
    if (this.reading.size >= 16) return Promise.reject(new SafeError('cache_busy'));
    const task = this.readFile(key, kind).finally(() => { this.reading.delete(id); });
    this.reading.set(id, task); return task;
  }
  private async readFile(key: string, kind: Kind): Promise<string | null> {
    const path = this.path(key, kind), release = this.pin(key);
    let handle;
    try {
      const row = this.db.prepare('SELECT touched FROM cache WHERE key=? AND kind=?').get(key, kind);
      if (!row || this.now() - Number(row.touched) >= (kind === 'complete' ? this.retention.completeMs : this.retention.transientMs)) return null;
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new SafeError('cache_budget');
      const data = await handle.readFile();
      const text = hostedSrt((data[0] === 0x1f && data[1] === 0x8b ? await decompress(data, { maxOutputLength: 4 * 1024 * 1024 }) : data).toString('utf8'));
      if (!text.includes(' --> ')) throw new SafeError('invalid_cached_subtitle');
      this.db.prepare('UPDATE cache SET touched=? WHERE key=? AND kind=?').run(this.now(), key, kind);
      return text;
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    finally { await handle?.close(); release(); }
  }
  async put(key: string, text: string, kind: Kind = 'complete') {
    text = hostedSrt(text);
    let data = Buffer.from(text, 'utf8');
    if (!text.includes(' --> ') || data.length > 4 * 1024 * 1024) throw new SafeError('subtitle_cache_budget');
    if (data.length >= 1024) { const packed = await compress(data, { level: 6 }); if (packed.length < data.length) data = packed; }
    const bytes = data.length;
    const previous = Number(this.db.prepare('SELECT bytes FROM cache WHERE key=? AND kind=?').get(key, kind)?.bytes || 0);
    const reserve = Math.max(0, bytes - previous);
    await this.sweep(reserve);
    const total = Number(this.db.prepare('SELECT coalesce(sum(bytes),0) AS n FROM cache').get()!.n);
    if (total - previous + bytes > this.retention.maxBytes) throw new SafeError('cache_full');
    const release = this.pin(key), path = this.path(key, kind), temporary = path + '.' + randomBytes(8).toString('hex') + '.part';
    let handle;
    try {
      handle = await open(temporary, 'wx', 0o600); await handle.writeFile(data); await handle.sync(); await handle.close(); handle = undefined;
      await rename(temporary, path);
      this.db.prepare('INSERT INTO cache VALUES(?,?,?,?) ON CONFLICT(key,kind) DO UPDATE SET bytes=excluded.bytes,touched=excluded.touched').run(key, kind, bytes, this.now());
    } finally { await handle?.close(); await unlink(temporary).catch(() => {}); release(); }
  }
  sweep(reserve = 0): Promise<{ removed: number; bytes: number }> {
    if (this.cleaning) return this.cleaning.then(() => this.sweep(reserve));
    this.cleaning = this.clean(reserve).finally(() => { this.cleaning = undefined; });
    return this.cleaning;
  }
  private async clean(reserve: number) {
    let removed = 0, bytes = 0;
    const rows = this.db.prepare('SELECT key,kind,bytes,touched FROM cache ORDER BY touched ASC').all() as unknown as CacheRow[];
    const completeKeys = new Set(rows.filter(row => row.kind === 'complete').map(row => row.key));
    let total = rows.reduce((n, r) => n + r.bytes, 0);
    for (const row of rows) {
      const expired = row.kind === 'preview' && completeKeys.has(row.key) || this.now() - row.touched >= (row.kind === 'complete' ? this.retention.completeMs : this.retention.transientMs);
      if ((!expired && total + reserve <= this.retention.maxBytes) || this.pins.has(row.key)) continue;
      try { await unlink(this.path(row.key, row.kind)); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
      this.db.prepare('DELETE FROM cache WHERE key=? AND kind=?').run(row.key, row.kind);
      removed++; bytes += row.bytes; total -= row.bytes;
    }
    // Only private, recognisable working files; never recurse into arbitrary directories.
    const workingFiles: { path: string; bytes: number; touched: number }[] = [];
    for (const sub of ['', 'checkpoints']) {
      if (sub && this.working) continue;
      const directory = join(this.directory, sub);
      const names = await readdir(directory).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return []; throw e; });
      for (const name of names) {
        const match = sub ? name.match(/^([a-f0-9]{64})\.json(?:\.[a-f0-9-]{36}\.part)?$/) : name.match(/^([a-f0-9]{64})(?:\.preview)?\.srt(?:\.[a-f0-9]{16}\.part)?$/);
        if (!match || this.pins.has(match[1]!)) continue;
        const path = join(directory, name), stat = await lstat(path);
        if (stat.isSymbolicLink()) { await unlink(path); continue; }
        if (!stat.isFile()) continue;
        const orphan = !sub && !name.endsWith('.part') && !this.db.prepare('SELECT 1 FROM cache WHERE key=? AND kind=?').get(match[1]!, name.endsWith('.preview.srt') ? 'preview' : 'complete');
        if (sub || name.endsWith('.part') || orphan) workingFiles.push({ path, bytes: stat.size, touched: stat.mtimeMs });
      }
    }
    let workingBytes = workingFiles.reduce((n, file) => n + file.bytes, 0);
    for (const file of workingFiles.sort((a, b) => a.touched - b.touched)) {
      if (this.now() - file.touched < this.retention.transientMs && workingBytes <= 64 * 1024 * 1024) continue;
      await unlink(file.path); removed++; bytes += file.bytes; workingBytes -= file.bytes;
    }
    const before = this.now() - this.retention.completeMs;
    this.db.prepare('DELETE FROM catalogs WHERE touched<=?').run(before);
    this.db.prepare('DELETE FROM catalogs WHERE key NOT IN (SELECT key FROM catalogs ORDER BY touched DESC LIMIT 2000)').run();
    this.db.prepare('DELETE FROM grants WHERE touched<=?').run(before);
    this.db.prepare('DELETE FROM usage WHERE owner NOT IN (SELECT id FROM installations)').run();
    this.db.prepare('DELETE FROM stream_addons WHERE owner NOT IN (SELECT id FROM installations)').run();
    this.db.prepare('DELETE FROM telemetry WHERE day<?').run(Math.floor(this.now() / 86400000) - 13);
    this.db.prepare('DELETE FROM telemetry_errors WHERE day<?').run(Math.floor(this.now() / 86400000) - 13);
    this.db.prepare('DELETE FROM extraction_samples WHERE at<?').run((Math.floor(this.now() / 86400000) - 13) * 86400000);
    this.db.prepare('DELETE FROM signup_limits WHERE window<?').run(Math.floor(this.now() / 3600000) - 24);
    this.db.prepare('DELETE FROM signup_challenges WHERE expires<=?').run(this.now());
    return { removed, bytes };
  }
  stats() { const row = this.db.prepare('SELECT count(*) AS files, coalesce(sum(bytes),0) AS bytes FROM cache').get()!; return { files: Number(row.files), bytes: Number(row.bytes), pinned: this.pins.size }; }
  close() { this.db.close(); }
}

export async function openHostedState(directory: string) { await mkdir(directory, { recursive: true, mode: 0o700 }); return new HostedState(directory); }
