/** Bounded metadata only; caption text and installation permissions are never stored here. */
export class ClusterHeaderCache {
  private files = new Map<string, { touched: number; headers: Map<number, number> }>();
  constructor(private readonly now = Date.now, private readonly maxFiles = 8, private readonly ttlMs = 600000, private readonly maxHeaders = 4096) {
    if (!Number.isInteger(maxFiles) || maxFiles < 1 || maxFiles > 32 || !Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > 3600000 || !Number.isInteger(maxHeaders) || maxHeaders < 1 || maxHeaders > 4096) throw new RangeError('Invalid metadata cache limits');
  }
  get(identity: string, position: number): number | undefined {
    const file = this.files.get(identity);
    if (!file) return;
    if (this.now() - file.touched >= this.ttlMs) { this.files.delete(identity); return; }
    file.touched = this.now(); this.files.delete(identity); this.files.set(identity, file);
    return file.headers.get(position);
  }
  put(identity: string, position: number, width: number) {
    if (!/^[a-f0-9]{64}$/.test(identity) || !Number.isSafeInteger(position) || position < 0 || !Number.isInteger(width) || width < 5 || width > 12) throw new RangeError('Invalid cluster metadata');
    let file = this.files.get(identity);
    if (!file || this.now() - file.touched >= this.ttlMs) file = { touched: this.now(), headers: new Map() };
    file.touched = this.now(); file.headers.delete(position); file.headers.set(position, width);
    while (file.headers.size > this.maxHeaders) file.headers.delete(file.headers.keys().next().value!);
    this.files.delete(identity); this.files.set(identity, file);
    while (this.files.size > this.maxFiles) this.files.delete(this.files.keys().next().value!);
  }
}

export const verifiedClusterHeaders = new ClusterHeaderCache();
