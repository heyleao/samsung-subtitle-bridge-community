import { lookup } from 'node:dns/promises';
import { readFile } from 'node:fs/promises';
import { BlockList, isIP } from 'node:net';

type Resolve = (hostname: string) => Promise<{ address: string; family: number }[]>;

/** Fixed public discovery service; neither media nor users can supply tracker URLs. */
export async function publicDiscoveryTrackers(resolve: Resolve = host => lookup(host, { all: true, family: 4 })): Promise<string[]> {
  const blocked = new BlockList();
  const rules = await readFile(new URL('./blocked-peers.txt', import.meta.url), 'utf8');
  for (const line of rules.trim().split('\n')) {
    const match = line.match(/^[a-z-]+:([\d.]+)-([\d.]+)$/);
    if (!match || isIP(match[1]!) !== 4 || isIP(match[2]!) !== 4) throw new Error('invalid_peer_policy');
    blocked.addRange(match[1]!, match[2]!, 'ipv4');
  }
  const addresses = await resolve('tracker.opentrackr.org');
  if (!addresses.length || addresses.length > 8 || addresses.some(item => item.family !== 4 || isIP(item.address) !== 4 || blocked.check(item.address, 'ipv4'))) throw new Error('non_public_tracker_refused');
  // Pin the checked numeric address, avoiding a second DNS lookup at connection time.
  return [...new Set(addresses.map(item => item.address))].slice(0, 2).map(address => `udp://${address}:1337/announce`);
}
