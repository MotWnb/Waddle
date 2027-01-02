import { buildPushPayload, type PushMessage, type PushSubscription, type VapidKeys } from '@block65/webcrypto-web-push';
import { validatePushEndpoint, validatePushKeys } from './push-validation';

export interface PushEnv {
  VAPID_PUBLIC_KEY: string;
  VAPID_PRIVATE_KEY: string;
  VAPID_SUBJECT: string;
}

export interface StoredSubscription {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface SendPushResult {
  ok: boolean;
  // The push service reports the subscription itself as gone (404/410) —
  // the caller should delete it rather than keep retrying it forever.
  expired: boolean;
  status?: number;
  retryable: boolean;
  error?: string;
}

function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 200);
}

export async function sendPush(
  env: PushEnv, subscription: StoredSubscription, message: PushMessage,
): Promise<SendPushResult> {
  if (!validatePushEndpoint(subscription.endpoint) || !validatePushKeys(subscription.p256dh, subscription.auth)) {
    return { ok: false, expired: false, retryable: false };
  }
  try {
    const vapid: VapidKeys = {
      subject: env.VAPID_SUBJECT,
      publicKey: env.VAPID_PUBLIC_KEY,
      privateKey: env.VAPID_PRIVATE_KEY,
    };
    const pushSubscription: PushSubscription = {
      endpoint: subscription.endpoint,
      expirationTime: null,
      keys: { p256dh: subscription.p256dh, auth: subscription.auth },
    };
    const payload = await buildPushPayload(message, pushSubscription, vapid);
    const res = await fetch(subscription.endpoint, { ...payload, signal: AbortSignal.timeout(10_000), redirect: 'error' });
    if (res.status === 404 || res.status === 410) {
      return { ok: false, expired: true, status: res.status, retryable: false };
    }
    return {
      ok: res.ok,
      expired: false,
      status: res.status,
      retryable: res.status === 429 || res.status >= 500,
      error: res.ok ? undefined : `push service returned ${res.status}`,
    };
  } catch (error) {
    return { ok: false, expired: false, retryable: true, error: describeError(error) };
  }
}
