# Security

Report a suspected vulnerability through GitHub private vulnerability reporting, when enabled, rather than a public issue containing installation URLs, keys, subtitles or media identifiers. If private reporting is unavailable, open an issue asking for a private reporting channel without disclosing exploit details or credentials.

## Deployment Boundaries

- The default bridge is a single private installation, not a multi-tenant service. Never offer its shared installation key to the public.
- The independent backend issues random keys per installation and stores their SHA-256 hashes. Caption grants are checked for each installation before cache access. Preferences and quotas are separate. Normal matching public-media captions can share storage and work; this is intentional, not a private media vault.
- Possession of an installation URL grants access as that installation. Keep it private, redact paths from proxy logs and revoke exposed keys. There is no account password or MFA on the addon protocol.
- Existing installations without a measurement classification are reported as unclassified, never assumed to be outside users. Internal tests are separate. A completed HTTP delivery is not proof the television rendered text.
- Run public and personal deployments with different state, master keys, invitation codes and cache. Never import private media or a personal streaming service into a public cache pool.
- The engine and native API bind to loopback. Do not publish ports 11470 or 3030. `allowedClients` authorizes the direct socket peer, not a forwarded IP header. A trusted proxy must itself restrict routes; forwarding every path would expose health information and the invitation form.
- Default registration requires a private invitation code and has a hard 1,000-installation ceiling. The optional public-registration code has a maximum of 50 installations, five attempts per network per hour, server-side Turnstile validation of hostname/action/age and persistent local replay prevention. Fixed testing keys are refused. Registration-network fingerprints are keyed hashes, not raw IP logs, and expire within 25 hours; challenge hashes expire after ten minutes. It must run behind an ingress that overwrites `CF-Connecting-IP` and passes the direct-socket allowlist. It never trusts arbitrary forwarded headers as a substitute for that ingress.
- Public registration is off by default. `HOSTED_PUBLIC_BETA=1` makes it fail closed, including the invitation path, until real registration configuration is enabled. Public and personal addon IDs differ. No credentials are requested from a user's Stremio account. Mock verifier tests are not proof of a real Cloudflare signup. Opening the service still requires native dependency review, real bot-protection verification, fresh state, revocation operations and load qualification; no public-capacity guarantee is implied.
- Caption cache: 48-hour sliding retention, 256 MiB combined budget. Previews expire after one hour. Torrent pieces use a marked, dedicated directory guarded at 2 GiB and retired when no longer needed. Do not mount a library or backup directory as piece storage.
- Fixed source discovery and public-address peer validation reduce arbitrary destination/SSRF exposure. Media is untrusted. Container limits are defense in depth, not a substitute for patched dependencies or host egress controls.

## Known Independent-Engine Advisory

The pinned native source/lockfile includes `ringbuf 0.4.8`, affected by [RUSTSEC-2026-0293](https://rustsec.org/advisories/RUSTSEC-2026-0293.html). Upstream lists `>=0.5.2` as fixed. The issue concerns a panicking element destructor in `Consumer::skip`/`clear`. The reviewed dependent use is a `u8` buffer, whose elements have no destructor; uTP is also disabled in this deployment. This is a reachability assessment, **not a fix, exploit-proof claim or clean Cargo audit**.

Do not promote the independent engine to unrestricted public hosting on the basis of that assessment. Resolve or independently review the remaining advisory and requalify the resulting build first. The default bridge does not ship this native engine.

## Private Revocation

The operator can call `HostedState.revoke(token)` using a protected local administrator tool. Revocation persists, removes grants, quota and telemetry records, and leaves shared subtitle cache intact. No public administrator or cross-installation management endpoint exists. Image rollback must keep current state and must not restore a revoked key from an older backup.

## Publication Checklist

Review tracked and staged files, history and Docker contexts. Do not include real `.env` files, configuration, keys, account storage, private URLs, tests, fixtures, sample media, local reports, compiled outputs or backups. Maintain tests privately and run them before publishing. Preserve third-party source and license notices. Never merge a private development history into this clean distribution.
