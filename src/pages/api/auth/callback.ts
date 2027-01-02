import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { exchangeGoogleCode, checkOAuthState, completeOAuthLogin, clearOAuthStateCookie } from '../../../utils/auth';

export const GET: APIRoute = async ({ request }) => {
  const url = new URL(request.url);
  if (!env.AUTH_GOOGLE_ID || !env.AUTH_GOOGLE_SECRET) {
    return new Response('Google sign-in is not configured', { status: 404, headers: { 'Set-Cookie': clearOAuthStateCookie('google') } });
  }
  const checked = checkOAuthState(request, 'google');
  if (!checked) return new Response(null, { status: 302, headers: { Location: `${url.origin}/auth/error?reason=state`, 'Set-Cookie': clearOAuthStateCookie('google') } });

  const redirectUri = `${url.origin}/api/auth/callback`;
  const profile = await exchangeGoogleCode(checked.code, env.AUTH_GOOGLE_ID, env.AUTH_GOOGLE_SECRET, redirectUri);
  if (!profile) {
    return new Response(null, { status: 302, headers: { Location: `${url.origin}/auth/error?reason=exchange`, 'Set-Cookie': clearOAuthStateCookie('google') } });
  }

  return completeOAuthLogin(env.DB, env.JWT_SECRET, env.ALLOWED_EMAILS, url.origin, profile, request.headers.get('cookie'), 'google');
};
