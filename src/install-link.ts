export function installationLink(manifest: string): string {
  const target = new URL(manifest);
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) throw new Error('Invalid manifest URL');
  const link = new URL('stremio:///addons');
  link.searchParams.set('addon', target.toString());
  return link.toString();
}
