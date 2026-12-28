# Development And Security

[User guide](../README.md)

## Local Checks

Use Linux ARM64/x86-64, Node.js 24, FFmpeg and Python 3.11+ for installer work. Never use a production key or a viewer's media for development. The Community Docker target is `hosted`; the setup script builds it explicitly.

```sh
npm ci --ignore-scripts
npm run build
npm run typecheck
npm run check
npm audit --omit=dev
python3 setup.py --help
python3 -c "import ast; from pathlib import Path; ast.parse(Path('setup.py').read_text()); print('setup syntax OK')"
git diff --check
```

The Docker build runs build, typecheck and the production dependency audit. The maintainer also runs a private regression suite before releases; it is not included in this repository or its Docker build context. A successful public build alone does not mean that private regression or TV playback validation ran. Runtime images do not include npm, tests or demonstration assets.

## How It Works

1. Stremio requests subtitles with a video ID and optional filename, size and hash.
2. The source provider, or up to five stream addons chosen by the installation, and the loopback torrent adapter identify the exact media. Client-supplied engine origins, arbitrary video URLs and private-peer bypasses are not accepted.
3. Matching uses exact filename/size and bounded OpenSubtitles lookup-checksum verification when needed. Ambiguity is rejected; that checksum is a lookup aid, not proof of authenticity.
4. The MKV parser discovers indexed text tracks. After selection, extraction first tries an unambiguous same-torrent SRT/ASS for a unique language track; otherwise it reads bounded MKV ranges. Text passes through FFmpeg into an atomic SRT cache. See [fast-path rules](FAST-PATH.md).
5. Track keys bind the media and subtitle identity. Each installation must independently receive a caption grant before download; a known cache key alone grants nothing. Complete matching captions can be reused without extracting again.

No language is extracted ahead of selection. Listing reads metadata; the player's request for a selected track starts extraction. Automatic language selection by the player can issue that request too. No translation, video transcoding or OCR is performed.

## Resource Boundaries

The Community `compose.hosted.yaml` caps the service at 1 CPU, 1 GiB RAM and 96 processes. Build requirements are higher than idle runtime usage. ARM64 and AMD64 source builds and isolated native torrent-to-SRT tests are qualified separately; that is not a claim about every TV, source or public workload.

- Eight total jobs including the active job, at most two per installation; source resolution, discovery and extraction share one fair worker. Queue wait expires after two minutes.
- Eight bounded caption readers for the independent engine.
- Extraction budget: five minutes, 64 MiB requested bytes and 2,000 range requests.
- At most 64 HTTP connections; HTTP and cold-work quotas are per installation. Uncached catalogs and extractions are limited to six each per hour per installation. A search that finds no usable source is not charged to the catalog quota; it has its own limit of twelve per hour.
- At most 128 text tracks are read from one MKV and 32 listed, the installation's languages first (all of them when it chose every language).
- Complete caption cache: 256 MiB, 48-hour sliding retention; pieces: 2 GiB in a separately owned directory.
- Overload is rejected with bounded failures and `Retry-After`, not unlimited parallel work. See the queue/state implementation for the exact status classification.

- A source whose printed size is clearly over the size limit (in either unit, with 3% margin) is not opened; the request gets the usual too-large answer at once. A source chosen earlier is reopened as it is. When the engine's wait for a torrent's file list runs out, the error is `source_swarm_unavailable` (no peer sent it), not `torrent_backend_unavailable`. The request log counts both cases as `oversized` and `silent`.
- A file whose track list has no text subtitle (none at all, or image subtitles only) is answered from that list: the index at the end of the file is not read and the torrent is dropped at once. The empty result is kept like any other. An MKV whose text tracks have no index is kept as empty for 6 hours, then read again. The request log's `gap` says why nothing is listed in the viewer's languages: `no_subtitles`, `image_only`, `unindexed`, `no_user_language`, or `empty_unclassified` for results stored before this.
- When no listed source is the requested file, the file lists of at most 4 torrents listed without one are read from the swarm, in parallel, within 4 seconds in all; nothing is downloaded or added to the engine. Lists are remembered for 6 hours, failures for 10 minutes.
- Chosen stream addons are asked in parallel, 12 seconds and 4 MiB each; one that fails loses only its own entries.

These are protective limits, not a guarantee of public-service capacity. Qualify new deployments with their own sources, networking and concurrency.

## Safety Requirements

- Preserve fixed-origin validation, partial-response bounds, total-size checks and redirect refusal.
- Stream addon addresses are user input that the server contacts. Accept only HTTPS names on the default port, check every resolved address on the socket that is used, and refuse redirects (`src/stream-addons.ts`).
- Those addresses can carry credentials. Recognised debrid keys are removed, unreadable configuration is refused, and the rest is stored with AES-256-GCM under a key derived from the invite secret. Never log or return an address; name it by its position. Changing the invite secret makes stored lists unreadable.
- Feed FFmpeg subtitle text through pipes, not arbitrary network URLs.
- Public caption responses wait for complete tracks, including retained old preview URL shapes. A subtitle already loaded by the player does not grow.
- Keep track identity and checkpoint authentication intact. HMAC authentication is not encryption.
- Never promote unverified captions into the verified namespace. Preserve source/track identity checks and independent installation grants during migrations.
- Keep access keys, config, caption text, viewing metadata and raw diagnostics out of Git, issues and logs.
- Never trust forwarded headers to grant access. `allowedClients` checks the actual socket peer before the installation key.
- A completed HTTP response is not evidence that a TV rendered text.

Sharing an installation key shares that installation's authority. Public hosting requires fresh isolated state, restricted HTTPS ingress, real anti-bot integration, revocation operations and native dependency review; publishing the source or passing mocked tests does not launch it. The ringbuf advisory is remediated with stable 0.6.0; executable inventories and the remaining maintenance warnings are documented in SECURITY.md. Review stable third-party releases even without a new alert; do not silently substitute RC/nightly builds or bypass compatibility checks.

`setup.py` changes only the local Community stack. It requires root for mutations, locks concurrent operations, refuses foreign containers/manual data and remote Docker contexts, generates secrets under permission-checked private storage and keeps loopback invitation requests off environment proxies. Backup streams into age encryption, restarts the service on failure and does not claim restoration verification. `adopt-image` records only an explicitly reviewed healthy manual update; it is not an upgrade or data migration.

## Distribution And Attribution

This repository distributes functional source, build files, documentation and required license notices. Test suites, generated media, demonstration endpoints, local diagnostics, backups and private configurations are kept outside the distributed tree. The configuration example is a required secret-free installation template, not a functional demo or an access credential.

Removing tests is a distribution policy, not a security boundary. Continue validating parser, conversion, identity, cache and HTTP behavior privately. Scan code, history and artifacts for secrets; excluding a directory now does not erase older commits.

`vendor/mkv-core` contains MIT-licensed parsing modules from [cryguy/mkv-subtitle-extractor](https://github.com/cryguy/mkv-subtitle-extractor), commit `dbe77e997de9d305d2b45b237352a3dec51b5bb5`. Retain [its license](../vendor/mkv-core/LICENSE) and [local patch notes](../vendor/mkv-core/PATCHES.md).

## Contributing

Keep changes focused. Describe reproduction steps without committing test media, private configurations or demonstration code. Include build/typecheck/audit results; maintainers validate changes in the separate regression suite. Distinguish synthetic checks, server integration checks and actual TV playback.

Do not submit private installation URLs, media files or account data. Coordinate sensitive findings privately with the maintainer rather than opening an issue containing access credentials.

The original project code is available under the [MIT license](../LICENSE). Dependency licenses remain applicable. Keep private validation and operator history separate from this distribution; review every published commit and artifact for secrets.
