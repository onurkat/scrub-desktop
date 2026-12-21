# Scrub Desktop

Scrub replaces private details with reversible placeholders before you paste text into an AI chat. Copy the answer and restore the original details locally, or use the same engine from your terminal.

**Version 1.2.1** fixes document selection and mapping saves, checks for disabled Gemini hooks and prevents CLI output files from overwriting inputs or Scrub settings. Run `scrub doctor` to try the [local API proxy](#local-api-proxy) without an API key.

![Reviewing sensitive details](qa/screens/en-scrub-light.png)

## Use it

Copy text, press **Ctrl+Alt+S** (macOS **Control+Option+S**), review each replacement, then choose **Copy scrubbed text**. Paste it into your chat yourself. Copy the answer and press **Ctrl+Alt+R** (macOS **Control+Option+R**) to preview the restored text. Check the recipients, confirm the preview and copy the result. Restoration always requires review.

Use **New conversation** for each separate chat. New labels such as `[EMAIL_1_ABC123]` include a six-character conversation code. Later scrubs reuse labels in the selected conversation. The tray menu and Restore view keep the latest ten conversations. Settings lets you change shortcuts and automatically copy scrubbed text.

If a label is incomplete, malformed or belongs to another conversation, Scrub stops before copying a restored reply or saving a restored document. Select the matching conversation or document mapping and check the brackets and codes against your original scrubbed text.

Dictionary terms and aliases use the same CSV format as the Scrub extension. Documents accepts DOCX, TXT, CSV and Markdown, lets you review replacements, and saves a separate copy. Export a mapping JSON if you need to restore that document later. Treat it as sensitive because it contains the original values.

## Install

macOS / Linux (per-user; no Node installation needed):

```sh
curl -fsSL https://www.onurkat.com/scrub/install.sh | sh
```

Windows desktop:

```powershell
winget install --id 9PJ0NKMT45S4 --source msstore
```

CLI only:

```sh
curl -fsSL https://www.onurkat.com/scrub/install.sh | sh -s -- --cli-only
```

Windows CLI: `irm https://www.onurkat.com/scrub/install.ps1 | iex`.

Inspect the script first:

```sh
curl -fsSLO https://www.onurkat.com/scrub/install.sh && less install.sh && sh install.sh
```

The installer downloads GitHub release assets and verifies SHA256SUMS before installing. It pins version 1.2.1 by default; pass `--version X.Y.Z` or explicitly `--version latest`. `--dry-run` prints the plan, `--with-claude-code` installs the user prompt hook, and `--uninstall` removes managed files while retaining your settings and mappings. `--system` uses apt on Debian/Ubuntu, or /Applications on macOS. Default installs use ~/.local on Linux and ~/Applications on macOS; add ~/.local/bin to PATH if prompted. macOS binaries are ad-hoc signed, not notarized. Windows CLI options use PowerShell spelling (`-Version`, `-DryRun`, `-WithClaudeCode`, `-Uninstall`).

### Other ways to install

- **macOS:** `brew install onurkat/scrub/scrub-desktop` (built from source on your Mac, see below).
- **Linux:** AppImage and .deb on the [releases page](https://github.com/onurkat/scrub-desktop/releases/latest).
- **Windows:** [Microsoft Store](https://apps.microsoft.com/detail/9PJ0NKMT45S4) or build from source.
- **CLI:** `brew install onurkat/scrub/scrub`.

### From source

Use Node 20 or newer and stable Rust. Linux also needs WebKitGTK 4.1 development files, a C/C++ toolchain, Ayatana AppIndicator development files, librsvg and patchelf. On Windows, install the Microsoft C++ build tools and WebView2; on macOS, the Xcode command-line tools.

```sh
npm ci
npm test
cargo test --manifest-path src-tauri/Cargo.toml
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
npx tauri build
```

Linux defaults to `.deb` and AppImage bundles in `src-tauri/target/release/bundle/`. For macOS use `npx tauri build --bundles app`; for Windows use `npx tauri build --no-bundle`, then `powershell -File packaging/msstore/build.ps1` with the Windows SDK installed. Windows Store identity reservation is documented in `packaging/msstore/listing.md`.

### macOS / Homebrew

The [onurkat/homebrew-scrub](https://github.com/onurkat/homebrew-scrub) tap builds the tagged source archive on your Mac, so the app opens without a Gatekeeper prompt:

```sh
brew install onurkat/scrub/scrub-desktop
brew install onurkat/scrub/scrub
ln -s "$(brew --prefix scrub-desktop)/Scrub.app" /Applications/Scrub.app
```

The app runs in the menu bar without a Dock icon. It does not synthesize keystrokes or require Accessibility permission. **Start at login** is opt-in. CI tests the formulas against a local source archive before release; they do not download prebuilt apps or change downloaded-code security attributes.

### Windows

Install Scrub from the [Microsoft Store](https://apps.microsoft.com/detail/9PJ0NKMT45S4). The unsigned MSIX built here is for Store submission, not a signed public installer. CI creates a separate temporary self-signed copy solely to test installation and the packaged executable. Scrub stays in the notification area; click its icon to open the window.

### Linux

Install the built `.deb` with your package manager, or make the built AppImage executable and launch it. On systems without FUSE, run it with `APPIMAGE_EXTRACT_AND_RUN=1`. The tray requires the desktop’s status-notifier/AppIndicator support. A Flathub manifest preparation is in `packaging/flathub/`; it is not submitted.

On X11, Scrub registers global shortcuts directly. On Wayland, add custom keyboard shortcuts in GNOME/KDE for:

```sh
scrub-desktop --scrub-clipboard
scrub-desktop --restore-clipboard
scrub-desktop --open
```

These commands forward to the existing process; text never goes in command arguments. The window briefly takes focus before reading the Wayland clipboard, including when Skip review is enabled. It uses GTK’s focused selection API rather than relying on a privileged compositor data-control protocol. Nested Weston coverage is recorded in QA.md.

## CLI

Install the local npm package without publishing:

```sh
npm pack
npm install --global ./onurkat-scrub-1.2.1.tgz
```

Scrub a prompt before passing it to a terminal agent (the final `claude` command, not Scrub, sends the scrubbed text):

```sh
printf 'Contact alex@example.com' | scrub --mapping conversation.json | claude -p
```

Scrub a log, with counts on stderr and exit code 3 when something was detected:

```sh
scrub server.log --dictionary dictionary.csv --mapping log-mapping.json --report --fail-on-detect > safe.log
```

Restore an answer:

```sh
scrub restore answer.txt --mapping conversation.json > restored.txt
```

`--continue conversation.json` preserves the original labels and assigns new values a fresh twelve-digit number range per invocation. Keep the expanded mapping with its matching output. Do not infer ordering or recipient roles from the numbers. If you have files created by different older continuations, check the recipients manually. A new build cannot tell which older file an identical label came from.

CSV files are checked cell by cell. When a possible spreadsheet formula remains, inspect it first. Use `--save-anyway` only to keep those cells unchanged. The flag does not suppress incomplete secret warnings. The CLI loads the desktop dictionary and aliases by default. Use `--policy policy.json` or `--dictionary dictionary.csv` to supply your own rules instead. `--json` emits structured output. DOCX requires `--out output.docx`, including for restoration. Text defaults to stdin/stdout. Use `-` to select stdin explicitly.

Exit codes are 0 for success, 1 for usage errors, 2 for input or storage failures, and 3 for a detection with `--fail-on-detect` or unresolved text that requires local review. In the review case Scrub writes no output or mapping. Check the exit code before sending any output. Avoid falling back to the original on errors.

DOCX warnings are printed to stderr in the system language (or `--language tr`, for example), using categories and counts without original values. Inspect the document before sharing. Re-run with `--save-anyway` to write a DOCX with uninspected content; without it, neither output nor mapping is saved. The desktop Documents tab presents the same warnings and requires **Save anyway**.

New mappings saved with `--mapping` or `--keep` use conversation codes. `--keep` reuses the latest coded conversation if available and saves to the desktop's shared store. Without it, the CLI writes only files you explicitly request.

Use `scrub restore --last` for the latest coded mapping. If the latest mapping has labels without a code, the command stops. To use an older mapping, pass its file with `--mapping` and verify every recipient when Scrub warns you. Unmatched labels stop restoration with exit code 3 and no restored output.

## Local API proxy

Use these optional commands when you control an API client's destination. Direct requests to the provider bypass Scrub. The desktop app does not start or configure a proxy.

### Check the local proxy without a key

Run `scrub doctor` with the installed CLI, or `./scrub doctor` from the extracted CLI archive on macOS and Linux.

The check starts short-lived loopback receivers, uses synthetic data and an empty dictionary, and sends no requests to providers. On each route it verifies that the receiver sees a placeholder, that the response restores the original email and that a request with an unsupported field is blocked locally. Success ends with `PASS 3/3 providers, 5/5 routes. Local fixtures only.` This checks the local path. It cannot validate a provider account or prove that another program uses Scrub.

### Run one trusted client

1. Load **one provider key** into the launcher's environment using your secret manager. Keep it out of command arguments and source files. Real API requests can incur charges.
2. Use your own program in place of the sample filenames. Choose a client that reads **both** its base URL and API key from the environment. Disable direct retries, explicit credentials, alternate endpoints and configuration files that override the environment.
3. Start with a synthetic prompt. Check the final counts in stderr before using private data.

| Command | Key in the launcher's environment | Base URL given to the child |
| --- | --- | --- |
| `scrub run openai -- node ask.mjs` | `OPENAI_API_KEY` | [`OPENAI_BASE_URL`](https://github.com/openai/openai-node/blob/master/src/client.ts) ending in `/v1` |
| `scrub run anthropic -- python3 ask.py` | `ANTHROPIC_API_KEY` | [`ANTHROPIC_BASE_URL`](https://github.com/anthropics/anthropic-sdk-typescript/blob/main/src/client.ts) |
| `scrub run gemini -- node ask.mjs` | `GEMINI_API_KEY` | [`GOOGLE_GEMINI_BASE_URL`](https://github.com/googleapis/js-genai/blob/main/src/node/node_client.ts) for the Gemini Developer API |
| `scrub run codex` | `OPENAI_API_KEY` | Temporary [Codex provider](https://developers.openai.com/codex/config-advanced/) ending in `/v1` |
| `scrub run claude` | `ANTHROPIC_API_KEY` | `ANTHROPIC_BASE_URL` for the installed Claude Code executable |

For the three generic commands, place the program and its arguments after `--`. Scrub starts the executable directly, with normal terminal input and output. It opens a random port on `127.0.0.1`, substitutes a fresh local token for the selected key in the child's environment and closes the listener on exit. The child can pass that token to its descendants. Scrub writes no provider settings, credentials or mapping files. The running client can write files and make its own network connections. Only run software you trust. This launcher cannot isolate it from credentials in files or prevent direct network access.

Use a clean shell if startup reports a conflict. Check proxy variables, Node runtime and debug settings, custom API endpoints, alternative authentication and provider selectors. For Gemini, unset `GOOGLE_API_KEY` because it takes precedence over `GEMINI_API_KEY`. Vertex AI, enterprise endpoints, Azure, Bedrock, OAuth and subscription logins are outside this workflow. The child receives a limited set of provider variables. The launcher removes inherited settings with provider, Scrub and OpenTelemetry prefixes. Do not override organization-required routing to use Scrub.

**Codex** accepts one typed line or piped text, for example `printf '%s\n' 'Reply to alex@example.org' | scrub run codex`. Install `codex` on your PATH. Use `scrub run codex --model MODEL` to select an API model available to your key. Otherwise the installed CLI chooses its default. An API key is required even if you use a ChatGPT subscription.

Scrub starts [Codex exec](https://developers.openai.com/codex/noninteractive/) in an empty temporary project with a fresh profile, read-only sandbox, ephemeral session, shell and web search disabled, and an HTTP-only provider. Only the model, checked message text and roles, streaming and `store: false` are sent upstream. Tool declarations, cache keys, local IDs and reasoning preferences are dropped. Tool calls and remote history are unsupported. Your terminal may show both the input and the restored reply. Local tests used a synthetic receiver. Verify model access and provider behavior before relying on a specific model.

**Claude Code** accepts a single typed line or piped text, for example `printf '%s\n' 'Reply to alex@example.org' | scrub run claude`. It uses [bare mode](https://code.claude.com/docs/en/headless) with tools, user hooks, project context discovery and session persistence disabled. Managed policies can still apply. Use the regular client separately for workflows requiring those hooks. The local fixture was tested with Claude Code 2.1.353. Provider acceptance, other CLI versions and complete agent sessions remain unverified.

A summary like `Scrub: 1 completed, 0 blocked, 0 failed.` counts successful replies, local rejections and failed exchanges on this listener, including retries. A completed request may have had no detections. Requests sent elsewhere never appear in the count. If none completed, check for a client override or rejected input. If no request completed or any request was blocked or failed, the launcher prints a warning and returns code 4 when the child exited successfully. This includes mixed results such as one completed request and one blocked request, even if a retry succeeded. A nonzero child status is preserved. Do not retry sensitive text outside Scrub.

### Configure a persistent client manually

1. Choose one provider. Load its real API credential into the proxy process from a secret manager. Use a separate, random local token for your client and the proxy. Keep both out of source control, command arguments and logs.
2. Start the proxy in a dedicated terminal. It listens only on `127.0.0.1`, on port 8787 by default. Use `--port 8788` for a second provider. Stop it with Ctrl+C.
3. In the client, replace the provider URL with the loopback address and configure the **local token** as the API key. Choose a client that supports the listed header. Disable any direct provider fallback. First use synthetic data and verify the endpoint. A real provider request can incur charges.

| Command | Proxy process environment | Client route | Client header |
| --- | --- | --- | --- |
| `scrub proxy openai` | `OPENAI_API_KEY` | [`/v1/chat/completions`](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create) or [`/v1/responses`](https://developers.openai.com/api/reference/resources/responses/methods/create) | `Authorization` with `Bearer <local token>` |
| `scrub proxy anthropic` | `ANTHROPIC_API_KEY` | [`/v1/messages`](https://platform.claude.com/docs/en/api/messages/create) | `x-api-key` with the local token |
| `scrub proxy gemini` | `GEMINI_API_KEY` | [`/v1/models/gemini-<model>:generateContent`](https://aistudio.google.com/api-reference/generate-content) or [the `/v1beta` equivalent](https://aistudio.google.com/api-reference/api-versions) | `x-goog-api-key` with the local token |

All three proxy commands also require `SCRUB_PROXY_TOKEN`. Use at least 32 and at most 256 characters from ASCII letters, digits, dots, underscores, tildes and hyphens. The following example generates a fresh value for the current shell. In the proxy and client processes, inject that same value using your normal secret handling. Only the proxy needs the provider key.

```sh
export SCRUB_PROXY_TOKEN="$(node -p "require('node:crypto').randomBytes(32).toString('hex')")"
scrub proxy openai
```

For clients that append `/chat/completions` or `/responses`, set the base URL to `http://127.0.0.1:8787/v1`. Clients that append the entire route use `http://127.0.0.1:8787`. For a separate [Claude Code](https://code.claude.com/docs/en/llm-gateway) client with API-key authentication, use `ANTHROPIC_BASE_URL=http://127.0.0.1:8787` and put the local token in that client's `ANTHROPIC_API_KEY`. The proxy accepts `/v1/messages?beta=true` and a restricted set of beta headers. Claude Code's `HEAD /api/hello` connectivity check ends locally.

For a trusted project, we tested `scrub run anthropic -- claude -p --strict-mcp-config --tools Read --setting-sources project --no-session-persistence --model sonnet` using Claude Code 2.1.353 and a local receiver. This command allows the client to read files and load project context. Scrub checks supported text results in the next request. Review tool permissions and file paths yourself. Executable arguments keep their placeholders. Other tools, OAuth and full agent sessions are outside this test.

When configuring [Codex manually](https://developers.openai.com/codex/config-reference/), the tested `openai_base_url` override ending in `/v1` with the local token in `CODEX_API_KEY` first attempted WebSockets. Scrub rejected those attempts before the CLI retried over HTTP. Use `scrub run codex` to avoid retries and isolate the prompt from project settings.

### What the proxy checks

- Each request uses a fresh in-memory mapping, default detectors and the shared local dictionary. The proxy inspects supported message history, instructions, system text, text blocks and function arguments and results. It restores recognized labels in visible assistant text. Unknown labels and executable tool arguments remain unchanged. Returned text can contain real values. Review it before logging or forwarding it.
- Requests use JSON POST with no browser origin, up to 512 KiB. The proxy rejects unsupported routes, remote history references, file or image parts, unrecognized request fields and unresolved review results. HTTP 422 means the proxy could not validate the request locally. Review the input instead of retrying directly.
- Each upstream is fixed to the matching HTTPS API. The proxy rejects redirects, constructs fresh provider headers, drops Claude client metadata and explicit cache breakpoints, and sets `store` to false on the supported OpenAI requests. Provider policies still apply. The proxy buffers up to 8 MiB of reply data and waits up to 90 seconds for the provider.
- For OpenAI and Anthropic, text event streams are **buffered until complete** so labels split across events can be restored. First-token latency includes the whole response. Gemini supports JSON `generateContent` only. Truncated or unusable streams fail locally. Provider failures return a generic error without the upstream error body.
- This is pattern matching. Unrecognized names, company-specific identifiers and data embedded in opaque text can pass. Avoid using it for inputs that must never leave the device. The proxy keeps no request log. The client, host, tools and selected provider control their own logs and storage.

For repeatable integration tests, run `node --test test/proxy.test.js test/run.test.js` in the source checkout with the locked dependencies installed. The tests use local synthetic receivers and make no provider calls.

## Privacy and local data

The desktop app, ordinary CLI commands and prompt guards process text locally. Only the optional API proxy sends the checked request to the provider you select. Scrub has no telemetry, accounts, automatic updates or licence checks. About links open only after a click in your system browser or mail client. The app webview rejects external navigation. The clipboard is read only for an action you invoke.

Mappings are held in memory by default. **Keep mappings on this device** writes originals to `mappings.json`, atomically with mode 0600 on Unix. Turning it off deletes that file. **Clear all mappings** removes saved and session mappings after confirmation. Dictionary entries and settings are intentionally saved locally independently of mapping retention.

Application data is stored at:

- Linux: `$XDG_DATA_HOME/com.onurkat.scrub-desktop` (default `~/.local/share/com.onurkat.scrub-desktop`)
- macOS: `~/Library/Application Support/com.onurkat.scrub-desktop`
- Windows: `%APPDATA%\com.onurkat.scrub-desktop`

`SCRUB_DATA_DIR` overrides this for isolated tests or a portable profile. Delete this directory with Scrub closed to reset all settings and saved dictionaries too. Saved mapping files are plaintext; storage permissions are not encryption.

`--self-test` tests the engine and clipboard, restores the previous text clipboard, then exits 0/1. If it cannot safely read the previous text, it fails without replacing it. On X11 without a clipboard manager, a small internal owner process retains the restored clipboard after exit and ends when the clipboard changes; it receives text through stdin, never argv or files.

## Development

`npm run sync-engine` refreshes the nine canonical engine files from a sibling Scrub checkout (or `SCRUB_SOURCE`). Tests verify the recorded hashes and compare directly against the source when present. `tools/prepare-ui.js` creates browser assets and resolves the bundled fflate import without changing canonical engine files.

`QA.md` maps each acceptance requirement to executable checks and evidence. Browser tests use an explicit test-only Tauri bridge; native tests exercise the actual Linux executable. Set `CHROME_BIN` when Chromium is not in the standard Playwright cache.

GPL-3.0-or-later. Source: https://github.com/onurkat/scrub-desktop · Support: onur@okteknoloji.com · Sponsors: https://github.com/sponsors/onurkat

### Prompt guards for Claude Code and Gemini CLI

With the `scrub` CLI installed on PATH (Node 20+), run these commands in your
project directory. The default scope is the current directory, not a search for
the nearest Git root:

```sh
scrub hook install claude-code --project
scrub hook install gemini --project
scrub hook check claude-code --project
scrub hook check gemini --project
# Or install for all projects in your user settings:
scrub hook install claude-code --user
scrub hook install gemini --user
```

The installers merge `.claude/settings.json` / `.gemini/settings.json` (or the
same paths under your home directory), preserving other hooks and settings.
Restart the host CLI and confirm the hook is enabled/trusted. Existing host
settings that disable hooks are preserved. Repeated installation is idempotent.
Reinstalling updates existing Scrub commands to request blocking on failure in
[Claude Code 2.1.295 or later](https://code.claude.com/docs/en/hooks).
`hook check` verifies installation in the selected file and invokes the command
on PATH with an empty prompt and a synthetic email. For Gemini, run it from the
trusted project directory. It checks `hooksConfig.enabled` and the disabled hook
names or commands in both the home and current project settings. It preserves
your choices. Check trust and actual blocking in the host as well, especially
with managed settings or a custom Gemini home. A blocked prompt can appear in
the host's output with exit status 0.

Gemini CLI 0.74.1 uses `streamGenerateContent`. Use the BeforeAgent hook for
this client. The Gemini proxy accepts JSON `generateContent` requests and
rejects streaming requests locally.
Use `scrub hook uninstall claude-code [--project|--user]` or
`scrub hook uninstall gemini [--project|--user]` in the same scope to remove only
Scrub's command handler.

[Claude Code UserPromptSubmit](https://code.claude.com/docs/en/hooks#userpromptsubmit)
and [Gemini BeforeAgent](https://geminicli.com/docs/hooks/reference/#beforeagent)
pass JSON containing `prompt` to `scrub hook run claude-code` / `scrub hook run
gemini`. Scrub checks the engine's default detectors plus the desktop shared
store's dictionary and aliases, even when desktop detector switches are off.
A detection exits 2 and prints category counts to stderr, without original
values. Scrub with Ctrl+Alt+S or the `scrub` command and resubmit. An explicit
`#noscrub` prefix followed by whitespace (or end of prompt) bypasses the check.
Clean prompts exit 0 with no output. The guard blocks unresolved review flags,
attachments declared in the hook payload, invalid input, an unreadable
dictionary and input over 8 MiB. No prompt or mapping is saved by Scrub's guard.
When Claude Code supplies a working directory, Scrub also checks the user's
`CLAUDE.md` and the project's `CLAUDE.md`, `.claude/CLAUDE.md` and `CLAUDE.local.md`
from that directory up through its ancestors. If project instructions are
absent, it checks `AGENTS.md` and `.claude/AGENTS.md` in those directories.
Sensitive, unreadable or oversized instructions (2 MiB combined) block submission.
The guard does not follow imports, scan subdirectories or inspect rules,
transcripts, later file reads or tool results. The host controls history and
storage. Use the proxy for supported clients to check the assembled request.

### Person-name detection

People’s names are detected locally using context cues and bundled, compressed
SSA/Census name lists. The review shows the detection reason. Settings includes
a never-treat-as-a-name list; dictionary categories take priority. Unambiguous
short mentions after a full name reuse its placeholder and restore exactly.
Rare or context-free names can be missed: always review the output. Source
licences and hashes are shipped in `engine/NAMES-SOURCES.json`. No network is
used to load names. `tools/sync-engine.js` copies these modules from Scrub.
