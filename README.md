# Samsung Subtitle Bridge

Embedded subtitles for the original Stremio app on Samsung TVs, delivered as external SRT files. No modified TV app or firmware required.

[Portugues (Brasil)](docs/README.pt-BR.md) | [Install with Docker](docs/INSTALL.md) | [Troubleshooting](docs/TROUBLESHOOTING.md)

<a href="https://buymeacoffee.com/hey_leao"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Support Samsung Subtitle Bridge on Buy Me a Coffee" width="240"></a>

## What It Does

- Extracts embedded ASS, SSA, SRT and WebVTT text tracks from supported MKV files.
- Lists the languages actually present in the file; it does not translate subtitles.
- Converts the text to SRT, removes unsupported formatting codes and caches the result.
- Keeps the original Stremio app, account and installed addons unchanged.

**Beta, self-hosted.** Portuguese playback has been confirmed on a Samsung TV. Compatibility depends on the file and player; not every MKV is supported.

## Before You Install

You need a Linux host with Docker Compose, a trusted HTTPS address reachable by the TV, and access from that host to the Stremio streaming service holding the exact video being watched.

**This is not a standalone subtitle provider.** Installing the manifest alone is not enough: the bridge must reach your video origin. One deployment connects to one configured streaming service. Do not expose that streaming service to the internet.

No GPU is needed. The bridge processes subtitle text, not the video.

## Get Started

1. [Install the Docker service](docs/INSTALL.md).
2. Open your private installation page and install the addon in Stremio on the computer.
3. Sign in to the same Stremio account on the TV and synchronize addons.
4. Reopen the video and select the embedded subtitle language marked **Completa**.

Keep your installation URL private. It contains an access key; never submit a personal installation link to a public catalog.

## Loading Subtitles

Select a language marked **Completa** to start extracting that track. Browsing the subtitle list does not start extraction. Only the complete SRT is delivered; the original player does not support a growing subtitle buffer.

Prepared tracks use the cache. First-use time depends on the video source and peer availability, so a two-minute load time cannot be guaranteed. Server-side updates do not require reinstalling the addon when its installation URL stays the same. Fully exit and reopen Stremio if its subtitle list is stale.

## Current Limits

- Requires a direct subtitle index in the MKV. Files without it are not supported.
- Text subtitles only; no PGS/VobSub image subtitles, OCR or translation.
- ASS styling, fonts, animation and positioning are not preserved in SRT.
- No guarantee of automatic subtitle refresh in the original player.
- No shared public hosted service yet. Each self-hosted installation needs its own configuration and key.

## Help And Contributions

- [Installation and safe updates](docs/INSTALL.md)
- [Common problems](docs/TROUBLESHOOTING.md)
- [Development, architecture and security](docs/DEVELOPMENT.md)
- [Report a problem](https://github.com/heyleao/samsung-subtitle-bridge-community/issues), without private URLs, account details or copyrighted media.

Contributions through [Buy Me a Coffee](https://buymeacoffee.com/hey_leao) help maintain the project and future hosting. Donations are optional and do not unlock features.

Licensed under [MIT](LICENSE). Third-party code retains its own license notices. Independent project, not affiliated with Samsung or Stremio. Use only media you are authorized to access.
