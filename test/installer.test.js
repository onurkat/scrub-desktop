import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  readFile,
  writeFile,
  mkdir,
  readdir,
  rm,
} from "node:fs/promises";
import { resolve, join } from "node:path";
import { spawnSync } from "node:child_process";

test("installer defaults and packaged versions match the CLI", async () => {
  const read = (path) => readFile(path, "utf8");
  const { version } = JSON.parse(await read("package.json"));
  const lock = JSON.parse(await read("package-lock.json"));
  assert.equal(lock.version, version);
  assert.equal(lock.packages[""].version, version);
  const cli = spawnSync(process.execPath, ["cli/scrub.js", "--version"], {
    encoding: "utf8",
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(cli.stdout.trim(), version);
  assert.equal(
    JSON.parse(await read("src-tauri/tauri.conf.json")).version,
    version,
  );
  const check = async (file, pattern, expected = version) => {
    assert.equal((await read(file)).match(pattern)?.[1], expected, file);
  };
  await check("src-tauri/Cargo.toml", /^version = "([^"]+)"/m);
  await check(
    "src-tauri/Cargo.lock",
    /name = "scrub-desktop"\s+version = "([^"]+)"/,
  );
  await check(
    "packaging/msstore/AppxManifest.xml",
    /<Identity\s[^>]*Version="([^"]+)"/,
    version + ".0",
  );
  await check("packaging/install/install.sh", /SCRUB_VERSION:-([^}]+)}/);
  await check(
    "packaging/install/install.ps1",
    /\$env:SCRUB_VERSION\s*}\s*else\s*{\s*'([^']+)'/,
  );
});

// POSIX hosts exercise both shells; Windows runs the real PowerShell asset smoke in CI.
if (process.platform !== "win32") {
  for (const shell of ["sh", "bash"])
    test(`installer ${shell}: dry-run, validation, truncation and manifest boundary`, async () => {
      await mkdir(".artifacts", { recursive: true });
      const home = await mkdtemp(resolve(".artifacts/installer-contract-"));
      const file = resolve("packaging/install/install.sh");
      const run = (args, input) =>
        spawnSync(shell, input === undefined ? [file, ...args] : [], {
          input,
          encoding: "utf8",
          env: { ...process.env, HOME: home },
        });
      try {
        // On emulated Linux the shell itself can create a Rosetta cache.
        assert.equal(run([], ":\n").status, 0);
        const files = () => readdir(home, { recursive: true });
        const baseline = await files();
        const dry = run([
          "--dry-run",
          "--cli-only",
          "--version",
          "1.2.3",
          "--with-claude-code",
        ]);
        assert.equal(dry.status, 0, dry.stderr);
        assert.match(dry.stdout, /v1\.2\.3/);
        assert.match(dry.stdout, /hook install claude-code --user/);
        assert.deepEqual(await files(), baseline);
        assert.notEqual(run(["--version", "../../oops"]).status, 0);
        assert.notEqual(run(["--version", "1.2.3\ninvalid"]).status, 0);
        assert.notEqual(run(["--unknown"]).status, 0);
        assert.notEqual(run(["--version"]).status, 0);
        const source = await readFile(file, "utf8");
        const truncated = run(
          [],
          source.slice(0, source.lastIndexOf('main "$@"')),
        );
        assert.equal(truncated.status, 0);
        assert.deepEqual(await files(), baseline);
        const share = join(home, ".local/share/scrub");
        await mkdir(share, { recursive: true });
        const keep = join(home, "keep.txt");
        await writeFile(keep, "must survive");
        await writeFile(join(share, "install-manifest"), keep + "\n");
        assert.notEqual(run(["--uninstall"]).status, 0);
        assert.equal(await readFile(keep, "utf8"), "must survive");
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });
}
