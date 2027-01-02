import { defineMiddleware } from 'astro:middleware';
import { getActionContext } from 'astro:actions';
import { env } from 'cloudflare:workers';
import { getValidSession, hasValidOrigin } from './utils/auth';

function securityHeaders(response: Response, nonce: string): Response {
  const headers = new Headers(response.headers);
  headers.set('X-Robots-Tag', 'noindex, nofollow');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'same-origin');
  headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  headers.set('Content-Security-Policy', [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}'`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; '));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export const onRequest = defineMiddleware(async (context, next) => {
  const { request, locals } = context;
  const url = new URL(request.url);

  locals.user = null;
  locals.cspNonce = crypto.randomUUID();

  // Form-submitted actions are handled here rather than in a page, because a
  // form can live in the shared layout: `Astro.redirect()` returned from a
  // layout doesn't redirect, it just renders nothing. On success we send a
  // 303 back to the same path so the URL keeps no ?_action= and a refresh
  // can't resubmit. Errors fall through and render the page with the result.
  const { action, setActionResult, serializeActionResult } = getActionContext(context);
  const isFormAction = action?.calledFrom === 'form';
  const isRpcAction = action?.calledFrom === 'rpc';
  if (request.method === 'POST' && (isFormAction || isRpcAction) && !hasValidOrigin(request)) {
    return securityHeaders(new Response('Forbidden', { status: 403 }), locals.cspNonce);
  }

  const session = await getValidSession(
    request, env.DB, env.JWT_SECRET, env.ALLOWED_EMAILS, env.JWT_SECRET_PREVIOUS,
  );
  if (session) {
    locals.user = { id: session.id, email: session.email, name: session.name };
  }

  if (url.pathname.startsWith('/app') && !locals.user) {
    return securityHeaders(new Response(null, { status: 302, headers: { Location: '/login' } }), locals.cspNonce);
  }

  if (isFormAction) {
    const result = await action.handler();
    if (!result.error) {
      return securityHeaders(new Response(null, { status: 303, headers: { Location: url.pathname } }), locals.cspNonce);
    }
    setActionResult(action.name, serializeActionResult(result));
  }

  return securityHeaders(await next(), locals.cspNonce);
});
