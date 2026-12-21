# Source release preparation

Run the following commands to reproduce the source archive used by both formulas.

```sh
git archive --format=tar.gz --prefix=scrub-desktop-1.2.0/ \
  -o scrub-desktop-1.2.0-source.tar.gz c8db2b726dd62800a33e19353ff7c69fa3b24bb8
sha256sum scrub-desktop-1.2.0-source.tar.gz
```

Expected SHA-256 is `0d4c76ef1ba8a033ae25e7e7e648bbb9f7dfab226779b2a737b8a079e6be1a2d`.
The owner must attach that exact archive to the v1.2.0 release before the public
formulas can install. If application code changes, regenerate the archive and
update both checksums before publishing. Formula metadata may be maintained in
later commits without changing the archived application source.

CI uses `tools/qa/local-tap.mjs` to generate a fresh archive of its checkout and
replace the URL/checksum only in the temporary local tap. This verifies the
actual checkout without depending on an already published release.

`node tools/archive-source.mjs` verifies this pinned archive. The aggregate CI artifact includes it with SHA256SUMS.
