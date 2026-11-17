# Samsung Subtitle Bridge

Embedded subtitles for the original Stremio app on Samsung TVs, delivered as external SRT files. No modified TV app or firmware required.

[Portugues (Brasil)](docs/README.pt-BR.md) | [Install with Docker](docs/INSTALL.md) | [Independent mode](docs/HOSTED.md) | [Security](SECURITY.md)

<a href="https://buymeacoffee.com/hey_leao"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Support Samsung Subtitle Bridge on Buy Me a Coffee" width="240"></a>

## What It Does

- Extracts embedded ASS, SSA, SRT and WebVTT text tracks from supported MKV files.
- Lists the languages actually present in the file; it does not translate subtitles.
- Converts the text to SRT, removes unsupported formatting codes and caches the result.
- Keeps the original Stremio app, account and installed addons unchanged.

**Beta, self-hosted.** Portuguese playback has been confirmed on a Samsung TV. Compatibility depends on the file and player; not every MKV is supported.

## Before You Install

Choose one deployment mode. Both need Linux, Docker Compose and trusted HTTPS reachable by the TV.

| Mode | Video origin | Guide |
| --- | --- | --- |
| Configured streaming service | Your Stremio streaming service, reachable privately; a fixed/reserved device IP is recommended. | [Install the bridge](docs/INSTALL.md) |
| Independent, experimental | Torrent engine inside the container; no TV IP or paid debrid. ARM64 qualification and security restrictions apply. | [Independent self-hosting](docs/HOSTED.md) |

The default bridge connects to one configured streaming service. Do not expose that streaming service to the internet. The optional [independent torrent mode](docs/HOSTED.md) does not require a TV IP or paid debrid. It is an experimental, invitation-only deployment for operators, not an open hosted service.

No GPU is needed. The bridge processes subtitle text, not the video.

## Get Started

1. [Install the Docker service](docs/INSTALL.md).
2. Open your private installation page and install the addon in Stremio on the computer.
3. Sign in to the same Stremio account on the TV and synchronize addons.
4. Reopen the video and select the embedded subtitle language marked **Completa**.

Keep your installation URL private. It contains an access key; never submit a personal installation link to a public catalog.

## Complete Subtitles

The regular subtitle list offers only **Completa**, the complete extracted track. First-use time depends on source and peer availability, so a two-minute load time cannot be guaranteed; cached results are much faster. A request waits for the full track instead of returning a prefix that ends during playback.

Listing languages reads media metadata only; it does not start caption extraction. Extraction begins when the player requests the selected track. Only that track is prepared, with no automatic Portuguese pre-extraction. A complete cached track is reused without extracting it again. The addon sees subtitle requests, not remote-control clicks; the player's own automatic language selection can also request a track.

Server-side updates do not require reinstalling the addon when its installation URL stays the same. Fully exit and reopen Stremio if its subtitle list is stale.

Older preview URLs remain valid but now wait for the same complete track. A partial subtitle already loaded by the player cannot be replaced by changing the server: select **Completa** once or reopen the video. This is not live/incremental subtitle rendering and does not require a modified Stremio client.

## Same-Torrent Fast Path

After selecting a unique indexed language track, the addon prefers a safely matched SRT/ASS in the same torrent and falls back to MKV extraction. It does not download sidecars while listing languages. No new configuration, key or client installation is needed. See [matching rules and limits](docs/FAST-PATH.md).

## Current Limits

- Requires a direct subtitle index in the MKV. Files without it are not supported.
- Text subtitles only; no PGS/VobSub image subtitles, OCR or translation.
- ASS styling, fonts, animation and positioning are not preserved in SRT.
- No guarantee of automatic subtitle refresh in the original player.
- No shared public hosted service yet. Each self-hosted installation needs its own configuration and key.

## Independent Mode And Privacy

The independent backend is now available as source, with a separate Docker build and [self-hosted instructions](docs/HOSTED.md). It uses one fair worker, bounded storage, separate installation keys and per-installation caption grants. Shared cache is only for matching media; keys, language preferences and permissions are not shared. The private maintainer tests include cross-installation access denial and revocation across restart.

**Security gate:** its native dependency still includes [RUSTSEC-2026-0293](https://rustsec.org/advisories/RUSTSEC-2026-0293.html). See [the assessment and release limits](SECURITY.md). Public signup is not enabled. Publishing source is not a clean security-audit or public-capacity claim.

Optional operator measurements retain daily aggregates for 14 days: successful deliveries, cache hits, queue and extraction latency. Manifest checks do not count as viewers. No IPs, account credentials, media names or private URLs are included. Metrics stay on the operator's server; this project does not phone home.

## Help And Contributions

- [Installation and safe updates](docs/INSTALL.md)
- [Common problems](docs/TROUBLESHOOTING.md)
- [Development, architecture and security](docs/DEVELOPMENT.md)
- [Report a problem](https://github.com/heyleao/samsung-subtitle-bridge-community/issues), without private URLs, account details or copyrighted media.

Contributions through [Buy Me a Coffee](https://buymeacoffee.com/hey_leao) help maintain the project and future hosting. Donations are optional and do not unlock features.

Licensed under [MIT](LICENSE). Third-party code retains its own license notices. Independent project, not affiliated with Samsung or Stremio. Use only media you are authorized to access.
