# Community Security

Reviewed: 2026-11-18. Scope: the Community self-hosted deployment using `compose.hosted.yaml` and `setup.py`.

**A limited beta is not an unrestricted public service.** Source availability, successful builds and functional tests do not constitute an independent security audit or a capacity guarantee. Native remediation and the remaining maintenance warnings are documented below; registration is disabled by default for self-hosted deployments.

## Report a Vulnerability

Use GitHub private vulnerability reporting when available. Otherwise open an issue requesting a private reporting channel, without exploit details, keys, installation URLs, media or account data. Do not attach raw status/proxy logs or screenshots containing secrets.

## Installation and User Isolation

- Each installation gets a cryptographically random bearer key. Only its SHA-256 hash is stored in the installation table; the generated private installation page necessarily contains the usable key.
- Preferences, quotas and caption grants are per installation. Authentication and the installation's own grant are checked before serving a caption. Knowing another caption/cache identifier is not authorization.
- Matching **public-media** captions may share cached bytes and work after independent authorization. Isolation is enforced by the API, not by a separate VM, container or directory per user. This is not a private-media vault.
- Sharing a private installation link shares that installation's authority. The addon protocol does not provide an account password or MFA, and an installation is not proof of one unique person. Never reuse one installation link for all users.
- No Stremio account password or account token is requested. Source providers and torrent peers may observe server-side media lookups/transfers; this is not a claim of anonymous viewing.

## Ingress and Secrets

- Keep the published backend bound to `127.0.0.1:17020`. Native APIs bind to loopback inside the container; never expose `11470` or `3030`.
- Follow the [restricted HTTPS route allowlist](docs/HOSTED.md#2-configure-https). Keep health/metrics, invitation configuration and installation creation on a private administrative route. Do not proxy every path to the backend.
- `allowedClients` checks the real socket peer, not a claimed forwarded client IP. Permit only the intended proxy/connector. Public registration has separate trusted-ingress requirements.
- Use trusted TLS and never disable certificate verification. `check-https` rejects redirects and requires public administration/metrics paths to return 404 before requesting a private manifest. It is a routing check, not a penetration test.
- Redact keyed URL paths from proxy/access logs and do not send them to analytics. Keep configuration, invitation codes, installation pages, recovery identities and cache contents out of Git and public support tickets.
- Filesystem permissions are not encryption. Use storage that enforces Unix permissions and appropriate at-rest protection; do not use `chmod 777` or permissive FAT/exFAT/NTFS storage for private configuration/state.

## Installer Boundary

The installer requires root for mutations and access to an existing local Docker daemon. It does not install Docker, add users to groups, change firewall/DNS/VPN/proxy settings, open public signup or upgrade running images silently. Review it before running; do not pipe a remote script into a root shell.

It locks concurrent setup/backup operations, rejects foreign containers and manual data, refuses remote Docker contexts and unsupported architectures, and checks ownership/modes before writing secrets. Invitation requests go only to the verified local managed service, with environment proxies disabled and redirects refused. Keys and installation URLs are not printed.

Docker administration is powerful: the operator, host root and anyone controlling the Docker daemon remain trusted. Do not mount the Docker socket into the application. Resource limits and a read-only, non-root container are defense in depth, not proof that untrusted media is harmless.

## Registration and Limits

- The default self-hosted invitation is an operator secret. Creating an additional installation is an administrative action; it is not open signup. The private-invitation path has a 1,000-installation ceiling.
- Public registration is disabled by default. A locked public-beta process fails closed, including invitation fallback, until real registration configuration is enabled. Publishing a source repository or a personal manifest does not launch it.
- The current optional public-registration code permits at most **50 installations**. This is a configured admission cap, not 50 concurrent users or a capacity measurement. Change code/configuration and revalidate before announcing a different cap.
- Public signup requires real Cloudflare Turnstile verification of hostname, action and challenge age, plus persistent local replay denial. Testing/always-pass keys are rejected. Network attempts are limited to five per hour; fingerprints are keyed hashes rather than raw IP logs and expire within 25 hours. Challenge hashes expire after ten minutes.
- Only a qualified ingress that overwrites `CF-Connecting-IP` and passes the socket allowlist may feed public registration. Mocked verifier tests do not establish real-provider or ingress integration.
- The service uses one fair worker, eight total jobs including the active one and at most two per installation. HTTP, catalog and extraction limits remain independent; repeated requests do not bypass quotas.

Before opening a shared hosted service: audit the actual native inventory, review maintenance warnings, use fresh state/master/invitation keys separated from other deployments, validate real anti-bot and HTTPS routing, verify revocation and cross-installation denial, and qualify the intended workload. Submit only a keyless public bootstrap manifest to a catalog, never an operator/user installation link.

## Native Dependency Status

[RUSTSEC-2026-0293](https://rustsec.org/advisories/RUSTSEC-2026-0293.html) is remediated by the pinned stable **ringbuf 0.6.0**, replacing 0.4.8. The stable `librqbit-utp 0.7.0` package is downloaded from the official registry, checked against its registry SHA-256 and locally patched only to require 0.6.0. No RC, nightly or unreleased transport Git revision is used. Source, patch and lockfile integrity are recorded in `torrent-engine/SOURCE.json` and the Dockerfile.

The ARM64 and AMD64 executables contain a cargo-auditable dependency inventory. Both were checked against the official RustSec database: ringbuf 0.6.0 was present and no known vulnerabilities were reported for those executable inventories. The 83 upstream ringbuf library tests, including panic-safe removal and concurrent slot reuse, passed; isolated native torrent-to-complete-SRT integrations passed on both architectures. These results are not exhaustive memory-safety proofs or public-load measurements.

Three **unmaintained** warnings remain in the executable inventory: `chrono 0.4.45` ([RUSTSEC-2026-0543](https://rustsec.org/advisories/RUSTSEC-2026-0543.html)), `humantime 2.4.0` ([RUSTSEC-2026-0542](https://rustsec.org/advisories/RUSTSEC-2026-0542.html)) and `crypto-hash 0.3.4` ([RUSTSEC-2025-0060](https://rustsec.org/advisories/RUSTSEC-2025-0060.html)). These require a scoped migration/review; they are not being suppressed or reported as fixed vulnerabilities.

The full upstream workspace lockfile also includes desktop dependencies that are not built into the hosted executable. Its audit still flags `libsqlite3-sys 0.37.0` ([RUSTSEC-2026-0459](https://rustsec.org/advisories/RUSTSEC-2026-0459.html)); this package is absent from both embedded executable inventories. Do not describe the whole workspace audit as clean. The separately running Node image was checked with SQLite 3.54.1. Re-audit if features, targets, sources or base images change; a previous clean executable result does not qualify a desktop build.

## Cache, Telemetry and Recovery

Complete captions have 48-hour sliding retention and a 256 MiB combined cache budget. Temporary pieces use a separately marked, owned directory guarded at 2 GiB; do not mount a library or backup directory there. The addon keeps no extra permanent original text-sidecar copy. Active entries are protected during cleanup.

Application telemetry retains daily aggregates for 14 days. Internal, external and unclassified installations are distinct; only completed full-caption delivery identifies an active installation. It is not a person count or TV-rendering proof. Failure counts keep only a phase and a fixed error code, never an error message. Extraction samples keep only a 256 MiB size class and transfer counts, never the installation, filename or exact size. The aggregate report contains no raw client IP, key, filename, subtitle text or private URL. Proxy/provider logging requires separate operator review.

The protected operator method `HostedState.revoke(token)` persists revocation and removes that installation's grants, quota and telemetry while retaining shared cache. There is no public cross-installation management endpoint. Provide an appropriate private administrative workflow before shared hosting.

`setup.py backup` stops only an idle managed service and streams the archive directly into age encryption. It restarts/rechecks the service on failure and preserves an image tag for recovery. Backup creation and a ciphertext checksum do not prove recovery: test decryption and isolated restoration with the recovery identity before an update. Keep the recovery private key separately; never commit it.

Use current compatible state for image rollback. Do not overwrite recent data, restore revoked keys or run old/new containers against the same state simultaneously. `adopt-image` only records an explicitly reviewed healthy manual update with the original mounts/user; it does not prove schema compatibility or perform deployment. No generic prune/cleanup is part of setup or recovery.

## Validation Scope

Maintainer checks cover clean public-source builds on Linux ARM64/AMD64 and isolated native torrent → complete SRT, source/track matching, cross-installation denial, revocation across restart, and registration failure/replay cases. The installer also has isolated filesystem/control-flow checks and an actual x86-64 install, rerun, separate-key creation, encrypted backup and restored-container check.

These checks use controlled inputs and are **not** an independent security audit, universal Samsung compatibility result, real public-signup qualification or public-load benchmark. No universal two-minute extraction guarantee is made. Useful private tests/recovery evidence are not included in the public source tree or images.

## Publication Checklist

Inspect tracked/staged files, history and the exact Docker/build distribution. Exclude real `.env` files, configuration, keys, account storage, private URLs, tests, fixtures, generated media, local reports, bytecode, compiled output and backups. Preserve third-party source/license notices. An ignore rule does not remove older commits or tracked files. Never merge private development history into this clean Community history; stop publication and coordinate rotation if credentials are found.
