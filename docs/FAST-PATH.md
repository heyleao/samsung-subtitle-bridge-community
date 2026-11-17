# Same-Torrent Fast Path

[Self-hosting](INSTALL.md) | [Independent mode](HOSTED.md) | [Portugues (Brasil)](FAST-PATH.pt-BR.md)

No new setting or Stremio installation is required. Update the server and keep the same installation URL.

## What Happens When You Select A Language

1. A complete cached subtitle is returned immediately when available.
2. Otherwise, the addon identifies the indexed text track in the MKV. For a unique language track, it looks for a separate SRT/ASS in that same torrent.
3. An unambiguous SRT is preferred over ASS. The selected file is downloaded and converted to a complete SRT only now, not while browsing languages.
4. If no safe match exists, the file cannot be read or its content is invalid, extraction continues from the MKV as before.

Only the selected language is prepared. The original Stremio app receives the same complete-caption URL and format; there is no partial or growing buffer.

## Accepted Associations

For a video named `Episode.S01E02.mkv`, examples are:

```text
Episode.S01E02.mkv
Episode.S01E02.pt-BR.srt
Subs/Episode.S01E02.eng.ass
Subtitles/Episode.S01E02/Spanish.srt
```

The episode stem and its enclosing directory must match exactly. Language tags must be explicit, such as `pt-BR`, `por`, `eng` or `spa`; selected language/region is respected. A small set of language names is also recognized inside the scoped subtitle directory. Files with no language, a different episode/directory, unsupported format or unsafe path are not used. The text-file limit is 4 MiB.

Multiple equivalent SRT candidates, multiple embedded tracks for the same language, or selected forced/sign/song/commentary tracks retain the MKV path instead of guessing. A matching filename is an association convention, not a guarantee of translation quality or synchronization supplied by the torrent author.

## Limits And Verification

- An indexed embedded text track is still required in this version. This does not register new languages found only in separate files.
- If the torrent contains only an MKV, no separate-file speedup is possible.
- UTF-8 and BOM-marked UTF-16 are supported. Broken or unsupported text falls back to the MKV.
- The original sidecar is not kept as a separate permanent copy by the addon. Its normalized SRT uses the existing caption cache; the native engine's temporary torrent pieces keep their existing bounds and cleanup.
- The private last-job metadata reports `source: "sidecar"` or `source: "mkv"`; `sidecarFallback: true` means an attempted sidecar failed and the MKV path was used. Do not publish authenticated status responses or private URLs in issues.
- Source availability still controls timing. A healthy container, a matched filename or a first response byte does not guarantee a ready subtitle in under two minutes.

For operator updates, backups and compatible rollback, follow the guide for the mode you installed. Do not delete cache, replace keys or reinstall Stremio to enable this route.
