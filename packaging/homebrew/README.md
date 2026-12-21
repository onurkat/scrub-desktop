# Source release preparation

Run the following commands to reproduce the source archive used by both formulas.

```sh
git archive --format=tar.gz --prefix=scrub-desktop-1.2.1/ \
  -o scrub-desktop-1.2.1-source.tar.gz b5ccfa26ced33098d54f48fd75c319e837d93035
sha256sum scrub-desktop-1.2.1-source.tar.gz
```

Expected SHA-256 is `afae27acb9a91fb04451a332c76203a9616b3a1edba51df6bcea7e2f4a96c15c`.
The owner must attach that exact archive to the v1.2.1 release before the public
formulas can install. If application code changes, regenerate the archive and
update both checksums before publishing. Formula metadata may be maintained in
later commits without changing the archived application source.

CI uses `tools/qa/local-tap.mjs` to generate a fresh archive of its checkout and
replace the URL/checksum only in the temporary local tap. This verifies the
actual checkout without depending on an already published release.

`node tools/archive-source.mjs` verifies this pinned archive. The aggregate CI artifact includes it with SHA256SUMS.
