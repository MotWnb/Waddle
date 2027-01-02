import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import * as db from '../src/lib/db';
import { runNotificationSweep, type SweepOptions } from '../src/lib/notify-sweep';
import type { SendPushResult } from '../src/lib/push';

const ENDPOINT = 'https://push.example/device';
const BASE_ENV = {
  DB: env.DB,
  NOTIFICATION_STATE: env.NOTIFICATION_STATE,
  VAPID_PUBLIC_KEY: 'test-public-key',
  VAPID_PRIVATE_KEY: 'test-private-key',
  VAPID_SUBJECT: 'mailto:test@example.com',
  TIMEZONE: 'UTC',
};
const NOW = new Date('2026-03-10T09:05:00Z');
const INFO_LOGS: string[] = [];
const logger = { info: (line: string) => { INFO_LOGS.push(line); } };

let userId: number;
let projectId: number;

function ok(): SendPushResult {
  return { ok: true, expired: false, status: 201, retryable: false };
}

function transient(status = 503): SendPushResult {
  return { ok: false, expired: false, status, retryable: true, error: `push service returned ${status}` };
}

function expired(): SendPushResult {
  return { ok: false, expired: true, status: 410, retryable: false };
}

async function makeSubscriptionKeys(): Promise<{ p256dh: string; auth: string }> {
  const keyPair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'],
  ) as CryptoKeyPair;
  const toBase64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const p256dh = toBase64url(new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey)));
  const auth = toBase64url(crypto.getRandomValues(new Uint8Array(16)));
  return { p256dh, auth };
}

async function createDueTask(title: string, dueDate = '2026-03-10', dueTime = '09:00') {
  return db.createTask(env.DB, userId, { projectId, title, dueDate, dueTime });
}

async function run(options: SweepOptions = {}) {
  return runNotificationSweep(BASE_ENV, { now: NOW, logger, ...options });
}

async function notifiedAt(taskId: number): Promise<string | null> {
  const row = await env.DB.prepare('SELECT notified_at FROM tasks WHERE id = ?').bind(taskId)
    .first<{ notified_at: string | null }>();
  return row?.notified_at ?? null;
}

beforeEach(async () => {
  vi.restoreAllMocks();
  INFO_LOGS.length = 0;
  const keys = await env.NOTIFICATION_STATE.list({ prefix: 'delivery:' });
  await Promise.all(keys.keys.map((key) => env.NOTIFICATION_STATE.delete(key.name)));
  await env.DB.prepare('DELETE FROM push_subscriptions').run();
  await env.DB.prepare('DELETE FROM tasks').run();
  await env.DB.prepare('DELETE FROM projects').run();
  await env.DB.prepare('DELETE FROM users').run();
  const user = await env.DB.prepare('INSERT INTO users (email) VALUES (?) RETURNING *')
    .bind(`sweep-${crypto.randomUUID()}@example.com`).first<{ id: number }>();
  userId = user!.id;
  projectId = (await db.createProject(env.DB, userId, 'Project')).id;
  const subscriptionKeys = await makeSubscriptionKeys();
  await db.savePushSubscription(env.DB, userId, ENDPOINT, subscriptionKeys.p256dh, subscriptionKeys.auth);
});

describe('notification delivery state machine', () => {
  it('delivers a due task, marks it notified, and logs metrics', async () => {
    const task = await createDueTask('Standup');
    const sendPushFn = vi.fn().mockResolvedValue(ok());

    const metrics = await run({ sendPushFn });

    expect(sendPushFn).toHaveBeenCalledTimes(1);
    expect(metrics.sent).toBe(1);
    expect(metrics.scanned).toBe(1);
    expect(await notifiedAt(task.id)).not.toBeNull();
    expect(INFO_LOGS.some((line) => line.includes('"event":"delivered"'))).toBe(true);
    expect(INFO_LOGS.some((line) => line.includes('"event":"completed"'))).toBe(true);
  });

  it('does not mark a task notified on transient failure and retries with backoff', async () => {
    const task = await createDueTask('Retry me');
    const sendPushFn = vi.fn().mockResolvedValue(transient(503));

    const first = await run({ sendPushFn, minRetryIntervalMs: 15 * 60 * 1000 });
    expect(first.sent).toBe(0);
    expect(first.retryScheduled).toBe(1);
    expect(await notifiedAt(task.id)).toBeNull();
    expect(INFO_LOGS.some((line) => line.includes('"event":"retry_scheduled"'))).toBe(true);

    const immediate = await run({ sendPushFn, now: new Date(NOW.getTime() + 60 * 1000) });
    expect(immediate.retryScheduled).toBe(1);
    expect(sendPushFn).toHaveBeenCalledTimes(1);

    const later = await run({ sendPushFn, now: new Date(NOW.getTime() + 16 * 60 * 1000) });
    expect(later.retryScheduled).toBe(1);
    expect(sendPushFn).toHaveBeenCalledTimes(2);
    expect(await notifiedAt(task.id)).toBeNull();
    expect((await env.NOTIFICATION_STATE.getWithMetadata(`delivery:${task.id}:${ENDPOINT}`)).value)
      .toContain('"attempts":2');
  });

  it('stops retrying after max attempts and records a terminal failure', async () => {
    const task = await createDueTask('Give up');
    const sendPushFn = vi.fn().mockResolvedValue(transient(429));
    const options = { maxAttempts: 2, minRetryIntervalMs: 1000 };

    await run({ ...options, sendPushFn, now: new Date(NOW.getTime() + 1000) });
    const second = await run({ ...options, sendPushFn, now: new Date(NOW.getTime() + 2000) });

    expect(second.failed).toBe(1);
    expect(sendPushFn).toHaveBeenCalledTimes(2);
    expect(await notifiedAt(task.id)).not.toBeNull();
    expect((await env.NOTIFICATION_STATE.getWithMetadata(`delivery:${task.id}:${ENDPOINT}`)).value)
      .toContain(`"failedAt":${NOW.getTime() + 2000}`);
    expect(INFO_LOGS.some((line) => line.includes('"event":"delivery_failed"'))).toBe(true);
  });

  it('keeps sendPush exceptions from aborting the sweep and retries that row', async () => {
    const firstTask = await createDueTask('Throws');
    const secondTask = await createDueTask('After throw', '2026-03-10', '09:01');
    const sendPushFn = vi.fn()
      .mockRejectedValueOnce(new Error('bad VAPID key'))
      .mockResolvedValue(ok());

    const first = await run({ sendPushFn });
    expect(sendPushFn).toHaveBeenCalledTimes(2);
    expect(first.sent).toBe(1);
    expect(first.retryScheduled).toBe(1);
    expect(await notifiedAt(firstTask.id)).toBeNull();
    expect(await notifiedAt(secondTask.id)).not.toBeNull();
    expect(INFO_LOGS.some((line) => line.includes('bad VAPID key'))).toBe(true);

    await run({ sendPushFn, now: new Date(NOW.getTime() + 16 * 60 * 1000) });
    expect(await notifiedAt(firstTask.id)).not.toBeNull();
  });

  it('prevents duplicate delivery across concurrent sweeps', async () => {
    await createDueTask('Once only');
    let releaseFirst!: () => void;
    const firstDelivery = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const sendPushFn = vi.fn(async () => {
      await firstDelivery;
      return ok();
    });

    const firstPromise = run({ sendPushFn, claimTtlMs: 120_000 });
    const secondPromise = run({ sendPushFn, now: new Date(NOW.getTime() + 1000), claimTtlMs: 120_000 });
    await vi.waitFor(() => expect(sendPushFn).toHaveBeenCalledTimes(1));
    releaseFirst();
    const [first, second] = await Promise.all([firstPromise, secondPromise]);

    expect(first.sent + second.sent).toBe(1);
    expect(first.skippedDuplicate + second.skippedDuplicate).toBe(1);
    expect(sendPushFn).toHaveBeenCalledTimes(1);
  });

  it('deletes expired subscriptions without marking the task notified', async () => {
    const task = await createDueTask('Expired sub');
    const sendPushFn = vi.fn().mockResolvedValue(expired());

    const metrics = await run({ sendPushFn });

    expect(metrics.expiredSubscriptions).toBe(1);
    expect(metrics.sent).toBe(0);
    expect(await notifiedAt(task.id)).toBeNull();
    expect(await db.listTasksDueForNotification(env.DB, '2026-03-10', '09:05')).toHaveLength(0);
    expect(INFO_LOGS.some((line) => line.includes('"event":"subscription_expired"'))).toBe(true);
  });

  it('sweeps overdue days in bounded, deterministic order', async () => {
    const older = await createDueTask('Older', '2026-03-08', '08:00');
    const yesterday = await createDueTask('Yesterday', '2026-03-09', '08:00');
    const today = await createDueTask('Today', '2026-03-10', '09:00');
    const future = await createDueTask('Future', '2026-03-11', '08:00');
    const sendPushFn = vi.fn().mockResolvedValue(ok());

    const bounded = await run({ sendPushFn, batchLimit: 2 });
    expect(bounded.scanned).toBe(2);
    expect(sendPushFn.mock.calls.map((call) => call[2].data?.title)).toEqual(['Older', 'Yesterday']);
    expect(await notifiedAt(older.id)).not.toBeNull();
    expect(await notifiedAt(yesterday.id)).not.toBeNull();
    expect(await notifiedAt(today.id)).toBeNull();
    expect(await notifiedAt(future.id)).toBeNull();

    await run({ sendPushFn, batchLimit: 2 });
    expect(await notifiedAt(today.id)).not.toBeNull();
    expect(await notifiedAt(future.id)).toBeNull();
  });

  it('fails closed when delivery state KV is unavailable', async () => {
    const task = await createDueTask('No state');
    const sendPushFn = vi.fn().mockResolvedValue(ok());
    const metrics = await runNotificationSweep(
      { ...BASE_ENV, NOTIFICATION_STATE: undefined }, { now: NOW, logger, sendPushFn },
    );

    expect(metrics.scanned).toBe(1);
    expect(metrics.failed).toBe(1);
    expect(sendPushFn).not.toHaveBeenCalled();
    expect(await notifiedAt(task.id)).toBeNull();
    expect(INFO_LOGS.some((line) => line.includes('"event":"state_unavailable"'))).toBe(true);
  });
});
