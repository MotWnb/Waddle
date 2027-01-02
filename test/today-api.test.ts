import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import * as db from '../src/lib/db';
import { todayISO } from '../src/lib/dates';
import { GET, POST } from '../src/pages/api/today';
import { authorizeDashRequest } from '../src/utils/dash-auth';

const dashToken = env.DASH_TOKEN as string;
const dashUserTokens = env.DASH_USER_TOKEN as string;

function userTokenFor(email: string): string {
  const prefix = `${email.trim().toLowerCase()}:`;
  return dashUserTokens.split(',')
    .map((entry) => entry.trim())
    .find((entry) => entry.toLowerCase().startsWith(prefix)) ?? '';
}

function call(email: string, token = dashToken, userToken?: string) {
  const url = new URL(`https://todo.test/api/today?email=${encodeURIComponent(email)}`);
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  const boundToken = userToken !== undefined ? userToken : (email ? userTokenFor(email) : '');
  if (boundToken) headers['x-dash-user-token'] = boundToken;
  const request = new Request(url, { headers });
  return (GET as any)({ request, url }) as Promise<Response>;
}

const allowedEmails = env.ALLOWED_EMAILS.split(',').map((entry) => entry.trim().toLowerCase());
let nextUser = 0;

async function newUser() {
  const email = allowedEmails[4 + (nextUser++ % (allowedEmails.length - 4))];
  await env.DB.prepare('INSERT INTO users (email) VALUES (?) ON CONFLICT(email) DO NOTHING').bind(email).run();
  const user = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first<{ id: number }>();
  const project = await db.createProject(env.DB, user!.id, 'P');
  return { email, id: user!.id, projectId: project.id };
}

describe('GET /api/today (dash feed)', () => {
  it('rejects a wrong token', async () => {
    expect((await call('sam@example.com', 'nope')).status).toBe(401);
  });

  it('rejects a non-allowlisted email binding or missing user token', async () => {
    expect((await call('a@example.com', dashToken, 'a@example.com:a-dash-token')).status).toBe(401);
    expect((await call('sam@example.com', dashToken, '')).status).toBe(401);
    expect((await call('sam@example.com', dashToken, 'sam@example.com:wrong-token')).status).toBe(401);
    expect((await call('sam@example.com', dashToken, 'sam@example.com:owner-dash-token')).status).toBe(401);
  });

  it('returns empty lists for an unknown user', async () => {
    const body = await (await call('sam@example.com')).json() as any;
    expect(body.overdue).toEqual([]);
    expect(body.dueToday).toEqual([]);
  });

  it('route fails closed when DASH_TOKEN, DASH_USER_TOKEN or ALLOWED_EMAILS is missing', async () => {
    const originalToken = env.DASH_TOKEN;
    const originalUserTokens = env.DASH_USER_TOKEN;
    const originalAllowed = env.ALLOWED_EMAILS;
    const mutableEnv = env as Record<string, unknown>;
    try {
      mutableEnv.DASH_TOKEN = '';
      expect((await call('sam@example.com')).status).toBe(404);
      mutableEnv.DASH_TOKEN = originalToken;
      mutableEnv.DASH_USER_TOKEN = '';
      expect((await call('sam@example.com')).status).toBe(404);
      mutableEnv.DASH_USER_TOKEN = originalUserTokens;
      mutableEnv.ALLOWED_EMAILS = '';
      expect((await call('sam@example.com')).status).toBe(401);
      mutableEnv.ALLOWED_EMAILS = '  ';
      expect((await call('sam@example.com')).status).toBe(401);
    } finally {
      mutableEnv.DASH_TOKEN = originalToken;
      mutableEnv.DASH_USER_TOKEN = originalUserTokens;
      mutableEnv.ALLOWED_EMAILS = originalAllowed;
    }
  });

  it('fails closed when DASH_TOKEN, DASH_USER_TOKEN or ALLOWED_EMAILS is missing', () => {
    const config = { DASH_TOKEN: dashToken, DASH_USER_TOKEN: dashUserTokens, ALLOWED_EMAILS: 'sam@example.com' };
    const request = new Request('https://todo.test/api/today', {
      headers: { authorization: `Bearer ${dashToken}`, 'x-dash-user-token': userTokenFor('sam@example.com') },
    });
    expect(authorizeDashRequest(request, config)).toEqual({ email: 'sam@example.com' });
    expect(authorizeDashRequest(request, { ...config, DASH_TOKEN: '' })).toBeNull();
    expect(authorizeDashRequest(request, { ...config, DASH_USER_TOKEN: '' })).toBeNull();
    expect(authorizeDashRequest(request, { ...config, ALLOWED_EMAILS: '' })).toBeNull();
    expect(authorizeDashRequest(request, { ...config, ALLOWED_EMAILS: 'owner@example.com' })).toBeNull();
    expect(authorizeDashRequest(request, { ...config, ALLOWED_EMAILS: '  ' })).toBeNull();
  });

  it("returns only that user's overdue and due-today tasks", async () => {
    const me = await newUser();
    const other = await newUser();
    const today = todayISO();
    await db.createTask(env.DB, me.id, { projectId: me.projectId, title: 'Mine today', dueDate: today } as any);
    await db.createTask(env.DB, me.id, { projectId: me.projectId, title: 'Mine overdue', dueDate: '2000-01-01' } as any);
    await db.createTask(env.DB, other.id, { projectId: other.projectId, title: 'Not mine', dueDate: today } as any);

    const body = await (await call('', dashToken, `${me.email.toUpperCase()}:${userTokenFor(me.email).split(':').slice(1).join(':')}`)).json() as any;
    expect(body.dueToday.map((t: any) => t.title)).toEqual(['Mine today']);
    expect(body.overdue.map((t: any) => t.title)).toEqual(['Mine overdue']);
  });

  it('ignores an email query parameter that disagrees with the bound token', async () => {
    const me = await newUser();
    const other = await newUser();
    const today = todayISO();
    await db.createTask(env.DB, me.id, { projectId: me.projectId, title: 'Mine today', dueDate: today } as any);
    await db.createTask(env.DB, other.id, { projectId: other.projectId, title: 'Their today', dueDate: today } as any);

    const body = await (await call(other.email, dashToken, userTokenFor(me.email))).json() as any;
    expect(body.dueToday.map((t: any) => t.title)).toEqual(['Mine today']);
  });
});

function post(body: unknown, token = dashToken, userToken?: string) {
  const email = typeof (body as any)?.email === 'string' ? (body as any).email : '';
  const request = new Request('https://todo.test/api/today', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'x-dash-user-token': userToken ?? (email ? userTokenFor(email) : ''),
    },
    body: JSON.stringify(body),
  });
  return (POST as any)({ request }) as Promise<Response>;
}
const doneAt = (id: number) => env.DB.prepare('SELECT done_at FROM tasks WHERE id = ?').bind(id).first<{ done_at: string | null }>();

describe('POST /api/today (complete from the dash)', () => {
  it('rejects a wrong token and a bad body', async () => {
    expect((await post({ email: 'sam@example.com', taskId: 1, done: true }, 'nope')).status).toBe(401);
    expect((await post({ email: 'sam@example.com', taskId: 'x', done: true })).status).toBe(400);
    expect((await post({ email: 'sam@example.com', taskId: 1 })).status).toBe(400);
    expect((await post({ email: 'not-allowed@example.com', taskId: 1, done: true }, dashToken, 'not-allowed@example.com:not-allowed-dash-token')).status).toBe(401);
  });

  it('fails closed when the bound email is removed from ALLOWED_EMAILS', async () => {
    const me = await newUser();
    const t = await db.createTask(env.DB, me.id, { projectId: me.projectId, title: 'Do it', dueDate: todayISO() } as any);
    const originalAllowed = env.ALLOWED_EMAILS;
    (env as Record<string, unknown>).ALLOWED_EMAILS = 'owner@example.com';
    try {
      expect((await call(me.email, dashToken, userTokenFor(me.email))).status).toBe(401);
      expect((await post({ taskId: t.id, done: true }, dashToken, userTokenFor(me.email))).status).toBe(401);
    } finally {
      (env as Record<string, unknown>).ALLOWED_EMAILS = originalAllowed;
    }
    const removedRequest = new Request('https://todo.test/api/today', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${dashToken}`,
        'content-type': 'application/json',
        'x-dash-user-token': userTokenFor(me.email),
      },
      body: JSON.stringify({ taskId: t.id, done: true }),
    });
    expect(authorizeDashRequest(removedRequest, {
      DASH_TOKEN: dashToken,
      DASH_USER_TOKEN: dashUserTokens,
      ALLOWED_EMAILS: 'owner@example.com',
    })).toBeNull();
    expect((await doneAt(t.id))!.done_at).toBeNull();
  });

  it("completes and reopens the user's own task, idempotently", async () => {
    const me = await newUser();
    const t = await db.createTask(env.DB, me.id, { projectId: me.projectId, title: 'Do it', dueDate: todayISO() } as any);

    expect(await (await post({ email: me.email, taskId: t.id, done: true })).json()).toMatchObject({ changed: true });
    expect((await doneAt(t.id))!.done_at).not.toBeNull();
    expect(await (await post({ email: me.email, taskId: t.id, done: true })).json()).toMatchObject({ changed: false });
    expect((await doneAt(t.id))!.done_at).not.toBeNull();

    await post({ email: me.email, taskId: t.id, done: false });
    expect((await doneAt(t.id))!.done_at).toBeNull();
  });

  it('two simultaneous completes spawn one repeat and leave it done', async () => {
    const me = await newUser();
    const t = await db.createTask(env.DB, me.id, { projectId: me.projectId, title: 'Daily', dueDate: todayISO(), repeatRule: 'daily' } as any);

    await Promise.all([1, 2].map(() => post({ email: me.email, taskId: t.id, done: true })));
    expect((await doneAt(t.id))!.done_at).not.toBeNull();
    const { n } = (await env.DB.prepare('SELECT COUNT(*) AS n FROM tasks WHERE user_id = ?').bind(me.id).first<{ n: number }>())!;
    expect(n).toBe(2);
  });

  it("can't touch another user's task", async () => {
    const me = await newUser();
    const other = await newUser();
    const t = await db.createTask(env.DB, other.id, { projectId: other.projectId, title: 'Theirs', dueDate: todayISO() } as any);
    expect((await post({ email: other.email, taskId: t.id, done: true }, dashToken, userTokenFor(me.email))).status).toBe(404);
    expect((await doneAt(t.id))!.done_at).toBeNull();
  });

  it('rejects a mismatched email field and a cross-user token', async () => {
    const me = await newUser();
    const other = await newUser();
    const mine = await db.createTask(env.DB, me.id, { projectId: me.projectId, title: 'Mine', dueDate: todayISO() } as any);
    const theirs = await db.createTask(env.DB, other.id, { projectId: other.projectId, title: 'Theirs', dueDate: todayISO() } as any);

    expect((await post({ email: me.email, taskId: mine.id, done: true }, dashToken, userTokenFor(other.email))).status).toBe(404);
    expect((await post({ email: other.email, taskId: theirs.id, done: true }, dashToken, userTokenFor(me.email))).status).toBe(404);
    expect((await doneAt(mine.id))!.done_at).toBeNull();
    expect((await doneAt(theirs.id))!.done_at).toBeNull();
  });
});
