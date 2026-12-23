# Pi Tab

[简体中文](README.md) | English

**Run Pi Agent in your browser.**

Built on Pi Durable, Pi Tab brings an agent into the webpage you are browsing. Open it with a bookmark or Chrome extension to read the page, interact with elements, run JavaScript, and save conversations, without setting up a separate automation environment.

[Get started](https://aitimos.si/pi-tab/) | [Download extension](https://github.com/aitimos/pi-tab/releases/latest/download/pi-tab-extension.zip) | [Changelog](CHANGELOG.md)

## Highlights

- **Open with a click**: the bookmark contains the Agent runtime and needs no extension or server deployment. A Chrome extension is also available.
- **Work directly on the page**: use page content and the DOM to analyze, click, fill forms, and debug JavaScript in your current browser context.
- **Keep your conversations**: history stays on your device and can be reopened. Pi Durable supports unfinished task recovery; extension background runs survive webpage reloads.
- **Smart model setup & auto-adaptation**: manage providers and models inside one flat **Pi settings → Model** view; automatically adapts context window, max output tokens, reasoning, and vision capabilities across official and custom proxy/relay endpoints; edits hot-reload immediately without losing saved keys, and deleting models never blocks reading conversation history.

## Features

| Feature | What you can do |
| --- | --- |
| Reading and extraction | Summarize pages, extract tables and lists, and organize data as JSON or CSV |
| Page interaction and debugging | Click, fill forms, inspect DOM and styles, and execute JavaScript |
| Files and images | Attach text and code files, drop files, or paste images with a vision-capable model |
| Deterministic queue & visible errors | Explicit **Steer / Queue** buttons (and `Alt/Ctrl/⌘+Enter` for steer) while running, with promote/demote/edit/cancel, live retry countdown banner, durable error cards, and kept-queue recovery |
| Formatted replies | Markdown headings, lists, tables, quotes, and code blocks; copying preserves the original Markdown |
| Edge sidebar | Dock to either edge to collapse on mouse leave and expand on hover; active drafts stay open |
| Conversation management | Generate titles automatically, see running status, switch or delete conversations, and open another task in a new window |
| Agent collaboration | Exchange messages between agents on the same page; the extension can also open tabs, send tasks, and read results |
| Linux tools (extension only) | Each conversation gets its own Linux for `bash/read/grep/edit` command execution and file operations |
| MCP tools | Manage servers or import single and batch JSON in **Pi settings → MCP** and let the model use tools from remote MCP servers |
| Chinese and English | Follow your browser language or switch in settings without interrupting conversations or tasks |
| Appearance and preferences | Follow the page or system theme, or choose light or dark; drag, resize, minimize, and dock windows; extension theme, language, window size, and model settings persist and hot-sync across sites |

Try: “Summarize this page,” “Turn this table into CSV,” or “Find out why this page scrolls horizontally.”

Open **Pi settings → Model** to add, edit, or delete saved providers and models. Provider connection changes apply to linked models. Deleting configurations keeps conversations and signed-in accounts; stop tasks that use a configuration before changing it.

## Quick start

Choose an API type, then a supported authentication method: API key, no authentication, or a provider account. After sign-in, select from models available to that account and API. Key-based connections use a Base URL, API key, and model name.

### Bookmark

1. Open the [installer](https://aitimos.si/pi-tab/), configure your model, and try it out.
2. Drag the **Pi Tab** button to your bookmarks bar.
3. Open a webpage, click the bookmark, and enter a task.

No extension is required. Configure the installer before saving the bookmark to carry all saved models, providers, and preferences to other sites; timestamp-based LWW merging with tombstones lets newer bookmarks hot-update visited sites while preventing older bookmarks from overwriting newer local edits.

### Chrome extension

1. [Download the extension](https://github.com/aitimos/pi-tab/releases/latest/download/pi-tab-extension.zip) and extract it.
2. Open `chrome://extensions`, enable Developer mode, select **Load unpacked**, and choose the `pi-tab-extension` folder.
3. Click the Pi Tab toolbar icon on a webpage, configure a model, and start working.

| | Bookmark | Chrome extension |
| --- | --- | --- |
| Launch | Click the bookmark to inject it into the page | Click the browser toolbar icon |
| After a reload | Click again for a blank conversation, or to resume an unfinished task | Enabled tabs restore automatically; background tasks keep running |
| Conversations and settings | Instructions, models and providers are shared by origin (scheme, hostname and port), independently of conversations; concurrent tabs can keep separate conversation records | Conversations shared by exact hostname; model settings shared across websites |
| Collaboration | Multiple agents on the current page | Tasks across browser tabs |

Stop cancels the current conversation and its queued messages. In extension mode, closing the task’s tab also stops its tasks; background tasks survive reloads, but page operations require explicit authorization for the new document. Page actions already performed are not undone.

The two modes keep separate conversation records. Start from the extension icon for cross-tab tools; installing the extension does not add those tools to bookmark sessions.

### Linux in the extension

Linux starts on the first file or command operation, with `/workspace` as the default directory. The `bash` tool runs BusyBox `/bin/sh`, including pipes and redirection; GNU Bash extensions are not supported. `read` supports pagination and images. `edit` accepts `{path, edits:[{oldText,newText}]}` and returns a diff. `grep` supports extended regular expressions, literal search, file globs and context, defaults to 100 matches and 50 KiB, and does not apply `.gitignore`.

Files live in the conversation’s Linux memory. Child agents have independent filesystems. Page reloads and tab closure preserve files; conversation deletion/reset, extension reload, background page recreation and browser exit discard them. Unfinished Linux tool calls are not replayed automatically. The kernel and initial filesystem are bundled, so Linux can start offline; model calls still need a model service.

Built-in `curl` sends HTTP(S) requests through JavaScript fetch in the extension background, without a server. It supports pipes, redirection, JSON, file uploads/downloads and cancellation, for example `curl -fsSL https://example.com/data > result.txt`. See `curl --help` and the [curl guide](docs/linux-command-mounts.md) for supported options; proxies, `-k` and browser cookies are unsupported. There is no interactive terminal, host directory mount or general command registry.

`npm run build` verifies and copies existing Linux assets. Use `npm run build:linux` with Docker to rebuild them. See the [Linux build guide](linux/README.md) for pinned versions, patches, source export and verification commands.

### MCP servers

**Pi settings → MCP** supports per-server add, edit and delete, plus single and batch JSON imports with conflict previews and atomic validation. Existing `mcpServers` documents remain supported. Their tools reach the model as `mcp__server__tool`, and the same page shows connection state, tool counts, and errors.

- Only streamable HTTP servers are supported (an entry with `url`). stdio servers started with `command` need a local process, which neither the bookmark nor the extension can spawn, so they are listed as unsupported.
- Fields follow Pi: `url`, `headers`, `timeout`, `enabled`, `description`, `exposure`, `toolExposure`. `sse` is retained as unsupported; servers that require OAuth sign-in are not supported yet, so use headers such as `Authorization` instead.
- Header values may reference `${NAME}`, defined in an `env` object beside `mcpServers`, for example `{"mcpServers": {"docs": {"url": "https://example.com/mcp", "headers": {"Authorization": "Bearer ${DOCS_TOKEN}"}}}, "env": {"DOCS_TOKEN": "..."}}`.
- Tools with `toolExposure` set to `hidden` are not registered; the rest are offered to the model directly.
- Bookmark requests come from the webpage, so the server must allow CORS; the extension requests from its background page. Bookmark configuration is stored per site and travels with a saved bookmark; extension configuration is shared across websites.

Development shortcuts: `make help`, `make build`, `make test`, and `make test-mcp` reuse the existing npm scripts. The MCP suite uses the locked Playwright version against real bookmark and extension builds, writing screenshots and revision metadata to a temporary directory.

Use Node.js 24 for development and tests (`nvm use`), then run `npm ci`. Browser tests invoke the project's pinned `agent-browser`, never a global installation. Run `npx playwright install chromium`, then set `PI_TAB_TEST_CHROME` to the path printed by `node --input-type=module -e "import {chromium} from 'playwright'; console.log(chromium.executablePath())"`. Commands such as `npm run test:bookmarklet` and `npm run test:extension` then use the same tool and browser versions as CI.

After the build, unit tests and all browser regressions pass on `main`, Actions automatically publishes a release. `fix:` / `perf:` increment the patch, `feat:` increments the minor, and `type!:` or a `BREAKING CHANGE:` footer increments the major. The highest level since the previous release wins; documentation, test and CI changes alone do not release. Numbers do not roll over at ten: `1.0.99` becomes `1.0.100` for a patch, `1.1.0` for a feature, or `2.0.0` for a breaking change. Preserve these markers in the final commit message when squash merging.

The release job commits version files, generated assets and `CHANGELOG.md`, creates the tag, uploads the extension and bookmark installer, and deploys that release commit to Pages. Do not bump versions or push release tags manually. `node scripts/release.mjs preview` computes the next version from local committed history without writing files (full history and tags required); `node scripts/release.mjs verify` checks version files against the built archive. Release tests require `zip` and `unzip`. Rerun a failed workflow, or manually run “Build and release extension” on `main`, to complete the same release. Outdated runs skip publication. Actions must be allowed to write to `main`; the script does not bypass branch protection.

## Before you start

- Inference uses your configured service. Page content and attachments needed for a task are sent to that API. Bookmarks may contain API keys; do not share bookmarks containing credentials.
- Page security policies may block bookmark execution or model connections. The extension supports ordinary HTTP/HTTPS webpages, not browser internal pages or other pages that prohibit injection.
- MCP only supports remote HTTP servers, and bookmark requests also need CORS; arguments sent to an MCP server leave your device just like page content.
- Conversations stay on your device, with no cloud sync. To update, save a new bookmark from the installer or replace and reload the extension files.

See the [user guide](docs/usage.en.md) for detailed controls, attachment formats, storage, and recovery behavior.

## Contribute

Report problems through [Issues](https://github.com/aitimos/pi-tab/issues) or send a pull request.

Thanks to the [LINUX DO](https://linux.do/) community for providing a space to exchange ideas and share projects.

Project code is licensed under the [Apache License 2.0](LICENSE). Bundled Linux, BusyBox and linux-wasm runtime code retain their own licenses; see [NOTICE](NOTICE) and the [Linux build guide](linux/README.md).

## Continue a conversation on another page

Enable the extension on the destination page, open **Conversation history** from the conversation menu, and select the original conversation. Selecting only opens history; send a new message to use the current page. Existing context and model settings remain with the original conversation, while page tools use the selected document. This works on the same hostname, another subdomain, or another hostname.

While a task runs, wait or use Stop, then send a new message. Reloading, navigation, and closing revoke the old document's authorization without replaying tasks. A new message uses the current page. After a background restart, interrupted tasks stay paused. Choose **Stop interrupted tasks for source site** from the conversation menu and confirm the affected conversations to clear them. Cancel leaves them unchanged; history is retained. **Go to execution page**, in the same menu, focuses the existing tab and window.

New conversations, new windows, and `tab_open` create independent tasks without inheriting messages. `tab_open` also returns `conversationRef`; `tab_send` and `tab_read` accept `ownerSite` and reject ambiguous numeric IDs.

Bookmark history belongs to the current origin. When another tab owns that history, startup waits at most 1.5 seconds and offers retry or an explicit independent conversation. Pages without Web Locks also require an explicit independent conversation. Use the extension for cross-site continuation.

## Account sign-in

Uses Pi’s native OAuth login, token refresh, and provider implementations without a local service. Anthropic accepts an authorization code or full callback URL. OpenAI Codex (Pi’s legacy provider) offers pasted callback URLs or device codes; GitHub Copilot, Kimi Coding, Meta, and xAI use device authorization. Pi parses and validates pasted callbacks without a local callback server. Available models depend on account entitlements. Anthropic’s token endpoint currently rejects cross-origin requests from the installation site; use the extension to sign in. Pasting a callback URL does not remove that restriction.

The bookmark loads OAuth and Bedrock code from the installation site on demand and requires the page to allow those scripts and network requests. Bookmark credentials stay on the current origin and are never exported in bookmarks; sign in again on another site. Extension credentials stay in the extension and work across websites. Signing out deletes that provider’s credentials.
