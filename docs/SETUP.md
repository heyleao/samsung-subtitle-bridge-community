# Install with the Setup Script

[Home](../README.md) | [Português (Brasil)](SETUP.pt-BR.md) | [Manual installation](HOSTED.md)

The script configures the Community service on your own Linux server. It generates private keys, builds the image, starts only this service, checks health and creates the first private Stremio installation. It does not install Docker, change DNS/firewalls or configure an existing reverse proxy.

## Requirements

- Linux ARM64 (`aarch64`) or x86-64 (`amd64`, Intel/AMD), Python 3.11+, Docker Engine and Docker Compose.
- At least 8 GiB free for building and runtime data. Compilation can require more memory than the 1 GiB running-service limit.
- A checkout on storage enforcing Unix permissions. FAT/exFAT and permissive NTFS mounts are rejected for private configuration/data.
- Your own hostname and trusted HTTPS proxy, configured separately using the manual.

32-bit ARM and 32-bit x86 are not supported. Docker does not convert arbitrary native binaries between architectures. The fixed official base images provide ARM64 and AMD64 variants; the engine is compiled for the local platform. Remote Docker daemons and cross-architecture emulation are refused.

**Limited beta:** read [SECURITY.md](../SECURITY.md), including native remediation, remaining maintenance warnings and hosting limits. The installer requires explicit acknowledgement and never enables public signup or submits a manifest to a catalog.

## Install

Clone the repository and review `setup.py` before running it. Do not pipe a remote installer into a root shell. Replace `subtitles.example.com` with a hostname you control.

```sh
git clone https://github.com/heyleao/samsung-subtitle-bridge-community.git
cd samsung-subtitle-bridge-community
sudo python3 setup.py check
sudo python3 setup.py install --domain subtitles.example.com --accept-experimental
```

Progress is shown in stages. Keys and private installation URLs are never printed. The invitation, configuration and private installation pages are saved under `private/`; every installation has its own key. Do not publish or commit that directory.

The service binds only to `127.0.0.1:17020`. Follow [the HTTPS routing instructions](HOSTED.md#2-configure-https), then verify:

```sh
sudo python3 setup.py check-https
sudo python3 setup.py status
```

The HTTPS check verifies TLS, rejects redirects and requires administrative/metrics paths to return 404 before sending the private manifest request. It does not test TV rendering. A healthy local service is not yet a working public HTTPS installation.

Transfer the generated private HTML installation page through a secure administrative channel and open it on the computer running Stremio. Confirm installation, use the same account on the Samsung TV and synchronize addons. Never put this HTML or its link on a public website.

## Additional Installations

```sh
sudo python3 setup.py create-installation --language eng
```

A new private page/key is generated rather than reusing another user's key. This is an operator command, not open public registration. Caption permissions and quotas remain per installation; matching public-media caption cache can be reused with separate authorization.

Running `install` again preserves existing keys and configuration. It will not replace a manual installation, adopt another project's container or upgrade a running image silently. Network/port conflicts stop setup without stopping the conflicting service.

## Encrypted Backup and Updates

Install `age` through your OS and provide an existing age recipients/public-key file. Keep the corresponding recovery private key safely elsewhere.

```sh
sudo python3 setup.py backup --recipient /path/to/recipients.txt --backup-directory /path/to/encrypted-backups
```

Backup refuses to run while the queue is busy, briefly stops only this service, encrypts the archive directly and restarts/rechecks the service even when encryption fails. The previous image is tagged for recovery. Torrent pieces are disposable and excluded. Backup creation does **not** prove restoration: test decryption and isolated restoration before an update.

Updates are deliberately separate. For an installer-managed deployment, retain this project name when following the [manual backup/update/rollback guide](HOSTED.md#4-measure-and-update):

```sh
export COMPOSE_PROJECT_NAME=samsung-subtitles-community
```

After you have reviewed and validated a compatible manual image update, record it so subsequent setup commands recognize the new image:

```sh
sudo python3 setup.py adopt-image --accept-reviewed-image
```

This checks the managed container, its health, user and original data/configuration mounts; it does not deploy anything. Never restore an old database over recent data or bring revoked keys back through rollback. Nothing is pruned automatically.
