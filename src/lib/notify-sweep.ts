import * as db from './db';
import { brandFor } from './brand';
import { sendPush, type PushEnv } from './push';
import { todayISO, nowHHMM, DEFAULT_TIMEZONE } from './dates';

interface SweepEnv extends PushEnv {
  DB: D1Database;
  TIMEZONE?: string;
  BRAND?: string;
  NOTIFICATION_STATE?: KVNamespace;
}

export interface SweepOptions {
  now?: Date;
  batchLimit?: number;
  maxAttempts?: number;
  minRetryIntervalMs?: number;
  withJitter?: boolean;
  sendPushFn?: typeof sendPush;
  logger?: Pick<Console, 'info'>;
  claimTtlMs?: number;
}

export interface SweepMetrics {
  scanned: number;
  sent: number;
  retryScheduled: number;
  expiredSubscriptions: number;
  skippedDuplicate: number;
  failed: number;
}

const DEFAULT_BATCH_LIMIT = 100;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_MIN_RETRY_INTERVAL_MS = 15 * 60 * 1000;
const DEFAULT_BACKOFF_BASE_MS = 60 * 1000;
const DEFAULT_CLAIM_TTL_MS = 2 * 60 * 1000;
const IN_FLIGHT = new Set<string>();

interface DeliveryState {
  attempts: number;
  claimedAt?: number;
  nextAttemptAt?: number;
  deliveredAt?: number;
  failedAt?: number;
  lastError?: string;
}

function readDeliveryState(value: unknown): DeliveryState | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const state: DeliveryState = { attempts: typeof record.attempts === 'number' ? record.attempts : 0 };
  if (typeof record.claimedAt === 'number') state.claimedAt = record.claimedAt;
  if (typeof record.nextAttemptAt === 'number') state.nextAttemptAt = record.nextAttemptAt;
  if (typeof record.deliveredAt === 'number') state.deliveredAt = record.deliveredAt;
  if (typeof record.failedAt === 'number') state.failedAt = record.failedAt;
  if (typeof record.lastError === 'string') state.lastError = record.lastError;
  return state;
}

function logSweep(
  logger: Pick<Console, 'info'>, event: string, fields: Record<string, unknown> | SweepMetrics,
): void {
  logger.info(JSON.stringify({ component: 'notification-sweep', event, ...fields }));
}

// Runs on Cloudflare's cron trigger (every 5 minutes — see worker-entry.ts
// and wrangler.toml) — not per-request, so there's no user/session context;
// it sweeps every user's due tasks in one pass.
// Delivery state lives in a dedicated KV namespace (`NOTIFICATION_STATE`,
// see the schema/deployment requirements in project/STAGE1_NOTIFICATIONS.md).
// Without it, the sweep fails closed: no task is marked notified and no
// duplicate notification is silently dropped.
export async function runNotificationSweep(
  env: SweepEnv, options: SweepOptions = {},
): Promise<SweepMetrics> {
  const metrics: SweepMetrics = {
    scanned: 0, sent: 0, retryScheduled: 0, expiredSubscriptions: 0, skippedDuplicate: 0, failed: 0,
  };
  const logger = options.logger ?? console;
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY || !env.VAPID_SUBJECT) {
    logSweep(logger, 'skipped_no_vapid', {});
    return metrics;
  }

  const timezone = env.TIMEZONE ?? DEFAULT_TIMEZONE;
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const batchLimit = options.batchLimit ?? DEFAULT_BATCH_LIMIT;
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const minRetryIntervalMs = options.minRetryIntervalMs ?? DEFAULT_MIN_RETRY_INTERVAL_MS;
  const backoffBaseMs = options.minRetryIntervalMs ?? DEFAULT_BACKOFF_BASE_MS;
  const jitter = options.withJitter === true;
  const deliver = options.sendPushFn ?? sendPush;
  const claimTtlMs = options.claimTtlMs ?? DEFAULT_CLAIM_TTL_MS;
  const state = env.NOTIFICATION_STATE;
  const pushIcon = brandFor(env.BRAND).pushIcon;

  const due = await db.listTasksDueForNotification(
    env.DB, todayISO(now, timezone), nowHHMM(now, timezone), batchLimit,
  );
  metrics.scanned = due.length;
  if (!state) {
    logSweep(logger, 'state_unavailable', { scanned: due.length });
    metrics.failed = due.length;
    return metrics;
  }

  for (const row of due) {
    const { endpoint, p256dh, auth, ...task } = row;
    const key = `delivery:${task.id}:${endpoint}`;
    if (IN_FLIGHT.has(key)) {
      metrics.skippedDuplicate++;
      continue;
    }
    IN_FLIGHT.add(key);
    try {
    let stateRecord: DeliveryState | null = null;
    try {
      const raw = await state.getWithMetadata<string, { claimedAt?: number }>(key);
      const parsed = typeof raw.value === 'string' ? JSON.parse(raw.value) : null;
      stateRecord = readDeliveryState(parsed);
      const claimed = raw.metadata?.claimedAt !== undefined
        && stateRecord.deliveredAt === undefined
        && stateRecord.failedAt === undefined
        && nowMs - raw.metadata.claimedAt < claimTtlMs;
      if (claimed) {
        metrics.skippedDuplicate++;
        continue;
      }
      await state.put(key, JSON.stringify(stateRecord ?? { attempts: 0 }), {
        metadata: { claimedAt: nowMs },
      });
    } catch (error) {
      metrics.failed++;
      logSweep(logger, 'state_read_failed', { taskId: task.id, error: String(error).slice(0, 200) });
      continue;
    }
    if (stateRecord?.deliveredAt !== undefined || stateRecord?.failedAt !== undefined) {
      metrics.skippedDuplicate++;
      continue;
    }
    if (stateRecord?.nextAttemptAt !== undefined && stateRecord.nextAttemptAt > nowMs) {
      metrics.retryScheduled++;
      continue;
    }

    let result;
    try {
      result = await deliver(
        env,
        { endpoint, p256dh, auth },
        { data: { title: task.title, taskId: task.id, icon: pushIcon }, options: { ttl: 3600 } },
      );
    } catch (error) {
      result = { ok: false, expired: false, retryable: true, error: String(error).slice(0, 200) };
    }

    if (result.expired) {
      try {
        await db.deletePushSubscriptionByEndpoint(env.DB, endpoint);
        metrics.expiredSubscriptions++;
        await state.delete(key);
        logSweep(logger, 'subscription_expired', { taskId: task.id });
      } catch (error) {
        metrics.failed++;
        logSweep(logger, 'subscription_cleanup_failed', { taskId: task.id, error: String(error).slice(0, 200) });
      }
      continue;
    }

    const attempts = (stateRecord?.attempts ?? 0) + 1;
    if (result.ok) {
      try {
        await db.markTaskNotified(env.DB, task.id);
        await state.put(
          key,
          JSON.stringify({ ...stateRecord, attempts, deliveredAt: nowMs }),
          { metadata: undefined },
        );
        metrics.sent++;
        logSweep(logger, 'delivered', { taskId: task.id, attempts });
      } catch (error) {
        metrics.failed++;
        logSweep(logger, 'delivery_commit_failed', { taskId: task.id, attempts, error: String(error).slice(0, 200) });
      }
      continue;
    }

    const exhausted = attempts >= maxAttempts || !result.retryable;
    if (exhausted) {
      try {
        await db.markTaskNotificationFailed(env.DB, task.id);
        await state.put(key, JSON.stringify({
          ...stateRecord, attempts, failedAt: nowMs, lastError: result.error ?? 'delivery failed',
        }), { metadata: undefined });
        metrics.failed++;
        logSweep(logger, 'delivery_failed', {
          taskId: task.id, attempts, status: result.status, retryable: result.retryable,
          error: result.error,
        });
      } catch (error) {
        metrics.failed++;
        logSweep(logger, 'failure_commit_failed', { taskId: task.id, error: String(error).slice(0, 200) });
      }
      continue;
    }

    const backoffMs = Math.max(
      minRetryIntervalMs,
      backoffBaseMs * 2 ** (attempts - 1) + (jitter ? Math.floor(Math.random() * backoffBaseMs) : 0),
    );
    try {
      await state.put(key, JSON.stringify({
        ...stateRecord, attempts, nextAttemptAt: nowMs + backoffMs,
        lastError: result.error ?? 'delivery failed',
      }), { metadata: undefined });
      metrics.retryScheduled++;
      logSweep(logger, 'retry_scheduled', {
        taskId: task.id, attempts, nextAttemptAt: nowMs + backoffMs,
        status: result.status, error: result.error,
      });
    } catch (error) {
      metrics.failed++;
      logSweep(logger, 'retry_commit_failed', { taskId: task.id, attempts, error: String(error).slice(0, 200) });
    }
    } finally {
      IN_FLIGHT.delete(key);
    }
  }

  logSweep(logger, 'completed', metrics);
  return metrics;
}
