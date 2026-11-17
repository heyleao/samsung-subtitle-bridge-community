# Install With Docker

[Back to overview](../README.md) | [Portugues (Brasil)](INSTALL.pt-BR.md)

These steps target a Linux host with Docker Engine and the [Docker Compose plugin](https://docs.docker.com/compose/install/). Run the commands in the same terminal.

**This guide uses your configured video service.** For a torrent engine without a TV IP, use the [independent guide](HOSTED.md) and review its security gate. Do not combine both Compose files as one installation.

## 1. Check Your Setup

- Your TV and computer use the same Stremio account.
- The Docker host can reach the Stremio streaming service containing the video, usually on port `11470`. This may run on a TV or another device; use the service actually supplying the file. Another empty Stremio service will not work.
- You have a trusted HTTPS domain for this addon and an existing reverse proxy or tunnel running on the Docker host. Configuring the domain/certificate is a prerequisite, not something the addon does automatically.
- Docker network `172.30.42.0/28` does not overlap your networks. If it does, choose an unused subnet in `compose.yaml` and update its gateway in `allowedClients` as well.

Keep the streaming service private. A remote VM needs a private route to it; moving this container to a VM does not create that route.

## 2. Download And Configure

```sh
git clone https://github.com/heyleao/samsung-subtitle-bridge-community.git samsung-subtitle-bridge
cd samsung-subtitle-bridge
install -d -m 700 private
mkdir -p state
cp config.example.json private/config.json
openssl rand -hex 32
```

Save the generated key privately, then edit `private/config.json` with your text editor. Change only these three fields for the supplied Compose setup:

| Field | What to enter |
| --- | --- |
| `engineUrl` | Actual streaming-service IPv4 and port, such as `http://192.168.1.2:11470/`. Not `localhost`, a hostname, a video link or an addon URL. |
| `publicBaseUrl` | Your HTTPS origin, such as `https://subtitles.example.com/`, without a path or key. |
| `token` | The 64-character hexadecimal key you just generated. |

Leave the remaining fields as provided. In particular, `allowedClients` lists the local connector's socket addresses, not all viewers' public IPs. The optional `supportUrl` is the public donation link, never a private installation URL.

The container runs as UID/GID `1000:1000`. On a standard Linux filesystem:

```sh
sudo chown 1000:1000 private/config.json state
sudo chmod 600 private/config.json
sudo chmod 700 state
```

Do not use `chmod 777`. Storage must enforce these permissions. The private config and subtitle cache must stay out of Git and public backups.

## 3. Start The Service

```sh
docker compose build addon
docker compose up -d --no-build addon
docker compose ps
curl --fail http://127.0.0.1:17019/health.json
```

Continue only when the container is healthy and the last command returns `"status":"ok"`. Health confirms the HTTP service is running, not that it can extract a particular video.

The first build may take time: it installs dependencies, compiles the code, checks types and audits production dependencies. The maintainer's test suite is kept separately and is not distributed in this repository. If the build fails, fix the error rather than bypassing the checks.

## 4. Connect HTTPS

In your existing host-side reverse proxy or tunnel, route the domain from `publicBaseUrl` to:

```text
http://127.0.0.1:17019
```

Keep port `17019` bound to loopback as supplied. Do not open streaming port `11470` to the internet. A proxy in another container needs a separately reviewed network configuration; its `127.0.0.1` is not the host.

Use a certificate trusted by the TV. Disable proxy buffering/caching for subtitle responses and allow long responses (at least 330 seconds at the origin proxy). Any intermediary may impose additional time limits. Avoid logging private URL paths, which contain access keys.

Check `https://YOUR_DOMAIN/health.json`. It should return the same health result over verified HTTPS. Do not bypass certificate errors.

## 5. Install In Stremio

1. On the computer, open `https://YOUR_DOMAIN/YOUR_KEY/configure`, replacing both placeholders locally.
2. Click **Instalar no Stremio** and confirm the installation in the official desktop app.
3. On the TV, sign in to the same account and choose **Synchronize addons**.
4. Reopen the video and choose the embedded subtitle language marked **Completa**.

The first extraction may take minutes. The addon offers complete tracks and waits for preparation to finish. An older preview already loaded by the player will not grow automatically: select **Completa** once or reopen the video.

Do not publish the manifest URL or use it as a community listing. Anyone with your key can access this installation's prepared subtitles and status.

## Fast Path

When the selected track has an unambiguous SRT/ASS beside the video in the same torrent, that file is preferred. Otherwise the MKV path remains available. No configuration change or extra addon is needed. See [matching rules, filenames and limits](FAST-PATH.md).

## Update Without Reinstalling

Users normally receive server-side changes on their next request. They do not need to reinstall Stremio or this addon. Manifest changes may require synchronizing addons and reopening the video. A changed domain or key requires updating the installation link.

For an operator update, make a consistent backup and keep the current image first. These commands assume the supplied single Compose file and local image setup; preserve any overrides or environment files if you customized it.

```sh
stamp="$(date +%Y%m%d-%H%M%S)"
backup="../ssb-backups/$stamp"
rollback_image="samsung-subtitle-bridge:rollback-$stamp"
sudo install -d -m 700 "$backup"
docker image tag "$(docker inspect --format '{{.Image}}' samsung-subtitle-bridge)" "$rollback_image"
printf '%s\n' "$rollback_image" | sudo tee "$backup/image.txt" >/dev/null
git rev-parse HEAD | sudo tee "$backup/source-commit.txt" >/dev/null
docker compose stop addon
sudo tar -czf "$backup/state.tar.gz" private state compose.yaml
sudo gzip -t "$backup/state.tar.gz"
docker compose start addon
```

Run each command in order and check it succeeds. If backup verification fails, restart the existing service and stop the update. The backup contains your key and subtitles; keep it private.

Test restoration in an isolated directory before replacing the image:

```sh
restore="$backup/restore-check"
sudo install -d -m 700 "$restore"
sudo tar -xzf "$backup/state.tar.gz" -C "$restore"
sudo test -s "$restore/private/config.json"
```

Then read the target version's changes, keep local edits intact, and update:

```sh
git pull --ff-only
docker compose build addon
docker compose up -d --no-deps --no-build addon
docker compose ps
curl --fail http://127.0.0.1:17019/health.json
```

Do not deploy after a failed pull or build. Check HTTPS and an actual subtitle on the TV after updating. No Docker daemon restart is needed.

### Roll Back

For a compatible update without data migration:

```sh
rollback_image="$(sudo cat "$backup/image.txt")"
SSB_IMAGE="$rollback_image" docker compose up -d --no-deps --no-build addon
docker compose ps
```

This switches only the addon image and keeps current data. Check health, HTTPS and playback again. Do not automatically restore an old data backup or a revoked key. Versions with incompatible data changes need their own migration/rollback plan before deployment.

Each update preserves its own rollback tag in `image.txt`. In a new terminal, set `backup` to the chosen backup directory before reading that file. Do not overwrite tags or delete recovery images/backups.
