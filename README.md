# Samsung Subtitle Bridge Community

Self-hosted subtitles for the original Stremio app on Samsung TVs. Converts supported embedded text tracks to complete external SRT files, without changing the TV app or firmware.

[Português (Brasil)](docs/README.pt-BR.md) | [Como usar (pt-BR)](docs/COMO-USAR.md) | [Install](docs/SETUP.md) | [Security](SECURITY.md)

<a href="https://buymeacoffee.com/hey_leao"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Support Samsung Subtitle Bridge Community" width="240"></a>

## Install on Your Server

1. Run the [setup script](docs/SETUP.md) on your server.
2. Open the generated private installation page and confirm it in Stremio on your computer.
3. Use the same account on the TV, synchronize addons and select a subtitle marked **Completa**.

Requires Linux ARM64 or x86-64, Python 3.11+, Docker Compose and trusted HTTPS. The included torrent engine does not require a TV IP, paid debrid or GPU.

## Privacy

- Each installation has its own key, preferences, quotas and subtitle permissions. One installation's key does not grant access to another's subtitles.
- Matching public-media subtitles can reuse the cache, but access still requires that installation's own permission. This is not a private media vault.
- Keep installation links, configuration and credentials private. Never submit a keyed manifest to a public catalog.

## Compatibility

Text subtitles in indexed MKV files only; no image subtitles, OCR or translation. Only the requested track is extracted. A matching SRT/ASS in the same torrent is preferred; otherwise extraction uses the MKV. First-use time depends on the source.

**Limited beta:** ringbuf is pinned to stable 0.6.0. Review the [native audit and remaining maintenance warnings](SECURITY.md#native-dependency-status); unrestricted public hosting still requires separate qualification.

[Troubleshooting](docs/TROUBLESHOOTING.md) | [Report a problem](https://github.com/heyleao/samsung-subtitle-bridge-community/issues) | [MIT license](LICENSE)

Independent project, not affiliated with Samsung or Stremio. Use only media you are authorized to access. Donations are optional.
