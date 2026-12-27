# Community Docker Installation

[Home](../README.md) | [Portugues (Brasil)](HOSTED.pt-BR.md) | [Security](../SECURITY.md)

Install Samsung Subtitle Bridge Community on your own server. Its included torrent engine does not require a TV IP or paid debrid; the original Stremio application remains unchanged. Review [native remediation and remaining warnings](../SECURITY.md#native-dependency-status) before deployment. This guide does not launch a shared public service or submit an addon to the community catalog.

## 1. Prepare

These creation steps are for a fresh manual installation. If you already used `setup.py`, do not regenerate its configuration or keys; use the [setup guide](SETUP.md).

Use Linux ARM64 or x86-64 (AMD64), Docker Compose, storage enforcing Unix permissions, and a trusted HTTPS domain reachable by the TV. Native public-source builds and isolated torrent-to-SRT checks cover both 64-bit architectures; this does not guarantee every TV/file combination. 32-bit ARM/x86 are unsupported. Rust compilation can need more resources than the running container. For automated setup, use the [installer guide](SETUP.md).

The running service is limited to 1 CPU and 1 GiB RAM, with one active extraction. Allow at least 3 GiB for temporary data, plus build, image and backup space. These are resource limits, not a user-capacity guarantee.

```sh
git clone https://github.com/heyleao/samsung-subtitle-bridge-community.git
cd samsung-subtitle-bridge-community
install -d -m 700 private hosted-state hosted-pieces
cp config.hosted.example.json private/hosted.json
openssl rand -hex 32 > private/hosted-invite
openssl rand -hex 32
```

Edit `private/hosted.json`: set `token` to the last generated key and `publicBaseUrl` to your HTTPS domain. Keep `engineUrl` on loopback; **do not enter a TV IP**. `hosted-invite` is a separate private installation-creation code.

Verify `172.30.43.0/28` does not conflict with your network; otherwise adjust Compose and its gateway in `allowedClients`. These addresses authorize the direct proxy connection, not all viewers.

```sh
sudo chown -R 1000:1000 private hosted-state hosted-pieces
sudo chmod 700 private hosted-state hosted-pieces
sudo chmod 600 private/hosted.json private/hosted-invite
docker compose -f compose.hosted.yaml build hosted
docker compose -f compose.hosted.yaml up -d --no-build hosted
docker compose -f compose.hosted.yaml ps
curl --fail http://127.0.0.1:17020/health.json
```

The Docker target builds a fixed rqbit source revision with the included patch and lockfile. It does not use a maintainer's local binary or private image. Qualify this public recipe in your environment; it is not a certified prebuilt release. Do not bypass failed checks.

## 2. Configure HTTPS

Route your domain through the host's proxy to `http://127.0.0.1:17020`. Keep this port private. Never expose ports `11470` or `3030`.

Only publish read requests matching:

```text
^/[a-f0-9]{64}/(manifest[.]json|subtitles/(movie|series)/.*[.]json|subtitle/[a-f0-9]{64}/[a-f0-9]{64}([.]preview)?[.]srt)$
```

Keep `/health.json`, `/configure`, `/configure.js` and `/installations` off the public route. Provide a private administrative route for registration. Redact installation paths from proxy logs, disable subtitle buffering/cache and allow at least 400-second origin responses. Other intermediaries may impose their own timeouts. Never bypass TLS checks.

## 3. Install

1. Open `/configure` through the private administrative route, select a language and enter the contents of `private/hosted-invite`.
2. Open Stremio and confirm installation in the official desktop application.
3. On the TV, use the same account and synchronize addons.
4. Reopen the video and choose **Hospedado: … - Completa**.

Each installation receives a separate key. Do not distribute one personal key to every user or submit a keyed manifest to the public catalog. An exact, unambiguous MKV filename is required. ASS/SSA/SRT/WebVTT text is converted, not translated. No OCR, PGS or video transcoding. New subtitles can still take over two minutes when peers are slow. Only complete tracks are offered; an older preview already loaded in the player does not automatically expand.

## Fast Path

Selecting a unique indexed language track can first use a matching SRT/ASS from the same torrent. If it is absent, unsafe or invalid, the MKV path is retained. Normal source verification remains mandatory; the engine does not switch episode or edition to find subtitles. Keep `engineUrl`, invitation and installation keys unchanged. See [matching rules and limits](FAST-PATH.md).

## Stream Addons

`/configure` accepts up to five stream addons, one HTTPS manifest address per line. Only those are searched for the file being played; without a list, the default Torrentio is used. An address can be changed only by installing again.

- Only streams that name a torrent, a file index and a filename can be used. Ready-made links (debrid) are counted as `url_only` in the request log and never opened.
- Recognised debrid keys are removed from the address before it is stored.
- An address with an encoded private configuration is refused, because it may hold a credential. Set `HOSTED_ADDON_PRIVATE_CONFIG=1` to accept and store such addresses encrypted.
- Addresses are encrypted with a key derived from the invitation code. Keep that code in your backup: changing it makes the stored lists unreadable.

## 4. Measure And Update

### Storage And Cleanup

| Directory | Contents | Treatment |
| --- | --- | --- |
| `private` | Configuration and invitation code | Back up privately; never publish. |
| `hosted-state` | Installation keys/grants, SQLite and converted subtitles | Persist and back up; never share between unrelated services. |
| `hosted-pieces` | Temporary torrent pieces | Dedicated disposable directory, bounded to 2 GiB; not a media library. |

Completed subtitle cache has a 256 MiB budget and expires after 48 hours without access. Cleanup runs every minute and after jobs, protecting active entries. Subtitles may be gzip-compressed on disk; the server decompresses them before serving normal SRT to Stremio. No extra copy of the original text sidecar is retained by the addon. Do not manually delete SQLite or installation data to free cache space.

### Measurements And Updates

Private health reports contain daily aggregates retained for 14 days. Completed HTTP deliveries identify active installations, not unique people or confirmed rendering. Internal tests and external installations are separate; legacy unclassified installations are not presumed external. Failures are counted by phase (`request`, `limit`, `queue`, `resolve`, `discover`, `extract`, `deliver`) and a fixed error code such as `rate_limited` or `closed`; messages, paths and media names are never stored. The last 50 completed extractions keep a 256 MiB size class, downloaded MiB, range reads, cue count, duration and segment count, without installation, filename or exact size. Files up to 8 GiB are accepted by default (`SSB_MAX_MEDIA_GIB`, 1-32; extraction has room for up to 12 GiB); larger ones are rejected with a size class (`media_too_large_le3g`, `_le6g`, `_le12g`, `_gt12g`). A torrent whose swarm sends no file list within 60 s (`SSB_METADATA_TIMEOUT_S`, 5-60), or no MKV header in three reads of 20 s (`SSB_DISCOVERY_READ_ATTEMPTS`, 1-3; `SSB_DISCOVERY_READ_TIMEOUT_S`, 1-20), is answered as `source_swarm_unavailable`. While the engine is otherwise idle, a swarm that missed the file-list wait is asked again for up to 2 minutes more (`SSB_LATE_METADATA_S`, 0-300, 0 turns it off), again after a short pause if rqbit gives up early; any new request cancels that at once. Only the .torrent file is kept (32 files, 8 MiB, 6 h), so the next request for that source opens it without waiting. The container log counts each such ask as `late_metadata` with `cached`, `cancelled` or `timed_out`, the seconds spent, the number of asks and rqbit's last refusal status. When the 2 GiB piece cache reaches 1.5 GiB during an extraction, the validated captions stay in the checkpoint, the torrent and its pieces are dropped, and the extraction resumes in a new segment (at most 8). A track may have up to 6,000 indexed captions; 12 range reads run in parallel; on a slow swarm a timed-out caption group goes back to the queue (up to 4 times) and the parallel reads halve, down to 2. Queued catalogs run before queued extractions; the active job is never interrupted. Right after a catalog, when nothing else is queued, the track in the installation's language (Brazilian first for Portuguese, never forced/signs tracks) is prepared in the background; this uses a service-wide budget of 4 per hour, not the installation's quota, and stops as soon as anyone asks for other work (its checkpoint is kept). Installations set to all languages are never prepared. If a source's swarm delivers nothing while reading the index, up to two other sources with the same name and size are tried. Untagged (`und`) tracks are labelled from their track name or, after the first extraction, from their text ("detectado"); this changes only the label, never the cached caption. Failures (ambiguous or non-MKV source, file too large, swarm not delivering, hourly limit, no track in the installation's language) list nothing; the reason is in the request log. A notice entry looked like a subtitle that fails to load on the TV. A request with the file name only, which several torrents may share, lists the subtitles of the one file of that episode and name that already has them (logged as `hit: name_only_cache_hit`); nothing is searched or extracted on the name alone. The engine downloads at up to 24 MiB/s with 48 peers by default; operators can lower or raise these with `SSB_DOWNLOAD_MIBPS` (1-64) and `SSB_PEER_LIMIT` (8-96). Metrics stay on your server. Each installation gets 30 new searches an hour (`SSB_SEARCHES_PER_HOUR`, 1-120); the TV's second request for the same episode within 10 minutes is not charged again, and a spent limit lists nothing.

Compare cache hits, queue wait, source resolution, discovery, extraction and delivery separately. Histogram buckets estimate percentile bounds, not exact percentiles. The first byte of a pending response is not subtitle-ready time.

Before updating, preserve the image and make a consistent backup:

For a script-managed deployment, first set `export COMPOSE_PROJECT_NAME=samsung-subtitles-community` in this terminal. Keep that value for every Compose command below. After a reviewed compatible update/rollback, use `setup.py adopt-image --accept-reviewed-image` to record the running image without changing keys or data.

```sh
stamp="$(date +%Y%m%d-%H%M%S)"
backup="../ssb-hosted-backups/$stamp"
rollback_image="samsung-subtitle-bridge:hosted-rollback-$stamp"
sudo install -d -m 700 "$backup"
docker image tag "$(docker inspect --format '{{.Image}}' samsung-subtitle-bridge-hosted)" "$rollback_image"
printf '%s\n' "$rollback_image" | sudo tee "$backup/image.txt" >/dev/null
git rev-parse HEAD | sudo tee "$backup/source-commit.txt" >/dev/null
docker compose -f compose.hosted.yaml stop hosted
sudo tar -czf "$backup/state.tar.gz" private hosted-state compose.hosted.yaml
sudo gzip -t "$backup/state.tar.gz"
docker compose -f compose.hosted.yaml start hosted
```

Test restoration in an isolated directory before replacing the image:

```sh
restore="$backup/restore-check"
sudo install -d -m 700 "$restore"
sudo tar -xzf "$backup/state.tar.gz" -C "$restore"
sudo test -s "$restore/private/hosted.json"
sudo test -s "$restore/hosted-state/hosted.sqlite"
docker run --rm --network none --read-only --user 1000:1000 \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --mount "type=bind,src=$(sudo realpath "$restore/hosted-state"),dst=/restore" \
  --entrypoint node "$rollback_image" -e '
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync("/restore/hosted.sqlite");
const rows = db.prepare("PRAGMA integrity_check").all();
db.prepare("SELECT count(*) FROM installations").get();
db.prepare("SELECT count(*) FROM grants").get();
db.close();
if (rows.length !== 1 || rows[0].integrity_check !== "ok") throw Error("Invalid backup");
console.log("SQLite OK");'
```

This checks the restored SQLite database, never live state. Backups contain keys and require private or encrypted storage. Do not back up disposable `hosted-pieces` or mount a library/backup directory there. If any backup or validation command fails, restart the existing service and stop the update.

After reviewing the release and preserving local changes, run in order and stop on any failure:

```sh
git pull --ff-only
docker compose -f compose.hosted.yaml build hosted
docker compose -f compose.hosted.yaml up -d --no-deps --no-build hosted
docker compose -f compose.hosted.yaml ps
curl --fail http://127.0.0.1:17020/health.json
```

Verify health, HTTPS and actual TV rendering. Server improvements reach clients on subsequent requests; manifest changes may need synchronization and reopening a video. Reinstallation is not normally necessary.

For a compatible image-only rollback preserving current state:

```sh
rollback_image="$(sudo cat "$backup/image.txt")"
SSB_HOSTED_IMAGE="$rollback_image" docker compose -f compose.hosted.yaml up -d --no-deps --no-build hosted
```

In a new terminal, set `backup` to the chosen backup directory before reading `image.txt`. Keep each versioned rollback tag intact.

Do not restore revoked keys or overwrite recent state with an old backup. Incompatible migrations require a separate recovery plan. Never restart all Docker services or prune volumes, rollback images or backups as part of this update.

[Support the project on Buy Me a Coffee](https://buymeacoffee.com/hey_leao). Donations are optional and do not unlock features.
