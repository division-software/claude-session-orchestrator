import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { findMachine, findProject, projectDir, saveProject, UserError, type Machine, type Project } from '../config.ts';
import { injectContext, logSession } from './memory.ts';
import type { SessionRow } from '../db.ts';
import { detectStatus, menuKeys, summarize, tail, type Status } from '../summarize.ts';
import * as tmux from '../tmux.ts';
import { deleteTranscript, lastTurn, readTranscript } from '../transcript.ts';
import { q, qpath, runOk } from '../transport/ssh.ts';
import { ago, tool, type Ctx } from './common.ts';

const SPOKEN: Record<Status, string> = {
  working: 'working', waiting_input: 'waiting for input', waiting_approval: 'waiting for approval',
  idle: 'idle', stopped: 'stopped',
};

/** Project of a session started outside the orchestrator: the longest known project id in its name. */
export function projectOf(ctx: Ctx, name: string): string {
  const rest = name.slice(3);
  const known = ctx.cfg.projects.map((p) => p.id).filter((id) => rest === id || rest.startsWith(`${id}-`));
  return known.sort((a, b) => b.length - a.length)[0] ?? rest.replace(/-[^-]+$/, '');
}

/** cc-<project>, or cc-<project>-2, -3… : never reuses a name the DB still tracks, so history stays per session. */
function freeName(ctx: Ctx, live: string[], pid: string): string {
  const taken = new Set([...live, ...ctx.db.sessions().map((r) => r.name)]);
  for (let i = 1; ; i++) {
    const n = i === 1 ? `cc-${pid}` : `cc-${pid}-${i}`;
    if (!taken.has(n)) return n;
  }
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/**
 * Make sure the project has its own folder on the machine: clone `repo` if it is missing,
 * or (when missing, or with `create`) make it and `git init` it. Returns what was done, for the summary.
 */
async function ensureProjectDir(m: Machine, p: Project, create: boolean): Promise<string | undefined> {
  const dir = qpath(projectDir(m, p));
  const exists = await runOk(m, `test -d ${dir}`).then(() => true, () => false);
  if (!exists && p.repo) {
    // `--` so a repo value starting with "-" cannot be read as a git option.
    await runOk(m, `mkdir -p "$(dirname ${dir})" && git clone -q -- ${q(p.repo)} ${dir}`, 300_000)
      .catch((e) => { throw new UserError(`Could not clone ${p.repo} on ${m.id}: ${(e as Error).message.slice(0, 200)}`); });
    return `Cloned ${p.repo}.`;
  }
  if (exists && !create) return undefined;
  // A folder inside some other repo still gets its own: a project must never share a repo by accident.
  const top = await runOk(m, `cd ${dir} && test "$(git rev-parse --show-toplevel 2>/dev/null)" = "$(pwd -P)"`).then(() => true, () => false);
  if (exists && top) return undefined;
  await runOk(m, `mkdir -p ${dir} && git -C ${dir} init -q${p.repo ? ` && git -C ${dir} remote add origin -- ${q(p.repo)}` : ''}`);
  return `Created ${projectDir(m, p)} with a new git repo.`;
}

/**
 * Pre-accept Claude Code's first-run prompts for a folder this orchestrator just made: "trust this folder"
 * and "allow external CLAUDE.md imports" (the brain context). Keys are per folder in ~/.claude.json.
 * shortcut: read-modify-write races a Claude Code process writing the file at the same instant; the window is
 * one jq run, and losing it only means the prompt shows once.
 */
async function trustFolder(m: Machine, dir: string): Promise<string | undefined> {
  const keys = '{hasTrustDialogAccepted: true, hasClaudeMdExternalIncludesApproved: true, hasClaudeMdExternalIncludesWarningShown: true}';
  return runOk(m, `command -v jq >/dev/null || exit 3; umask 077; d=$(cd ${qpath(dir)} && pwd -P) && f="$HOME/.claude.json" &&
    { [ -s "$f" ] || echo '{}' > "$f"; } && jq --arg d "$d" '.projects[$d] = ((.projects[$d] // {}) + ${keys})' "$f" > "$f.cso-tmp" && mv "$f.cso-tmp" "$f"`)
    .then(() => undefined, () => `Could not pre-trust the folder (needs jq on ${m.id}); answer the first prompt with session_approve.`);
}

export interface LiveSession extends SessionRow { reachable: boolean; last_activity: number | null }

/** Reconcile tmux reality with the DB: new sessions get adopted, vanished ones become stopped. */
export async function refresh(ctx: Ctx, machine?: string): Promise<LiveSession[]> {
  const ms = machine ? [findMachine(ctx.cfg, machine)] : ctx.cfg.machines;
  const snaps = await Promise.all(ms.map(async (m) => {
    try { return { m, live: await tmux.snapshot(m) }; } catch { return { m, live: null }; }
  }));
  const out: LiveSession[] = [];
  for (const { m, live } of snaps) {
    const rows = new Map(ctx.db.sessions().filter((r) => r.machine === m.id).map((r) => [r.name, r]));
    if (live) {
      for (const s of live) {
        const owner = ctx.db.session(s.name)?.machine;
        if (owner && owner !== m.id) continue; // same name already tracked on another machine
        if (!rows.has(s.name)) {
          // Started outside the orchestrator: project is the middle of cc-<project>-<id>.
          // Not started by us, so its Remote Control is unknown; waking it later follows the machine's setting.
          ctx.db.upsertSession({ name: s.name, machine: m.id, project: projectOf(ctx, s.name), status: 'idle', remote_control: m.remote_control ? 1 : 0 });
        }
        const row = ctx.db.session(s.name)!;
        const seen = detectStatus(s.pane);
        // Pane regex is the fallback for missed hooks; it only overrides when it sees something definite.
        if (seen && seen !== row.status) ctx.db.setStatus(s.name, seen, row.last_message);
        out.push({ ...ctx.db.session(s.name)!, reachable: true, last_activity: s.activity });
        rows.delete(s.name);
      }
      for (const r of rows.values()) {
        if (r.status !== 'stopped') ctx.db.setStatus(r.name, 'stopped');
      }
    } else {
      for (const r of rows.values()) if (r.status !== 'stopped') out.push({ ...r, reachable: false, last_activity: null });
    }
  }
  return out;
}

/** Accept a full session name or a project id/alias that has exactly one live session. */
export function resolve(ctx: Ctx, name: string): SessionRow & { m: ReturnType<typeof findMachine> } {
  const n = name.trim().toLowerCase();
  let row = ctx.db.session(n) ?? ctx.db.session(`cc-${n}`);
  if (!row) {
    let pid: string | undefined;
    try { pid = findProject(ctx.cfg, n).id; } catch { /* not a project name */ }
    const cands = ctx.db.sessions().filter((r) => r.status !== 'stopped' && (r.project === pid || r.project === n));
    if (cands.length > 1) throw new UserError(`"${name}" matches ${cands.length} sessions: ${cands.map((c) => c.name).join(', ')}. Say which one.`);
    row = cands[0];
  }
  if (!row || row.status === 'stopped') throw new UserError(`No running session called "${name}".`);
  return { ...row, m: findMachine(ctx.cfg, row.machine) };
}

/** Like resolve(), but also finds stopped sessions (for deletion). */
function findAny(ctx: Ctx, name: string): SessionRow {
  const n = name.trim().toLowerCase();
  const row = ctx.db.session(n) ?? ctx.db.session(`cc-${n}`);
  if (row) return row;
  let pid: string | undefined;
  try { pid = findProject(ctx.cfg, n).id; } catch { /* not a project name */ }
  const cands = ctx.db.sessions().filter((r) => r.project === pid || r.project === n);
  if (cands.length > 1) throw new UserError(`"${name}" matches ${cands.length} sessions: ${cands.map((c) => c.name).join(', ')}. Say which one.`);
  if (!cands.length) throw new UserError(`No session called "${name}".`);
  return cands[0];
}

/** Best effort "what happened in this session" entry in the brain's projects/<p>/log.md. */
export async function writeLog(ctx: Ctx, s: SessionRow, m: Machine, note?: string) {
  try {
    let text = note ?? '';
    const tr = await readTranscript(m, s.transcript, s.claude_id).catch(() => null);
    const raw = tr ? null : await tmux.capture(m, s.name, 400).catch(() => null);
    if (tr) {
      const t = lastTurn(tr);
      const reply = t.reply.length > 600 ? `${t.reply.slice(0, 600)}…` : t.reply;
      text = [note, t.prompt && `Last ask: ${t.prompt.slice(0, 200)}`, reply && `Last reply: ${reply}`,
        t.files.length && `Files changed: ${t.files.join(', ')}`].filter(Boolean).join('\n');
    } else if (raw) {
      const sum = summarize(raw);
      text = [note, sum.last_action && `Last action: ${sum.last_action}`, `${sum.changed_files_count} files changed`,
        sum.last_error && `Last error: ${sum.last_error}`].filter(Boolean).join('. ') + '.';
    }
    await logSession(ctx, s.project, s.name, `Machine: ${m.id}.${s.claude_id ? ` Claude session: ${s.claude_id}.` : ''}\n${text || 'Session ended.'}`);
  } catch (e) {
    console.error(`session log for ${s.name} failed:`, (e as Error).message);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DONE: Status[] = ['idle', 'waiting_input', 'waiting_approval', 'stopped'];
const WAIT = (dflt: number) => z.number().int().min(0).max(100).default(dflt)
  .describe('Seconds to wait for the session to finish its turn and return its reply (0 = return at once; max 100)');

/**
 * Wait until the session's turn ends: a hook reports idle/waiting after `since`, or (without hooks)
 * the pane shows a permission prompt, or stops showing "esc to interrupt" for two polls in a row.
 */
async function waitTurn(ctx: Ctx, name: string, m: Machine, since: number, seconds: number): Promise<boolean> {
  const end = Date.now() + seconds * 1000;
  let quiet = 0;
  while (Date.now() < end) {
    await sleep(2000);
    const row = ctx.db.session(name);
    if (row && DONE.includes(row.status) && row.status_since > since) return true;
    const pane = await tmux.capture(m, name, 30).catch(() => null);
    if (pane === null) return true; // session is gone
    const seen = detectStatus(pane);
    if (seen === 'waiting_approval') { ctx.db.setStatus(name, 'waiting_approval'); return true; }
    quiet = seen === 'working' ? 0 : quiet + 1;
    if (quiet >= 2 && Date.now() - since > 4000) return true;
  }
  return false;
}

/** The session's latest turn: exact reply from the transcript, else a pane summary. */
export async function report(ctx: Ctx, name: string, m: Machine, done = true) {
  const row = ctx.db.session(name)!;
  const label = `${row.project} on ${m.id}`;
  const status = SPOKEN[row.status];
  const raw = await readTranscript(m, row.transcript, row.claude_id).catch(() => null);
  if (raw) {
    const t = lastTurn(raw);
    const first = t.reply.split(/(?<=[.!?])\s/)[0]?.slice(0, 220) ?? '';
    const changed = t.files.length ? ` ${t.files.length} file${t.files.length === 1 ? '' : 's'} changed.` : '';
    const head = !done ? `${label} is still working.` : row.status === 'waiting_approval' ? `${label} is waiting for your approval.` : `${label} replied:`;
    return {
      summary: `${head}${first ? ` ${first}` : ''}${changed}${!done ? ' Call session_wait to keep waiting.' : ''}`,
      status: row.status, done, reply: t.reply || null, prompt: t.prompt, actions: t.actions, files_changed: t.files,
      ...(row.status === 'waiting_approval' && { waiting_for: summarize(await tmux.capture(m, name, 30).catch(() => '')).waiting_for }),
    };
  }
  const sum = summarize(await tmux.capture(m, name, 200).catch(() => ''));
  const parts = [sum.waiting_for && `Waiting: ${sum.waiting_for}`, sum.last_action && `Last: ${sum.last_action}`,
    sum.last_error && `Error: ${sum.last_error}`].filter(Boolean);
  return { summary: `${label} is ${status}.${parts.length ? ` ${parts.join('. ')}.` : ''}${!done ? ' Call session_wait to keep waiting.' : ''}`, status: row.status, done, ...sum };
}

async function sendAndWait(ctx: Ctx, s: SessionRow & { m: Machine }, wait: number, sent: number) {
  if (!wait) return null;
  const done = await waitTurn(ctx, s.name, s.m, sent, wait);
  return report(ctx, s.name, s.m, done);
}

/** Log the session to the brain, then /exit it (graceful) or close its tmux session (kill). */
export async function stopSession(ctx: Ctx, s: SessionRow, m: Machine, mode: 'graceful' | 'kill', note?: string) {
  await writeLog(ctx, s, m, note); // while the pane still exists
  // Mark stopped first so the SessionEnd hook that /exit triggers does not log a second time.
  ctx.db.setStatus(s.name, 'stopped', note ?? null);
  if (mode === 'kill') await tmux.kill(m, s.name);
  else await tmux.sendText(m, s.name, '/exit');
}

/**
 * Bring a stopped session back: same tmux name, same Claude Code conversation (--resume), same folder.
 * Returns a sentence for the summary.
 */
async function wake(ctx: Ctx, row: SessionRow): Promise<string> {
  const m = findMachine(ctx.cfg, row.machine);
  if (await tmux.capture(m, row.name, 1).then(() => true, () => false)) {
    ctx.db.setStatus(row.name, 'idle'); // marked stopped but its pane is still there: just use it
    return '';
  }
  if (!row.claude_id) throw new UserError(`${row.name} has stopped and its conversation id is unknown; start a new session instead.`);
  const p = findProject(ctx.cfg, row.project);
  const label = q(row.name.slice(3));
  const cmd = `${m.claude_cmd} --name ${label}${row.remote_control ? ` --remote-control ${label}` : ''} --resume ${row.claude_id}`;
  await tmux.newSession(m, row.name, projectDir(m, p), cmd);
  ctx.db.setStatus(row.name, 'waiting_input');
  await sleep(3000); // let Claude Code draw its input box before we type into it
  return `Woke ${row.project} (resumed its conversation). `;
}

export function line(s: LiveSession) {
  const where = s.reachable ? '' : ' (machine unreachable, last known)';
  return `${s.project} on ${s.machine}: ${SPOKEN[s.status]} since ${ago(s.status_since)}${where}.`;
}

export function register(server: McpServer, ctx: Ctx) {
  tool(server, ctx, 'session_list', 'List Claude Code sessions with project, machine, status, last activity and Remote Control flag.',
    { machine: z.string().optional() },
    async ({ machine }) => {
      const ss = await refresh(ctx, machine);
      return {
        summary: ss.length ? `${ss.length} sessions. ${ss.map(line).join(' ')}` : 'No sessions running.',
        sessions: ss.map((s) => ({
          name: s.name, project: s.project, machine: s.machine, status: s.status,
          last_activity: s.last_activity && new Date(s.last_activity).toISOString(),
          remote_control: !!s.remote_control, machine_reachable: s.reachable, keep: !!s.keep,
        })),
      };
    });

  tool(server, ctx, 'session_start', 'Start a new Claude Code session in tmux for a project, always in the project\'s own folder (Remote Control on unless remote_control is false or the machine turns it off, so it shows in the Claude app). The session is named after the project. Machine defaults to the project\'s machine. An unknown project name is a new project: it gets its own folder and git repo (or a clone of repo), is registered, and the folder is pre-trusted in Claude Code so no trust prompt blocks the session. It never falls back to another project\'s folder.',
    {
      project: z.string().describe('Project id or spoken alias, or a new project\'s name'),
      create: z.boolean().default(false).describe('Also git init an existing folder that is not its own repo (new names and missing folders are always created)'),
      repo: z.string().optional().describe('For a new project: git URL to clone (or to set as origin)'),
      machine: z.string().optional(),
      prompt: z.string().optional().describe('First message for the session'),
      remote_control: z.boolean().optional().describe('Default: the machine\'s remote_control setting (on unless machines.yaml turns it off)'),
      name: z.string().optional().describe('Custom short name; becomes cc-<name>'),
      wait: WAIT(45),
    },
    async ({ project, create, repo, machine, prompt, remote_control, name, wait }) => {
      let p: Project | undefined;
      try { p = findProject(ctx.cfg, project); } catch { /* new project: created below */ }
      if (p && repo && p.repo !== repo) throw new UserError(`${p.id} already exists${p.repo ? ` with repo ${p.repo}` : ''}; edit projects.yaml to change it.`);
      const mid = machine ?? p?.machine ?? (ctx.cfg.machines.find((x) => x.local) ?? ctx.cfg.machines[0])?.id;
      if (!mid) throw new UserError('No machines configured.');
      const m = findMachine(ctx.cfg, mid);
      const rc = remote_control ?? m.remote_control;
      const live = (await tmux.snapshot(m)).map((s) => s.name); // also fails fast when the machine is unreachable
      // "smart_home" must reuse smart-home, not register a second project with the same id.
      if (!p) p = ctx.cfg.projects.find((x) => x.id === slug(project));
      const isNew = !p;
      if (!p) {
        const id = slug(project);
        if (!id) throw new UserError(`"${project}" is not a usable project name.`);
        // Saved only after the folder exists: a failed setup must not leave a registered project behind.
        p = { id, aliases: id === project.toLowerCase() ? [] : [project], machine: m.id, shared: [], ...(repo && { repo }) };
      }
      const setup = await ensureProjectDir(m, p, create);
      // Only folders made here are trusted automatically; an existing folder keeps Claude Code's own prompt.
      const trustWarning = setup ? await trustFolder(m, projectDir(m, p)) : undefined;
      if (isNew) p = saveProject(ctx.cfg, p);
      const sname = name ? `cc-${slug(name)}` : freeName(ctx, live, p.id);
      if (!tmux.SESSION_RE.test(sname)) throw new UserError(`"${name}" is not a usable session name.`);
      if (live.includes(sname)) throw new UserError(`${sname} already exists on ${m.id}.`);
      const dir = projectDir(m, p);
      // Spec §5: refresh context.md and the CLAUDE.md import first. A brain problem must not block the session.
      let warning: string | undefined;
      await injectContext(ctx, m, p.id).catch((e) => { warning = `Shared context not updated: ${(e as Error).message}`; });
      // --remote-control takes an optional name, so always pass one or the prompt would be eaten as the name.
      // Our own session id makes the transcript findable: ~/.claude/projects/*/<id>.jsonl.
      const claudeId = randomUUID();
      // The project name (cc- dropped) labels it in the Claude app and in /resume.
      const label = q(sname.slice(3));
      const cmd = `${m.claude_cmd} --name ${label}${rc ? ` --remote-control ${label}` : ''} --session-id ${claudeId}${prompt ? ` ${q(prompt)}` : ''}`;
      const started = Date.now();
      await tmux.newSession(m, sname, dir, cmd);
      ctx.db.upsertSession({ name: sname, machine: m.id, project: p.id, status: prompt ? 'working' : 'waiting_input', remote_control: rc ? 1 : 0 });
      ctx.db.setTranscript(sname, claudeId, null);
      const base = `${setup ? `${setup}${trustWarning ? ` ${trustWarning}` : ' Trusted it in Claude Code.'} ` : ''}Started ${p.id} on ${m.id} as ${sname}${rc ? '; it shows in the Claude app' : ''}.${warning ? ` ${warning}` : ''}`;
      const turn = prompt ? await sendAndWait(ctx, { ...ctx.db.session(sname)!, m }, wait, started) : null;
      return turn ? { ...turn, summary: `${base} ${turn.summary}`, session: sname } : { summary: base, session: sname };
    });

  tool(server, ctx, 'session_keep', 'Mark a session keep=true so the idle cleanup never stops it (or keep=false to allow it again). Idle sessions are otherwise stopped after a while to free memory; session_send wakes them again with their conversation intact.',
    { session: z.string(), keep: z.boolean().default(true) },
    async ({ session, keep }) => {
      const s = findAny(ctx, session);
      ctx.db.setKeep(s.name, keep);
      return { summary: keep ? `${s.project} (${s.name}) will be kept running.` : `${s.project} (${s.name}) may be stopped when idle.` };
    });

  tool(server, ctx, 'session_read', 'Read a session. reply (default): its latest reply text, the tools it used and files it changed, from Claude Code\'s transcript. summary: a short status from the terminal. tail: the cleaned terminal text.',
    {
      session: z.string(),
      mode: z.enum(['reply', 'summary', 'tail']).default('reply'),
      lines: z.number().int().min(1).max(500).default(60),
    },
    async ({ session, mode, lines }) => {
      const s = resolve(ctx, session);
      if (mode === 'reply') return report(ctx, s.name, s.m, ctx.db.session(s.name)!.status !== 'working');
      const raw = await tmux.capture(s.m, s.name, Math.max(lines, 200));
      if (mode === 'tail') return { summary: `Last ${lines} lines of ${s.name}.`, text: tail(raw, lines) };
      const sum = summarize(raw);
      const parts = [
        sum.waiting_for && `Waiting: ${sum.waiting_for}`,
        sum.last_action && `Last action: ${sum.last_action}`,
        sum.last_error && `Last error: ${sum.last_error}`,
        `${sum.changed_files_count} files changed`,
      ].filter(Boolean);
      return { summary: `${s.project} on ${s.machine}: ${parts.join('. ')}.`, status: s.status, ...sum };
    });

  tool(server, ctx, 'session_send', 'Send a message to a session (typed, then Enter) and, by default, block until its reply and return the reply text (wait=0 to return at once). An idle or waiting session just takes the message; a stopped session is woken first by resuming its Claude Code conversation. For longer jobs, follow with session_wait or events_wait.',
    { session: z.string(), message: z.string().min(1), wait: WAIT(90) },
    async ({ session, message, wait }) => {
      const row = findAny(ctx, session);
      const woke = row.status === 'stopped' ? await wake(ctx, row) : '';
      const s = resolve(ctx, row.name);
      if (s.status === 'waiting_approval') {
        throw new UserError(`${s.project} is waiting for approval; answer it with session_approve first, or the message would land in the prompt.`);
      }
      const sent = Date.now();
      await tmux.sendText(s.m, s.name, message);
      ctx.db.setStatus(s.name, 'working');
      const turn = await sendAndWait(ctx, s, wait, sent);
      return turn ? { ...turn, summary: `${woke}${turn.summary}` } : { summary: `${woke}Sent to ${s.project}.` };
    });

  tool(server, ctx, 'session_wait', 'Wait for a working session to finish its turn (or ask for something), then return its reply.',
    { session: z.string(), seconds: WAIT(60) },
    async ({ session, seconds }) => {
      const s = resolve(ctx, session);
      const done = s.status !== 'working' || await waitTurn(ctx, s.name, s.m, s.status_since, seconds);
      return report(ctx, s.name, s.m, done);
    });

  tool(server, ctx, 'session_approve', 'Answer a pending permission prompt: yes, always (don\'t ask again), or no.',
    { session: z.string(), choice: z.enum(['yes', 'no', 'always']), wait: WAIT(30) },
    async ({ session, choice, wait }) => {
      const s = resolve(ctx, session);
      const pane = await tmux.capture(s.m, s.name, 30);
      if (s.status !== 'waiting_approval' && detectStatus(pane) !== 'waiting_approval') {
        throw new UserError(`${s.project} is not waiting for approval; it is ${SPOKEN[s.status]}.`);
      }
      // Read the menu on screen; if none is visible, fall back to the tool-permission layout.
      const keys = menuKeys(pane, choice) ?? [{ yes: '1', always: '2', no: 'Escape' }[choice]];
      const sent = Date.now();
      await tmux.sendKeys(s.m, s.name, ...keys);
      ctx.db.setStatus(s.name, choice === 'no' ? 'waiting_input' : 'working');
      const turn = choice === 'no' ? null : await sendAndWait(ctx, s, wait, sent);
      return turn ? { ...turn, summary: `Answered ${choice}. ${turn.summary}` } : { summary: `Answered ${choice} for ${s.project}.` };
    });

  tool(server, ctx, 'session_interrupt', 'Press Esc in a session: stops the current work, keeps the session open.',
    { session: z.string() },
    async ({ session }) => {
      const s = resolve(ctx, session);
      await tmux.sendKeys(s.m, s.name, 'Escape');
      ctx.db.setStatus(s.name, 'waiting_input');
      return { summary: `Interrupted ${s.project}.` };
    });

  tool(server, ctx, 'session_stop', 'Stop a session. graceful sends /exit; kill closes the tmux session and needs confirm=true.',
    { session: z.string(), mode: z.enum(['graceful', 'kill']).default('graceful'), confirm: z.boolean().optional() },
    async ({ session, mode, confirm }) => {
      const s = resolve(ctx, session);
      if (mode === 'kill' && confirm !== true) throw new UserError(`Killing ${s.name} needs confirm=true. Ask the user first.`);
      await stopSession(ctx, s, s.m, mode);
      return { summary: `${mode === 'kill' ? 'Killed' : 'Stopped'} ${s.project} on ${s.machine}.` };
    });

  tool(server, ctx, 'session_delete', 'Delete a session for cleanup: stop it if running, then remove it from the orchestrator. delete_transcript also deletes its Claude Code conversation history (cannot be undone). all_stopped clears every stopped session record. Needs confirm=true.',
    {
      session: z.string().optional().describe('Session name, or a project with exactly one session'),
      all_stopped: z.boolean().optional().describe('Delete every stopped session record instead of one session'),
      delete_transcript: z.boolean().default(false),
      confirm: z.boolean().optional(),
    },
    async ({ session, all_stopped, delete_transcript, confirm }) => {
      if (!session === !all_stopped) throw new UserError('Give either a session or all_stopped=true.');
      const rows = all_stopped
        ? ctx.db.sessions().filter((r) => r.status === 'stopped')
        : [findAny(ctx, session!)];
      if (!rows.length) return { summary: 'No stopped sessions to delete.' };
      if (confirm !== true) {
        throw new UserError(`Deleting ${rows.length === 1 ? rows[0].name : `${rows.length} sessions`}${delete_transcript ? ' and their conversation history' : ''} needs confirm=true. Ask the user first.`);
      }
      let killed = 0, transcripts = 0;
      for (const r of rows) {
        const m = ctx.cfg.machines.find((x) => x.id === r.machine);
        if (m) {
          const live = await tmux.capture(m, r.name, 1).then(() => true, () => false);
          if (live) {
            await writeLog(ctx, r, m);
            ctx.db.setStatus(r.name, 'stopped'); // so the SessionEnd hook does not log twice
            await tmux.kill(m, r.name);
            killed++;
          }
          if (delete_transcript && await deleteTranscript(m, r.transcript, r.claude_id).catch(() => false)) transcripts++;
        }
        ctx.db.deleteSession(r.name);
      }
      const what = rows.length === 1 ? rows[0].name : `${rows.length} sessions`;
      return {
        summary: `Deleted ${what}.${killed ? ` Stopped ${killed} running.` : ''}${delete_transcript ? ` Removed ${transcripts} transcript${transcripts === 1 ? '' : 's'}.` : ''}`,
        deleted: rows.map((r) => r.name),
      };
    });

  tool(server, ctx, 'project_sessions', 'Every session a project has had (running and ended), newest first, with machine, start time and Claude Code session id. Ended sessions\' notes are in the brain at projects/<project>/log.md and reach new sessions through their context.',
    { project: z.string() },
    async ({ project }) => {
      const p = findProject(ctx.cfg, project);
      await refresh(ctx).catch(() => {});
      const rows = ctx.db.projectSessions(p.id);
      const running = rows.filter((r) => r.status !== 'stopped').length;
      return {
        summary: rows.length ? `${p.id} has had ${rows.length} session${rows.length === 1 ? '' : 's'}, ${running} running. Latest: ${rows[0].name} on ${rows[0].machine}, ${SPOKEN[rows[0].status]}.` : `${p.id} has no sessions yet.`,
        sessions: rows.map((r) => ({
          name: r.name, machine: r.machine, status: r.status, claude_session_id: r.claude_id,
          started: r.created && new Date(r.created).toISOString(), last_message: r.last_message,
        })),
      };
    });

  tool(server, ctx, 'overview', 'One-call status of every project: one line per session plus what is waiting on the user, and every configured project with its machine and number of running sessions. Use for "how are my projects doing?".', {},
    async () => {
      const ss = await refresh(ctx);
      const waiting = ss.filter((s) => s.status === 'waiting_approval' || s.status === 'waiting_input');
      const counts = Object.entries(Object.groupBy(ss, (s) => s.status)).map(([k, v]) => `${v!.length} ${SPOKEN[k as Status]}`);
      const running = (id: string) => ss.filter((s) => s.project === id && s.status !== 'stopped').length;
      return {
        summary: `${ctx.cfg.projects.length} projects configured. ` + (ss.length ? `${ss.length} sessions: ${counts.join(', ')}.` : 'No sessions running.'),
        lines: ss.map(line),
        pending: waiting.map((s) => ({ session: s.name, project: s.project, status: s.status, since: ago(s.status_since), message: s.last_message })),
        projects: ctx.cfg.projects.map((p) => ({ id: p.id, aliases: p.aliases, machine: p.machine, running_sessions: running(p.id) })),
      };
    });
}
