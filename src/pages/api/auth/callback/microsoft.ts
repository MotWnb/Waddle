import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { exchangeMicrosoftCode, microsoftTenant, checkOAuthState, completeOAuthLogin, clearOAuthStateCookie } from '../../../../utils/auth';

export const GET: APIRoute = async ({ request }) => {
  const url = new URL(request.url);
  const tenant = microsoftTenant(env.AUTH_MICROSOFT_ID, env.AUTH_MICROSOFT_TENANT);
  if (!tenant) {
    return new Response('Microsoft sign-in is not configured', { status: 404, headers: { 'Set-Cookie': clearOAuthStateCookie('microsoft') } });
  }
  const checked = checkOAuthState(request, 'microsoft');
  if (!checked) return new Response(null, { status: 302, headers: { Location: `${url.origin}/auth/error?reason=state`, 'Set-Cookie': clearOAuthStateCookie('microsoft') } });

  const redirectUri = `${url.origin}/api/auth/callback/microsoft`;
  const profile = await exchangeMicrosoftCode(
    checked.code, env.AUTH_MICROSOFT_ID, env.AUTH_MICROSOFT_SECRET, redirectUri, tenant,
  );
  if (!profile) {
    return new Response(null, { status: 302, headers: { Location: `${url.origin}/auth/error?reason=exchange`, 'Set-Cookie': clearOAuthStateCookie('microsoft') } });
  }

  return completeOAuthLogin(env.DB, env.JWT_SECRET, env.ALLOWED_EMAILS, url.origin, profile, request.headers.get('cookie'), 'microsoft');
};
