# Development And Security

[User guide](../README.md)

## Local Checks

Use Node.js 24 and FFmpeg. Never use a production key or a viewer's media for development.

```sh
npm ci --ignore-scripts
npm run build
npm run typecheck
npm audit --omit=dev
git diff --check
```

The Docker build runs build, typecheck and the production dependency audit. The maintainer also runs a private regression suite before releases; it is not included in this repository or its Docker build context. A successful public build alone does not mean that private regression or TV playback validation ran. Runtime images do not include npm, tests or demonstration assets.

## How It Works

1. Stremio requests subtitles with a video ID and optional filename, size and hash.
2. The adapter matches a file in the single configured streaming service. It does not accept a request-supplied video origin.
3. Matching uses the filename/size or a bounded measured OpenSubtitles lookup checksum. Ambiguity is rejected; the checksum is not proof of authenticity.
4. The MKV parser discovers indexed text tracks. After selection, extraction first tries an unambiguous same-torrent SRT/ASS for a unique language track; otherwise it reads bounded MKV ranges. Text passes through FFmpeg into an atomic SRT cache. See [fast-path rules](FAST-PATH.md).
5. Signed links bind file, size, track, codec, language and index fingerprint. A completed cache can be served without extracting again.

No language is extracted ahead of selection. Listing reads metadata; the player's request for a selected track starts extraction. Automatic language selection by the player can issue that request too. No translation, video transcoding or OCR is performed.

## Resource Boundaries

The supplied `compose.yaml` caps the addon at 0.5 CPU, 384 MiB RAM and 96 processes. These are container limits, not the total memory needed by the host. Adjust them after measuring your deployment; additional CPU or RAM does not remove latency at the video origin.

- Configured-service bridge: one extraction active, up to two queued; duplicate requests share the same track job.
- Independent mode: eight total jobs including the active job, at most two per installation; source resolution, discovery and extraction share one fair worker.
- Up to twelve bounded caption readers for the configured streaming service or eight for the independent engine; the bridge permits two concurrent discoveries.
- Extraction budget: five minutes, 64 MiB requested bytes and 2,000 range requests.
- 16 concurrent subtitle transfers and a 16 MiB memory cache.
- Overload is rejected with HTTP 503 / `Retry-After`, not unlimited parallel work.

These are protective limits, not a guarantee of public-service capacity. Qualify new deployments with their own sources, networking and concurrency.

## Safety Requirements

- Preserve fixed-origin validation, partial-response bounds, total-size checks and redirect refusal.
- Feed FFmpeg subtitle text through pipes, not arbitrary network URLs.
- Keep complete and preview caches separate. A loaded preview is not a live subtitle feed.
- Keep track identity and checkpoint authentication intact. HMAC authentication is not encryption.
- Unverified legacy caches must never be promoted to the current verified-track namespace. Version 0.3.1 revalidates legacy routes under `text-subtitle-v3`.
- Keep access keys, config, caption text, viewing metadata and raw diagnostics out of Git, issues and logs.
- Never trust forwarded headers to grant access. `allowedClients` checks the actual socket peer before the installation key.
- A completed HTTP response is not evidence that a TV rendered text.

The operator must trust and protect the configured streaming service. Sharing one installation key is not multi-user authentication. Public hosting needs isolated configuration, credentials, quotas and a separate security review; it is not enabled by publishing a manifest.

## Distribution And Attribution

This repository distributes functional source, build files, documentation and required license notices. Test suites, generated media, demonstration endpoints, local diagnostics, backups and private configurations are kept outside the distributed tree. The configuration example is a required secret-free installation template, not a functional demo or an access credential.

Removing tests is a distribution policy, not a security boundary. Continue validating parser, conversion, identity, cache and HTTP behavior privately. Scan code, history and artifacts for secrets; excluding a directory now does not erase older commits.

`vendor/mkv-core` contains MIT-licensed parsing modules from [cryguy/mkv-subtitle-extractor](https://github.com/cryguy/mkv-subtitle-extractor), commit `dbe77e997de9d305d2b45b237352a3dec51b5bb5`. Retain [its license](../vendor/mkv-core/LICENSE) and [local patch notes](../vendor/mkv-core/PATCHES.md).

## Contributing

Keep changes focused. Describe reproduction steps without committing test media, private configurations or demonstration code. Include build/typecheck/audit results; maintainers validate changes in the separate regression suite. Distinguish synthetic checks, server integration checks and actual TV playback.

Do not submit private installation URLs, media files or account data. Coordinate sensitive findings privately with the maintainer rather than opening an issue containing access credentials.

The original project code is available under the [MIT license](../LICENSE). Dependency licenses remain applicable. Keep private validation and operator history separate from this distribution; review every published commit and artifact for secrets.
