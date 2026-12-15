# Source release preparation

The formulas refer to an unpublished release artifact. Nothing has been uploaded.
The prepared source archive is reproducible with:

```sh
git archive --format=tar.gz --prefix=scrub-desktop-1.1.0/ \
  -o scrub-desktop-1.1.0-source.tar.gz 6a542782de54d1e4739519ca64ca4fd90f85d1ca
sha256sum scrub-desktop-1.1.0-source.tar.gz
```

Expected SHA-256: `5ceb786c7f230f133139d128daf8f58358210fc8b772602584284c802c75e6c5`.
The owner must attach that exact archive to the v1.1.0 release before the public
formulas can install. If application code changes, regenerate the archive and
update both checksums before publishing. Formula metadata may be maintained in
later commits without changing the archived application source.

CI uses `tools/qa/local-tap.mjs` to generate a fresh archive of its checkout and
replace the URL/checksum only in the temporary local tap. This verifies the
actual checkout without depending on an already published release.

`node tools/archive-source.mjs` verifies this pinned archive; the aggregate CI artifact includes it with SHA256SUMS.
