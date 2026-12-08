# Community Troubleshooting

[Home](../README.md) | [Português (Brasil)](TROUBLESHOOTING.pt-BR.md) | [Setup guide](SETUP.md)

## Setup or Build Fails

For a script-managed installation:

```sh
sudo python3 setup.py check
sudo python3 setup.py status
```

The installer needs Linux ARM64/x86-64, local Docker Engine/Compose and Python 3.11+. It refuses remote Docker contexts, other architectures, conflicting ports/networks, foreign containers and existing manual data. Storage must enforce Unix permissions. Do not use `chmod 777`, replace someone else's container or remove a running setup lock.

The native source build can take several minutes and needs more disk/RAM than the running service. A failed build is not a reason to disable type checks, dependency auditing or TLS verification. Preserve the existing image/data and inspect diagnostics locally.

## Cannot Install in Stremio

1. Confirm the local service is healthy. Local health is not proof HTTPS works.
2. Configure the [restricted HTTPS routes](HOSTED.md#2-configure-https). Public `/health.json`, `/configure` and `/configure.js` must return 404; do not expose the full backend.
3. Run `sudo python3 setup.py check-https` for a script installation. It checks the generated private manifest without printing its key.
4. Open the generated private installation page on the computer running Stremio. A bare hostname/port is not a manifest. Do not share the page.

The private `/configure` page uses the separate operator invitation code and should only be reached through a private administrative route. It is not the public signup page of a launched service.

`client_not_allowed` means the actual proxy socket address is not allowed. Authorize only the intended connector; do not allow all client addresses or trust arbitrary forwarded headers. For script-managed manual updates, retain `COMPOSE_PROJECT_NAME=samsung-subtitles-community` as described in the setup guide.

## Installed on the Computer, Missing on the TV

Use the same Stremio account, synchronize addons on the TV and fully reopen the app/video if the list is stale. Confirm that the TV reaches the configured trusted HTTPS domain. Do not change the TV IP: the Community engine does not use it.

## No Subtitle Options

The source must be an unambiguous supported MKV with indexed text tracks. Filename, size and hash help identify the exact file; a title alone is not enough. An external SRT/ASS fast path still requires a usable indexed embedded track in this version.

| Error | Meaning / next step |
| --- | --- |
| `exact_mkv_filename_required` | The player did not provide the required exact MKV filename. Reinstalling cannot supply missing source identity. |
| `ambiguous_source` / `source_fingerprint_mismatch` | The engine cannot safely select the exact source. Without the client's video hash (Samsung TVs send only the filename), several torrents sharing the exact filename are accepted only when the provider prints the same size for all of them and the real file matches it; different encodes with the same name are refused. Use an unambiguous matching source; it will not guess another episode/remux. |
| `direct_subtitle_index_required` | This file lacks a usable direct subtitle index. Another file may be compatible. |
| `reopen_episode_required` | Reopen the video to renew an older catalog's source context. Complete cached captions remain usable. |
| `queue_full` / `user_queue_full` / `rate_limited` | Retry after the indicated delay. Do not bypass limits or start many parallel selections. |

## Option Appears, but Text Is Missing

Select the desired **Completa** track and test during dialogue; legitimate subtitle gaps can exist. New extraction may take minutes. After the complete track is ready, **None → the desired language** or reopening the video can clear a failed request retained by the player. This is not a universal fix and no live/growing subtitle buffer is provided.

Only text tracks are supported. PGS/VobSub images, OCR and translation are not implemented; ASS styling/fonts/positioning are not preserved in SRT. Report a persistent failure rather than clearing the TV's data or changing its firmware.

## Slow First Extraction or Storage Growth

Peer availability and network reads often dominate first-use time. The [same-torrent fast path](FAST-PATH.md) can use an unambiguous separate SRT/ASS; otherwise the MKV path remains. A larger CPU does not guarantee a result under two minutes.

Community runs one fair worker, eight total jobs including the active job and at most two per installation. Complete subtitles use a 256 MiB, 48-hour sliding cache. Temporary pieces are separately bounded at 2 GiB. Keep `hosted-state` persistent; never delete SQLite, installation records or grants to free cache space.

## Report Safely

Include addon/app versions, TV model, language/format if known, action, approximate wait and the error code. Separate installation failures, missing options and missing text. Never attach a private manifest/subtitle URL, key, config, account credentials, video, subtitle transcript or raw proxy/status logs. Review screenshots for secrets first.
