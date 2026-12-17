<div align="center">
  <h1>Ark</h1>
  <p><strong>a cockpit for the Claude Code sessions running on your machine</strong></p>
  <p>
    <a href="https://github.com/ignission/claude-code-ark/releases">Releases</a> ·
    <a href="https://github.com/ignission/claude-code-ark/issues">Issues</a> ·
    <a href="README.ja.md">日本語</a>
  </p>
</div>

Ark is a self-hosted web UI that runs one Claude Code session per git worktree and shows all of them in one place, on your desk and on your phone.

It drives the real interactive `claude` CLI inside tmux, so your plan, your settings and your `CLAUDE.md` work exactly as they do in a terminal. No Agent SDK, no API key.

<p align="center">
  <img
    src=".github/assets/ark-board.png"
    width="880"
    alt="Ark on a desktop: a session list on the left, a conversation in the middle, and a diagram Claude drew on the board on the right"
  />
</p>

> [!WARNING]
> Ark is experimental and built for **one user**. Anyone who gets past authentication can reach every session, and Ark only asks for its token on requests that come through a Quick Tunnel. Requests that reach the server directly are not authenticated by Ark, so by default it listens on 127.0.0.1 only. If you widen it with `ARK_HOST`, anyone on your LAN can use it without authentication. A Named Tunnel relies on Cloudflare Access. Do not share an Ark instance with other people, and be careful when you expose it through a tunnel.

## Quickstart

1. Install Ark. On macOS (Apple Silicon) run `brew install --cask ignission/tap/ark`; elsewhere, [run it from source](#run-from-source-macos--linux) (clone and one command).
2. Open Ark (http://localhost:4001 when run from source), pick a repository, and start a session on a worktree.
3. Ask Claude something. The strip above the input shows the terminal's last lines; tap it to open the raw terminal in a window.

You need to be logged in to Claude Code. If Claude Code has never run on the machine, open the terminal in your first session (tap the strip above the input) and finish its first-run setup there: pick a theme, then log in.

## Things to try first

**Have Claude explain a change on the board.** Arrows and rows in the diagram can link to the code behind them.

> Walk me through what happens when I start a session, from the socket event to the terminal showing up in the browser. Draw it on the board as a sequence diagram.

**Answer from your phone.** Start Ark with `./scripts/start.sh --quick`, scan the QR code, and answer Claude's questions in the terminal that opens for them.

## Why Ark

### You can tell where every session stands without opening it

The sidebar groups sessions by repository, and you can drag repositories into the order you like. There is one row per worktree, all at the same level. Main worktrees are not listed (each piece of work starts in a new worktree; [home](#home) is the only exception). Each row's icon shows whether it is your turn, Claude is working, or the session is inactive. A session that finished while you were away keeps a dot next to its name until you open it, on either PC or mobile. When Claude asks a question, Ark opens the terminal so you can answer Claude Code's own prompt there.

If a session's branch has a GitHub pull request, its row shows the PR number and the check result (✓ / ✕ / pending, merged, closed); clicking it opens the PR. Ark reads this with the [GitHub CLI](https://cli.github.com/) (`gh`) once a minute.

### It is the real Claude Code

Ark does not reimplement the agent. Each session is the interactive `claude` CLI in a detached tmux session, shown through [ttyd](https://github.com/tsl0922/ttyd), and the chat view is drawn from Claude's own transcript files. Sessions keep running when the Ark server restarts, and Ark reattaches to them when it comes back. If a reboot takes tmux down with them, pressing the row resumes the same conversation (`claude --resume`).

### Long explanations go on a board, not in the chat

Claude draws diagrams, screen mockups, and clickable prototypes as free-form HTML on a board next to the conversation, whenever a picture says it better than text. Links in a diagram open the code beside it.

Press an image on a board (`<img>` or `<svg>`) to enlarge it to nearly the whole screen. Press anywhere to close it.

You can draw on a board by hand. Press "Draw" at the bottom right, then circle things or draw arrows over the diagram with an Apple Pencil or a mouse (fingers still scroll). The eraser removes strokes. "Show Claude" turns what is on screen, diagram included, into one picture and attaches it to the chat input.

The copy button at the top of the board copies the whole board to the clipboard as one image. Where the clipboard cannot be written (for example over plain http), the image is saved as a PNG instead.

### You can review without leaving

<p align="center">
  <img
    src=".github/assets/ark-git.png"
    width="880"
    alt="The Git tab: a commit graph with branch labels on top and the diff of the selected commit below"
  />
</p>

- **Git tab**: a commit graph with branch labels, the diff of any commit, and uncommitted changes. It follows along while Claude commits. Right-click to create, rename or delete branches, and run fetch, pull (fast-forward only) and push from the toolbar.
- **Files tab**: browse the worktree and edit files in CodeMirror. If Claude rewrites a file while you are editing it, Ark asks whether to reload or overwrite instead of merging silently.

### It works from a phone

<p align="center">
  <img
    src=".github/assets/ark-mobile-sessions.png"
    width="260"
    alt="The session list on a phone, with three sessions waiting for you"
  />
</p>

The mobile UI has its own session list, chat view, terminal with quick keys, and Japanese IME support. On iPhone, voice mode sends what you say and reads Claude's reply aloud. Remote access goes through a Cloudflare Tunnel that Ark starts for you.

### More

- Paste, drop or attach images, PDFs, text files and spreadsheets to send them to Claude.
- Open the VNC screen of a host you can reach over SSH, such as a Mac's Screen Sharing, in the browser. Ark connects with `ssh -o BatchMode=yes` as the user running the server, so that user needs a key without a passphrase (or one loaded in ssh-agent) and the host already in `known_hosts`.
- Use a different Claude account per repository (Linux only).
- Use Ark in English or Japanese. It follows your browser's language, and you can switch it from the Ark menu at the top of the session list. The macOS app's own dialogs follow the system language.
- When Claude finishes a piece of work, up to three next actions appear as buttons above the chat input. Tap one and its instruction is sent as is. See [Next actions](#next-actions).
- Keep topics set aside mid-conversation as TODOs on the board. Press the TODO button to the left of the chat input and Claude writes the topics it set aside down as TODOs. Only you can complete or delete one. See [Branch TODOs](#branch-todos).
- Start a session in a new worktree from just a prompt (the name is optional): without a parent from the list header or a repository heading, or as a child task split off a session row. See [New tasks](#new-tasks).

## How it works

```text
view:     <config dir>/projects/<cwd>/*.jsonl → tail → Socket.IO → chat view
input:    chat box → Socket.IO → tmux send-keys → claude CLI
terminal: tmux session ←→ ttyd (WebSocket) ←→ ghostty-web
```

- **tmux** keeps each `claude` process in a detached session, so it outlives the Ark server.
- **ttyd** serves that tmux session over a WebSocket, one process per session. In the browser, [ghostty-web](https://github.com/coder/ghostty-web) draws the terminal.
- The chat view reads everything from Claude's transcript files. Ark never parses the terminal screen to recover what was said.
- Session metadata lives in SQLite (`data/sessions.db`).

## Install

### macOS app (Apple Silicon)

```bash
brew install --cask ignission/tap/ark
```

Or download it from [GitHub Releases](https://github.com/ignission/claude-code-ark/releases). Requires macOS 12 (Monterey) or later on arm64; earlier versions are untested.

<details>
<summary>If macOS says "Ark is damaged and can't be opened"</summary>

The `.app` is **not yet signed with a Developer ID or notarized by Apple** (tracked in [#193](https://github.com/ignission/claude-code-ark/issues/193)), so macOS quarantines the downloaded app and reports it as damaged.

> [!CAUTION]
> The steps below deliberately bypass Gatekeeper. Before running them, **confirm that your copy is genuine**:
>
> - It came from `https://github.com/ignission/claude-code-ark/releases`.
> - If you installed through Homebrew Cask, `brew` has already checked the `.zip` against the sha256 in the Cask definition ([`Casks/ark.rb`](https://github.com/ignission/homebrew-tap/blob/main/Casks/ark.rb)), so tampering would have been detected.
> - If you downloaded it directly, compare the sha256 on the GitHub Releases page with the output of `shasum -a 256 Ark-*.zip`.

Once you have confirmed that, remove the quarantine attribute by hand:

```bash
# Assumes the Cask install location (/Applications/Ark.app). Adjust if yours differs.
APP="/Applications/Ark.app"
if [ ! -d "$APP" ]; then
  echo "ERROR: $APP not found. Check where Ark was installed." >&2
  exit 1
fi
xattr -dr com.apple.quarantine "$APP"
```

Homebrew 4.5 removed the `--no-quarantine` switch and the `HOMEBREW_CASK_OPTS=--no-quarantine` environment variable without a replacement ([Homebrew/brew#19046](https://github.com/Homebrew/brew/pull/19046)), so the attribute can only be removed after installation.

</details>

### Run from source (macOS / Linux)

```bash
git clone https://github.com/ignission/claude-code-ark.git
cd claude-code-ark
./scripts/start.sh
```

Then open http://localhost:4001.

All you provide is Node.js >= 22.12.0 and [tmux](https://github.com/tmux/tmux). `start.sh` installs the dependencies and builds Ark (the first run takes a few minutes), and checks the prerequisites every time it starts. If something is missing, it prints how to install it on your machine and stops.

- **pnpm**: `start.sh` fetches it when it is not installed.
- **ttyd**: on Linux, Ark downloads the [official binary](https://github.com/tsl0922/ttyd/releases) into `data/bin/` when it cannot find one, and verifies its sha256. On macOS it tells you to run `brew install ttyd`.
- **Claude Code**: installed as a dependency, so there is nothing else to install.
- **Chromium**: optional, used only for HTML screenshots in the file viewer. Ark looks first in Playwright's browser cache (including `PLAYWRIGHT_BROWSERS_PATH`), then for a system Chromium or Chrome.
- **GitHub CLI (`gh`)**: optional, used only to show pull requests and checks on session rows. Run `gh auth login` as the user that runs the server.

To update, run `git pull` and then `./scripts/start.sh` again; it reinstalls and rebuilds when the commit has changed. Set `PORT` to change the port (default 4001). Run `./scripts/start.sh --help` for the options.

## Remote access

Install [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/), then:

```bash
./scripts/start.sh --quick
```

Ark prints a QR code and a temporary `*.trycloudflare.com` URL protected by a random token. For a fixed domain behind Cloudflare Access, set `ARK_PUBLIC_DOMAIN` and run `pnpm start:remote`.

## Branch TODOs

Topics set aside mid-conversation are kept as TODOs. Press the TODO button to the left of the chat input, and Claude writes down the topics it put off in this conversation with the MCP tool `todo_add`. Type something first, and that text becomes the TODO. The diagram button next to it works the same way: it asks Claude to draw the last explanation (or the text you typed) on the board as a comic, with panels and speech bubbles.

TODOs are not listed in a tab; you see them on the board. When Claude draws a TODO on a board and puts `data-ark-todo="<id>"` on that element, Ark adds the buttons there. Open TODOs that are not drawn are listed in the lower left of the board ("TODOs not on the board"), and the board pane shows the same list when no diagram is open. The number of open TODOs shows on the session row and next to the Board tab. Claude cannot complete or delete a TODO.

From the buttons of a TODO you can start a conversation on that topic in the original session ("Discuss here") or in a new worktree ("New worktree"). In the original session, the TODO text goes into the chat input as a draft and you press send yourself. In a new worktree, the [New task](#new-tasks) dialog opens with the task name set to the short English name Claude gave when adding the TODO (or `todo-<first 6 chars of id>`); starting it sends the TODO text as the first message, with the original worktree as the parent. While the session you started in a new worktree is still there, the start buttons are replaced by a yellow "Go to <name>" button that opens that session (a second one is not started from the same TODO). The "Done" button next to it asks for confirmation, then deletes the session and worktree you started and marks the TODO as done (uncommitted changes are lost). Delete the session and the start buttons come back.

Existing sessions do not get branch TODOs until `claude` is restarted, because `claude` reads the MCP tool list at startup.

## Next actions

When Claude finishes a piece of work, it offers one to three next steps with the MCP tool `next_actions`. They appear as buttons above the chat input, each with a label and a reason. Tap one and the instruction Claude prepared is sent as is, so you can move on without typing. A draft in the input box is left untouched.

The buttons disappear once you reply (from the chat input, the terminal, or another device). They are hidden while Claude is working and while it waits for a confirmation or an answer. Claude does not offer buttons when there is no next step, or when it only answered a question.

Ark tells sessions to offer the buttons through its SessionStart hook. Existing sessions do not get next actions until `claude` is restarted, because `claude` reads the MCP tool list and the hook text at startup.

## New tasks

From just a task name and a prompt, Ark creates a worktree, starts a session and sends the first message in one go. The task name becomes the branch name. The task name is optional. When it is empty, Ark makes the branch name from the alphanumeric words in the first line of the prompt (or `task-<MMDD>-<HHmm>` when there are none, with a suffix such as `-2` when the branch already exists), and uses the first line of the prompt as the worktree's display name. There are two entry points.

- **"New task" above the list, and "+" on a repository heading:** creates a task with no parent. Pick the repository ("+" on a heading fills in that repository); leave the base branch empty to branch from the repository's default branch (`origin/HEAD`).
- **"Split child task" in a session row's menu** (right-click or `…` on desktop, `⋮` on mobile): that row's worktree becomes the parent, and the base branch is prefilled with the parent's current branch. Leave it empty to branch from the repository's default branch.

Claude inside a session can do the same with the MCP tool `task_start`. The calling session's worktree becomes the parent, and the base branch defaults to the parent's current branch. Passing `repo` (an absolute path, or the trailing part of one such as `owner/name`) creates the child in another repository, based on the latest remote default branch of that repository (fetched first, e.g. `origin/main`); only repositories that appear in Ark's repository picker can be named. This lets one session act as the entry point and hand out work to each repository. The child's result is not sent back to the parent. When the parent needs the current state of its children it calls `task_list`, which returns each child's status group, branch, and pull request, not what the child said. If claude is slow to start, `task_start` returns with `firstPrompt: pending` before the first message is sent, and Ark keeps going and sends it; `firstPrompt` in `task_list` tells whether it arrived. Children are listed in the sidebar at the same level as every other row (they are not grouped under or indented below their parent).

The first message is sent only after Ark sees claude running and waiting for input (it reads the CLI's status file, so Linux only). If it cannot tell, for example because a startup confirmation is still on screen, it does not send and tells you instead. The worktree and session stay, so you can open it and send by hand.

## Home

Instead of moving between one session per repository, you can make a single session your entry point. Choose "Set main as home" in the `…` menu (`⋮` on mobile) of a repository heading in the list, and that repository's main worktree becomes home. Main worktrees are not listed, except home, which is pinned at the top of the list.

- On desktop the conversation moves to the left and the task list to the right. Home is pinned at the top of the list, and the tabs of opened sessions are not shown. While a task is open, "Back to home" above the conversation takes you back
- Ark opens on the home conversation, and starts the home session if it is not running
- Ask home for work, and Claude in home hands it out to each repository with `task_start` and its `repo`, and answers how it is going with `task_list`
- Type `@` in the chat input to pick from the repositories Ark knows. The input gets `@name`, which is replaced with the repository's absolute path when you send (the conversation keeps showing `@name`). This works in any conversation
- TODOs that Claude in home adds with `todo_add` show on the board of the home conversation. A TODO with `repo` starts as a new task in that repository with "Start in <repo name>"
- "Unset home" in the home row's menu brings the previous layout back

Ark never adds instructions to the home session. What home does is decided by that directory's `CLAUDE.md` and `.claude/`.

## Configuration

| Option                  | Description                                                    |
| ----------------------- | -------------------------------------------------------------- |
| `--skip-permissions`    | Start Claude with `--dangerously-skip-permissions`             |
| `--repos /path1,/path2` | Restrict Ark to these repositories                             |
| `--quick` / `-q`        | Start a Quick Tunnel (temporary URL + token authentication)    |
| `--remote` / `-r`       | Start a Named Tunnel (fixed URL + Cloudflare Access)           |

| Environment variable        | Description                                                       |
| --------------------------- | ----------------------------------------------------------------- |
| `PORT`                      | Server port (default: 4001)                                       |
| `ARK_HOST`                  | Address to listen on (default: `127.0.0.1`)                       |
| `SKIP_PERMISSIONS`          | `true` to skip permission prompts                                 |
| `ARK_PUBLIC_DOMAIN`         | Fixed domain for the Named Tunnel                                 |
| `ARK_TUNNEL_NAME`           | Named Tunnel name (default: `claude-code-ark`)                    |

A Named Tunnel forwards to the origin in your cloudflared config (the ingress in `~/.cloudflared/config.yml`). Ark listens on 127.0.0.1 by default, so set the origin to `http://127.0.0.1:4001`. `localhost` can resolve to `::1` and miss it.

## Known limitations

- **One user only.** There are no per-session permissions, and there is no plan to add them.
- **The macOS app is unsigned** ([#193](https://github.com/ignission/claude-code-ark/issues/193)), and there is no packaged app for Linux or Windows. On Linux, run from source.
- **The Git tab does not edit the working tree.** It manages branches and runs fetch, pull (fast-forward only) and push, but you cannot stage, commit, discard or check out from it. Deleting a branch that a worktree has checked out removes that whole worktree and stops its session, after a confirmation.
- **The Files tab edits existing files only.** It cannot create, delete or rename them.
- **The Git tab and file editing are desktop only.** On a phone, files open read-only.
- **Per-repository accounts work on Linux only**, because macOS keeps Claude's credentials in the Keychain.
- **Voice mode is for iPhone** and runs only while the screen is on and Ark is in the foreground.

## Development

| Command           | Description                     |
| ----------------- | ------------------------------- |
| `pnpm dev`        | Frontend dev server             |
| `pnpm dev:server` | Backend dev server              |
| `pnpm dev:full`   | Both                            |
| `pnpm dev:quick`  | Backend with a Quick Tunnel     |
| `pnpm build`      | Production build                |
| `pnpm start`      | Run the production build        |
| `pnpm check`      | Lint and type check             |
| `pnpm test`       | Unit tests                      |

## License

[Apache License 2.0](LICENSE)
