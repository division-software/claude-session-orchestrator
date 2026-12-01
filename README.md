# claude-session-orchestrator

An MCP server that lets you manage **all your Claude Code sessions, on all your machines, from one place**. That place can be the Claude mobile app (including voice mode), claude.ai, or another Claude Code session.

Ask "how are my projects doing?" while you're away from the keyboard. Then start a session on your GPU box, approve a pending permission prompt, or read what a session did. You never open a terminal.

- **Sessions run in tmux** on your machines, reached over SSH (Tailscale works well). Each session starts with `--remote-control`, so it also shows up in the Claude app.
- **Hooks report state.** Claude Code's `Notification`, `Stop` and `SessionEnd` hooks tell the server which sessions are waiting for input or approval.
- **Shared memory.** A git repo of markdown notes ("the brain"), with shared knowledge and skills. It is injected into each new session through `CLAUDE.md`.
- **Local LLMs.** Small jobs can go to OpenAI-compatible endpoints (Ollama, LM Studio, llama.cpp, vLLM), with routing that never uses a laptop running on battery.
- **No model calls of its own.** The thinking stays in your Claude subscription; this server only forwards commands.

> Status: early (0.1). Tested end to end against Claude Code 2.1.319 on Linux. The macOS and multi-machine paths are covered by tests but have had little real-world use. Issues and PRs are welcome.

## How it works

```
 Claude app / voice ──HTTPS──▶ Cloudflare Tunnel + Access ──▶ orchestrator (/mcp) on an always-on "hub"
                                                                 │  SQLite: sessions, events, audit log
                                                                 │  ~/brain: shared memory (git)
                                                     SSH / local sh
                                          ┌──────────────────────┼──────────────────────┐
                                        hub                     gpu                   laptop
                                 tmux: cc-<project>-<id>   tmux: cc-…              tmux: cc-…
                                 claude --remote-control …
                                          └───── hooks POST /events (Bearer EVENTS_TOKEN) ─────┘
```

## Tools (27, plus 3 WhatsApp tools when configured)

| Tool | What it does |
| --- | --- |
| `overview()` | One line per session, plus what is waiting on you. "How are my projects doing?" |
| `events_pending()` | Sessions waiting for your input or approval, oldest first |
| `events_wait(cursor?, session?, seconds=90)` | Long-poll: blocks until a session finishes a turn, needs you, or ends (pushed by the hooks), and returns what happened with the reply text. Pass the returned `cursor` back to keep listening without missing or repeating events |
| `machine_list()` / `machine_status(machine)` | Reachability, session count, laptop power (AC or battery); CPU, RAM, disk, GPU/VRAM, link type, LLM endpoints |
| `session_list(machine?)` | Status: `working`, `waiting_input`, `waiting_approval`, `idle` or `stopped` |
| `session_start(project, machine?, prompt?, remote_control?, name?, create?, repo?)` | Refreshes the shared context, then starts Claude Code in tmux in the project's own folder, named after the project (`cc-<project>`, then `cc-<project>-2`…). `create=true` registers a new project and gives it its own folder and git repo (or clones `repo`). Remote Control is on, labeled with the session's name, so it shows in the Claude app, unless `remote_control=false` or the machine's `remote_control: false` |
| `session_read(session, mode=reply\|summary\|tail)` | `reply` (default): the latest reply text, tools used and files changed, read from Claude Code's own transcript; or a short terminal status, or the cleaned terminal text |
| `session_send(session, message, wait=90)` | Types a message, presses Enter, and waits for the reply in the same call (`wait=0` returns at once). A stopped session is woken first by resuming its conversation; a session waiting for approval is refused (use `session_approve`) |
| `session_wait(session, seconds=60)` | Waits for a working session to finish its turn, then returns its reply |
| `session_approve(session, yes\|no\|always, wait=30)` | Answers the menu on screen (tool permissions, trust dialogs) and waits for what happens next |
| `session_interrupt(session)` / `session_stop(session, graceful\|kill, confirm?)` | Esc / `/exit`, or kill (kill needs `confirm=true`) |
| `session_keep(session, keep=true)` | Exempt a session from the idle cleanup (sessions idle 48 h, or 2 h while RAM is low, are stopped; `session_send` resumes them) |
| `session_delete(session \| all_stopped, delete_transcript?, confirm)` | Cleanup: stop if running and forget the session; optionally delete its Claude Code transcript |
| `whatsapp_search(query)` / `whatsapp_summary(hours=24)` / `whatsapp_send(recipient, text, confirm)` | Proxy to the private local WhatsApp MCP (set `WHATSAPP_ENV_FILE` to its `.env`). `whatsapp_send` takes only a phone number or JID, never a name, and needs `confirm=true` |
| `memory_search` / `memory_read` / `memory_write` / `memory_append` / `memory_delete` | The brain; every write is a git commit, and delete needs `confirm=true` |
| `memory_link(project, shared_path)` / `project_context(project)` | Link shared knowledge to a project / get everything a session on that project should know |
| `project_sessions(project)` | Every session the project has had, on any machine, with its Claude Code session id |
| `llm_list()` / `llm_run(task, endpoint=auto, …)` | Local models with auto routing |
| `agent_run(agent, task)` / `agent_status(job_id)` | Local agents (HTTP or CLI) as background jobs |

Every result is JSON whose first field is a one-sentence `summary`, written for voice. Long diffs and logs are never dumped. Sessions can be named by project alias ("my app"), and every call goes into an audit log.

## Install

Requirements: Node ≥ 24, plus `tmux`, `git` and Claude Code on each machine you want to manage. You also need key-only SSH from the hub to the other machines. `jq` is needed on each machine for the hook installer.

### With the CLI (Claude Code, Codex, Cursor, any MCP client)

The package is not on npm yet, so install from a checkout:

```sh
git clone https://github.com/division-software/claude-session-orchestrator && cd claude-session-orchestrator
npm ci && npm run build
node dist/cli.js init                 # ~/.config/session-orchestrator: this machine, tokens (0600), empty projects.yaml
node dist/cli.js install claude       # or: codex, cursor, print (JSON for any other MCP client)
node dist/cli.js hooks local local    # status hooks; for another machine: hooks me@gpu gpu http://hub:8787
node dist/cli.js serve                # keep running (systemd/launchd) so hooks can report status
```

`install` registers the server over stdio as `node <checkout>/dist/cli.js stdio` and copies the `manage-sessions` skill (`~/.claude/skills` for Claude Code, `~/.agents/skills` for Codex), so keep the checkout where it is. Add more machines to `~/.config/session-orchestrator/machines.yaml`; projects are added by `session_start create=true` or by hand. Set `ORCH_HOME` to keep the config somewhere else.

### As a plugin

```
/plugin marketplace add division-software/claude-session-orchestrator
/plugin install session-orchestrator-local@session-orchestrator   # self-hosted, stdio; also loads in Codex and Cursor
/plugin install session-orchestrator@session-orchestrator         # hosted connector, see Hosted mode
```

The self-hosted plugin starts the server with `npx -y github:division-software/claude-session-orchestrator stdio` (built on first run, then cached). It still needs `init`, `hooks` and `serve` above, once.

### From a checkout

```sh
git clone https://github.com/division-software/claude-session-orchestrator && cd claude-session-orchestrator
npm ci
cp config/machines.example.yaml config/machines.yaml   # your machines
cp config/projects.example.yaml config/projects.yaml   # your projects and their spoken aliases
cp config/llm.example.yaml config/llm.yaml             # optional: local models and agents
cp .env.example .env                                   # set EVENTS_TOKEN and MCP_TOKEN: openssl rand -hex 32 (chmod 600 .env)
npm start                                              # http://127.0.0.1:8787/mcp
```

Install the hooks on each machine. This adds `Notification`, `Stop` and `SessionEnd` hooks to `~/.claude/settings.json` and keeps your existing hooks. Each machine receives only its own token, derived from `EVENTS_TOKEN`, so it can report only its own sessions:

```sh
scripts/install-hooks.sh local hub http://127.0.0.1:8787
scripts/install-hooks.sh me@gpu gpu http://hub:8787
```

Use it from Claude Code right away:

```sh
claude mcp add -s user --transport http orchestrator http://127.0.0.1:8787/mcp --header "Authorization: Bearer $MCP_TOKEN"
```

To use it from the Claude app or voice mode, publish `/mcp` through a Cloudflare Tunnel with Access in front, then add it as a custom connector. [deploy/README.md](deploy/README.md) covers that, plus systemd, skills, and Claude Code sessions as clients.

## Hosted mode (beta)

Instead of exposing your own server, sign in to the hosted service with GitHub or Google, and let your hub **dial out** to it:

1. In Claude, add a custom connector with the service's `/mcp` URL and sign in.
2. Open `/dashboard` on the service, create an agent token, and add it to your hub's `.env`:
   ```sh
   ORCH_CLOUD_URL=wss://<service>/agent
   ORCH_AGENT_TOKEN=cso_...
   ```
3. Run `npm start` as usual. The agent connects out (nothing listens publicly) and serves the same 25 tools to your signed-in account only.

The hosted part, in `worker/`, is a Cloudflare Worker. It handles OAuth 2.1 with `@cloudflare/workers-oauth-provider`, runs a stateless `/mcp` endpoint, and keeps one Durable Object per user holding that user's agent connection. It stores no tool arguments, sessions, keys or notes. Those stay on your machine. See [worker/README.md](worker/README.md) to deploy your own.

## Configuration

- `machines.yaml`: `id`, `ssh_host`, `user`, `os` (`linux` or `macos`), `projects_root`, `local: true` for the hub itself, an optional `claude_cmd`, and `remote_control` (default `true`): sessions on the machine get Remote Control so they show in the Claude app. That covers sessions started with `session_start` and sessions the orchestrator wakes, including ones started outside it. `false` turns it off for that machine; `session_start(remote_control=true)` still turns it on for one session.
- `projects.yaml`: `id`, spoken `aliases`, default `machine`, `path`, optional `repo` (git URL, cloned when a machine lacks the folder), and `shared` brain paths to always include. `session_start create=true` appends new projects here.
- `llm.yaml`: `endpoints` (`id`, `machine`, `url` including `/v1`, `model`, `ctx`, `requires_ac`), `routing.order`, and `agents` (`url` or `cmd`).
- `.env`: `EVENTS_TOKEN`, `MCP_TOKEN`, `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`, `PORT`, `HOST`, `DB_PATH`, `CONFIG_DIR`, `BRAIN_DIR`, `REMOTE_BRAIN_DIR`, `BRAIN_PUSH`, `LLM_TIMEOUT_S`.

### Shared memory layout

```
~/brain/                    git repo on the hub (BRAIN_DIR), created on first start
  index.md                  your map of projects, tags and relations
  shared/<topic>/           cross-project knowledge: deployment, branding, infra…
  projects/<p>/*.md         project notes and decisions
  projects/<p>/links.md     shared paths linked with memory_link
  projects/<p>/log.md       one entry per ended session
  projects/<p>/context.md   generated at session_start (gitignored)
  skills/<name>/            shared Claude Code skills; scripts/link-skills.sh symlinks them into ~/.claude/skills
```

At `session_start`, `context.md` is rebuilt from the project's notes, its linked shared files, related skills and the last 8 entries of `log.md` (each ended session's last ask, reply, changed files and Claude Code session id), so a new session continues where the earlier ones left off, on any machine. It is copied to the target machine, and the project's `CLAUDE.md` gets `@…/context.md` once. On a project's first start, Claude Code asks "Allow external CLAUDE.md file imports?", and you can answer with `session_approve`.

## Security model

- **No caller is trusted by network address.** Every `/mcp` request needs `Authorization: Bearer $MCP_TOKEN` (Claude Code, scripts) or a valid Cloudflare Access JWT (the Claude app through the tunnel). The JWT is checked for its signature against your team's Access certs, plus its audience (`CF_ACCESS_AUD`), issuer and expiry. Loopback gets no exception, because every process on the host shares it and a DNS-rebinding web page arrives from it.
- **`/events`** needs the sending machine's own token, `HMAC-SHA256(EVENTS_TOKEN, machine-id)`. A machine can only report sessions that belong to it. On every machine the hook script reads the token from a 0600 file, never from its command line.
- There is no general "run a shell command" tool; only the tools above. Every argument is shell-quoted, session names are validated, and tmux targets match session names exactly.
- Destructive actions (`session_stop kill`, `memory_delete`) need `confirm=true`. Brain paths can't escape the repo, even through symlinks, or touch `.git`.
- Use a dedicated, key-only SSH user. Secrets live in `.env`, which is gitignored; keep it `chmod 600`.
- Security fixes are tracked in the commit history, with a regression test for each. The project was audited with [cloudflare/security-audit-skill](https://github.com/cloudflare/security-audit-skill).

## Development

```sh
npm test            # unit tests + end-to-end: real HTTP server, private tmux server, fake claude, fake OpenAI endpoint
npm run typecheck
```

The TypeScript runs directly on Node (type stripping); there is no build step. `src/summarize.ts` reads Claude Code's terminal UI with regexes. When Claude Code changes its wording, add a captured pane to `test/fixtures/` and adjust it.

## Design notes and limits

- **Stateless MCP over HTTP.** Each request gets a fresh server, and all state lives in SQLite (`node:sqlite`).
- **Status** comes from hooks first. The pane is a fallback for prompts that fire no hook, and it only overrides on clear signals.
- **Approving prompts:** numbered menus get the digit, and unnumbered dialogs get arrow keys plus Enter, based on the menu read off the screen.
- **Laptop power:** nothing ever wakes a sleeping laptop. A Mac on battery counts as unavailable for `requires_ac` endpoints.
- **Planned:** push notifications for pending approvals, and embedding search over the brain.

## License

[MIT](LICENSE)
