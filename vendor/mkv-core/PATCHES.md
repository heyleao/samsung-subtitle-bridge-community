# Local Changes

- `RangeReader` accepts bounded `readAheadSize` (0..256 KiB) and can fork independent read windows from already initialized metadata. Forks share only the immutable initial buffer and guarded fetcher; they do not issue redundant 256 KiB probes. Default upstream read-ahead remains unchanged. The application uses exact cluster-header reads, 4 KiB caption windows and bounded coalescing of nearby header/caption ranges. Every upstream range also validates the expected total file size.

Based on cryguy/mkv-subtitle-extractor dbe77e997de9d305d2b45b237352a3dec51b5bb5 (MIT).

- `src/core.ts` exposes a narrow parser entry point for the local adapter.
- `readTargetedBlocks` validates each cluster's own EBML size VINT width: a real file changed from 7-byte to 8-byte cluster headers, invalidating the upstream constant-width assumption. A cached `clusterHeaderSize` is accepted only when bound to the exact `clusterPosition`; otherwise the actual cluster header is parsed. Values outside the valid 5..12 byte range are rejected. The application caches headers per cluster, not per file.

No firmware or Stremio application code is modified by this package.
