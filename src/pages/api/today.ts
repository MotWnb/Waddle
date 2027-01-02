import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import * as db from '../../lib/db';
import { getUserByEmail } from '../../lib/users';
import { todayISO, splitOverdueAndToday, DEFAULT_TIMEZONE } from '../../lib/dates';
import { authorizeDashRequest } from '../../utils/dash-auth';

// Feed of one user's overdue + due-today tasks for an external dashboard (GET),
// plus completing/reopening one of them (POST).
// Server-to-server: the caller holds DASH_TOKEN as a Bearer token plus
// X-Dash-User-Token: <email>:<userToken>, binding the request to one
// allowlisted user. DASH_USER_TOKEN maps each email to its token as
// "<email>:<userToken>,<email2>:<userToken2>". Leave either unset to disable.
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

export const GET: APIRoute = async ({ request }) => {
  if (!env.DASH_TOKEN || !env.DASH_USER_TOKEN) return new Response('Not found', { status: 404 });
  const identity = authorizeDashRequest(request, env);
  if (!identity) return json({ error: 'unauthorized' }, 401);
  const email = identity.email;

  const today = todayISO(undefined, env.TIMEZONE ?? DEFAULT_TIMEZONE);
  const user = await getUserByEmail(env.DB, email);
  // Never signed in to Waddle: not an error, just nothing to show.
  if (!user) return json({ today, overdue: [], dueToday: [] });

  const { overdue, today: dueToday } = splitOverdueAndToday(await db.listOpenDatedTasks(env.DB, user.id), today);
  const view = (t: db.Task) => ({ id: t.id, title: t.title, dueDate: t.due_date, dueTime: t.due_time, priority: t.priority });
  return json({ today, overdue: overdue.map(view), dueToday: dueToday.map(view) });
};

// Complete (done: true) or reopen (done: false) one of the user's tasks from
// the dash. Idempotent: setting the state it already has is a no-op, so a
// double click can't flip it back. Body: { taskId, done }.
export const POST: APIRoute = async ({ request }) => {
  if (!env.DASH_TOKEN || !env.DASH_USER_TOKEN) return new Response('Not found', { status: 404 });
  const identity = authorizeDashRequest(request, env);
  if (!identity) return json({ error: 'unauthorized' }, 401);
  const body = await request.json().catch(() => null) as { taskId?: unknown; done?: unknown } | null;
  const taskId = Number(body?.taskId);
  if (!Number.isInteger(taskId) || taskId <= 0 || typeof body?.done !== 'boolean') return json({ error: 'bad request' }, 400);
  const email = identity.email;

  const user = await getUserByEmail(env.DB, email);
  if (!user) return json({ error: 'not found' }, 404);
  try {
    return json({ ok: true, ...await db.setTaskDone(env.DB, user.id, taskId, body.done) });
  } catch (e) {
    if (e instanceof db.NotFoundError) return json({ error: 'not found' }, 404);
    throw e;
  }
};
