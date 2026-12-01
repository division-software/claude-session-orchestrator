import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Status } from '../summarize.ts';
import { SESSION_RE } from '../tmux.ts';
import { ago, tool, type Ctx } from './common.ts';
import { z } from 'zod';
import { findMachine } from '../config.ts';
import { projectOf, refresh, report, writeLog } from './sessions.ts';
import { isSessionId, isTranscriptPath } from '../transcript.ts';

/** Hook payload (Claude Code hook stdin JSON) → session status. Spec §13. */
export function statusFor(hook: { hook_event_name?: string; message?: string }): Status | undefined {
  if (hook.hook_event_name === 'Stop') return 'idle';
  if (hook.hook_event_name === 'SessionEnd') return 'stopped';
  if (hook.hook_event_name === 'Notification') {
    return /permission|approv|allow/i.test(hook.message ?? '') ? 'waiting_approval' : 'waiting_input';
  }
  return undefined;
}

/**
 * POST /events?session=cc-x&machine=gpu with the hook JSON as body. Returns an HTTP status code.
 * `machine` has already been authenticated by its per-machine token.
 */
export function ingest(ctx: Ctx, session: string, machine: string, body: unknown): number {
  if (!SESSION_RE.test(session)) return 400;
  const hook = (body ?? {}) as { hook_event_name?: string; message?: string; reason?: string; session_id?: unknown; transcript_path?: unknown };
  const status = statusFor(hook);
  if (!status) return 400;
  const existing = ctx.db.session(session);
  if (existing && existing.machine !== machine) return 403; // a machine may only report its own sessions
  if (!existing) {
    if (!ctx.cfg.machines.some((m) => m.id === machine)) return 404;
    // Not started by us; waking it later follows the machine's Remote Control setting.
    const rc = ctx.cfg.machines.find((m) => m.id === machine)!.remote_control;
    ctx.db.upsertSession({ name: session, machine, project: projectOf(ctx, session), status: 'idle', remote_control: rc ? 1 : 0 });
  }
  const before = ctx.db.session(session)!;
  const msg = (hook.message ?? hook.reason)?.slice(0, 500) ?? null;
  ctx.db.setStatus(session, status, msg);
  ctx.db.setTranscript(session, isSessionId(hook.session_id) ? hook.session_id : null, isTranscriptPath(hook.transcript_path) ? hook.transcript_path : null);
  ctx.db.addEvent(session, hook.hook_event_name!, status, msg);
  // Ended outside session_stop (e.g. /exit typed in the Claude app): log it in the background.
  if (status === 'stopped' && before.status !== 'stopped') {
    const m = ctx.cfg.machines.find((x) => x.id === before.machine);
    if (m) void writeLog(ctx, before, m, hook.reason && `Ended: ${hook.reason}`);
  }
  return 204;
}

export function register(server: McpServer, ctx: Ctx) {
  tool(server, ctx, 'events_pending', 'Sessions waiting for the user\'s answer or approval, oldest first. Call this first in voice mode.', {},
    async () => {
      await refresh(ctx); // some prompts (e.g. the startup import dialog) fire no hook; only the pane shows them
      const p = ctx.db.pending();
      return {
        summary: p.length
          ? `${p.length} waiting. ` + p.map((s) => `${s.project} on ${s.machine} needs ${s.status === 'waiting_approval' ? 'approval' : 'input'}, ${ago(s.status_since)}${s.last_message ? `: ${s.last_message}` : ''}.`).join(' ')
          : 'Nothing is waiting for you.',
        pending: p.map((s) => ({ session: s.name, project: s.project, machine: s.machine, status: s.status, since: new Date(s.status_since).toISOString(), message: s.last_message })),
      };
    });

  tool(server, ctx, 'events_wait', 'Block until any session finishes a turn, needs input or approval, or ends, then return what happened, with the reply text of finished sessions. Pass the returned cursor back on the next call so nothing is missed or repeated; without a cursor it waits for events from now on. Use this to hear back from sessions without the user asking.',
    {
      cursor: z.number().int().min(0).optional().describe('cursor from the previous events_wait call'),
      session: z.string().optional().describe('Only events of this session (full name, e.g. cc-demo)'),
      seconds: z.number().int().min(0).max(100).default(90).describe('How long to wait for an event (max 100)'),
    },
    async ({ cursor, session, seconds }) => {
      let after = cursor ?? ctx.db.lastEventId();
      const end = Date.now() + seconds * 1000;
      for (;;) {
        const all = ctx.db.eventsAfter(after);
        if (all.length) after = all.at(-1)!.id;
        const evs = all.filter((e) => !session || e.session === session);
        if (evs.length || Date.now() >= end) {
          // One reply per session: its latest turn. Rows may be gone if the session was deleted meanwhile.
          const out = await Promise.all(evs.map(async (e, i) => {
            const row = ctx.db.session(e.session);
            const latest = evs.findLastIndex((x) => x.session === e.session) === i;
            const turn = latest && row && e.status !== 'stopped'
              ? await report(ctx, e.session, findMachine(ctx.cfg, row.machine)).catch(() => null) : null;
            return { session: e.session, project: row?.project, event: e.hook, status: e.status, at: new Date(e.ts).toISOString(), message: e.message, ...(turn && { summary: turn.summary, reply: 'reply' in turn ? turn.reply : null }) };
          }));
          const said = out.filter((e) => e.summary).map((e) => e.summary);
          return {
            summary: out.length ? `${out.length} event${out.length === 1 ? '' : 's'}. ${said.join(' ') || out.map((e) => `${e.project ?? e.session} is ${e.status}.`).join(' ')}` : `No session events in ${seconds} seconds. Call events_wait again with the cursor to keep listening.`,
            cursor: after, events: out,
          };
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
    });
}
