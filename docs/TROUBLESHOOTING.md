# Troubleshooting

[Overview](../README.md) | [Portugues (Brasil)](TROUBLESHOOTING.pt-BR.md)

## Cannot Install The Addon

1. Check the container is healthy with `docker compose ps`.
2. Open `https://YOUR_DOMAIN/health.json` and check the certificate is trusted.
3. Open your private `https://YOUR_DOMAIN/YOUR_KEY/configure` page. A bare domain or port is not a manifest.
4. Confirm `publicBaseUrl` matches that HTTPS domain and `token` is exactly 64 hexadecimal characters.

An HTTP 404 may mean the key or path is wrong. An HTTP 403 with `client_not_allowed` means the connecting proxy address is not in `allowedClients`; allow only the intended connector, not every address. Recreate only the addon after a config change using `docker compose up -d --no-deps --no-build --force-recreate addon`.

## Installed On The Computer, Missing On The TV

- Confirm both devices use the same Stremio account.
- Synchronize addons on the TV, then close and reopen the video.
- Confirm the TV can reach the same HTTPS address without a certificate or DNS error.

## No Embedded Subtitle Options

- The configured streaming service must contain the exact file being watched, not a different episode or remux.
- The bridge must be able to reach that service from its container. Do not publish the streaming service port as a workaround.
- The file needs a supported text track and a direct subtitle index. Some MKVs have embedded tracks but no usable index.
- File identification must be unambiguous. Stremio may omit filename/hash/size; a title alone is not enough.

The protocol passes video identifiers and optional file hints, not automatic access to every viewer's video. See the [Stremio SDK documentation](https://stremio.github.io/stremio-addon-sdk/api/requests/defineSubtitlesHandler.html).

In independent mode, `ambiguous_source` means multiple torrents match the filename and the client did not provide enough size/hash information to distinguish them. The service will not guess. Another unambiguous source or the configured-streaming-service bridge may work; reinstalling the addon does not supply missing video identity.

## Options Appear, But Text Does Not

- A new track may still be extracting. The first request can take minutes; check again with **Completa** after preparation.
- Only the complete track is delivered; there is no growing preview. If the player retained a previous loading failure, select **None** and then the prepared complete track.
- Test during dialogue. A subtitle file may legitimately have gaps, and the addon cannot adjust the player's timing automatically.
- Confirm the chosen language exists in this exact file. Bitmap tracks and MKVs without a direct subtitle index are unsupported.

Repeated selection is not a fix for every failure. If the problem persists, report the safe details below rather than reinstalling or clearing the TV's data.

## Slow First Load

Extraction reads small ranges from the video origin. Source availability and network latency matter; adding CPU alone may not help. Prepared subtitles use the cache. Keep the `state` directory persistent and do not clear it as routine maintenance.

Nearby indexed caption blocks are grouped into bounded reads. Verified cluster headers can be reused briefly for the same media/index identity when another language is selected. This is metadata reuse, not advance extraction of other languages, and does not guarantee an instant first load.

Independent mode retains the validated request context with its catalog so an uncached selection can resume after a service restart. Old catalogs acquire this context when the player requests their list again; reopen the video once if an old selection reports `reopen_episode_required`. Complete cached tracks remain usable.

The configured-service bridge permits one extraction and two queued jobs. The independent mode has one fair worker, at most eight total jobs including the active job, and two per installation. A busy service can return HTTP 503 and `Retry-After`; this avoids exhausting the host. It is not sized as a shared public service.

## Report A Problem Safely

Include addon version, TV model/app version, text subtitle format if known, what you did, approximate wait and the error message. Tell us whether the failure is installation, missing options or missing text.

Do not attach your config, full manifest/subtitle URL, access key, account credentials, video or subtitle transcript. Review screenshots and proxy logs for private URL paths before sharing. Do not expose the authenticated `status.json` page publicly.
