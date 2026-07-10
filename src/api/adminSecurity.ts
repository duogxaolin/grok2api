/**
 * Optional admin unlock + deploy mode helpers.
 *
 * Defaults stay open for local use:
 * - GROK_BUILD_DEPLOY_MODE unset/local → bind 127.0.0.1
 * - GROK_BUILD_ADMIN_PASSWORD unset → no password gate
 *
 * Set password only when exposing admin on a public/VPS host.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { anthropicErrorResponse } from './anthropic.js';

export type DeployMode = 'local' | 'vps';
export type AdminEnvironment = Record<string, string | undefined>;

export const ADMIN_SESSION_COOKIE = 'grok_admin_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export function resolveDeployMode(env: AdminEnvironment = process.env): DeployMode {
  const mode = (env.GROK_BUILD_DEPLOY_MODE || env.GROK_BUILD_MODE || '').trim().toLowerCase();
  if (mode === 'vps' || mode === 'public' || mode === 'server') return 'vps';
  return 'local';
}

/** Prefer explicit host; otherwise local→127.0.0.1, vps→0.0.0.0 */
export function resolveApiHost(env: AdminEnvironment = process.env) {
  if (env.GROK_BUILD_API_HOST?.trim()) return env.GROK_BUILD_API_HOST.trim();
  return resolveDeployMode(env) === 'vps' ? '0.0.0.0' : '127.0.0.1';
}

export function resolveAdminPassword(env: AdminEnvironment = process.env) {
  const password = env.GROK_BUILD_ADMIN_PASSWORD?.trim();
  return password || undefined;
}

export function adminPasswordRequired(env: AdminEnvironment = process.env) {
  return !!resolveAdminPassword(env);
}

function sessionSecret(env: AdminEnvironment) {
  return (
    env.GROK_BUILD_ADMIN_SESSION_SECRET?.trim() ||
    env.GROK_BUILD_ADMIN_PASSWORD?.trim() ||
    env.GROK_BUILD_API_KEY?.trim() ||
    'open-grok-build-admin'
  );
}

function sign(payload: string, env: AdminEnvironment) {
  return createHmac('sha256', sessionSecret(env)).update(payload).digest('hex');
}

export function createAdminSessionToken(env: AdminEnvironment = process.env) {
  const payload = `v1.${Date.now() + SESSION_TTL_MS}`;
  return `${payload}.${sign(payload, env)}`;
}

export function verifyAdminSessionToken(
  token: string | undefined,
  env: AdminEnvironment = process.env,
) {
  if (!token) return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const [version, expiresRaw, signature] = parts;
  if (version !== 'v1') return false;
  const expires = Number(expiresRaw);
  if (!Number.isFinite(expires) || expires < Date.now()) return false;
  const payload = `${version}.${expiresRaw}`;
  const expected = sign(payload, env);
  const left = Buffer.from(signature);
  const right = Buffer.from(expected);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function parseCookieHeader(header: string | null | undefined) {
  if (!header) return {} as Record<string, string>;
  return Object.fromEntries(
    header
      .split(';')
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const index = part.indexOf('=');
        if (index < 0) return [part, ''] as const;
        return [part.slice(0, index), decodeURIComponent(part.slice(index + 1))] as const;
      }),
  );
}

export function adminSessionFromRequest(request: Request, env: AdminEnvironment = process.env) {
  const cookies = parseCookieHeader(request.headers.get('cookie'));
  return verifyAdminSessionToken(cookies[ADMIN_SESSION_COOKIE], env);
}

function cookieSecure(env: AdminEnvironment) {
  return (
    env.GROK_BUILD_ADMIN_COOKIE_SECURE === '1' ||
    env.GROK_BUILD_ADMIN_COOKIE_SECURE === 'true' ||
    env.GROK_BUILD_CALLBACK_PROTOCOL?.trim().toLowerCase() === 'https'
  );
}

export function adminSessionCookieHeader(token: string, env: AdminEnvironment = process.env) {
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  const secure = cookieSecure(env) ? '; Secure' : '';
  return `${ADMIN_SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

export function clearAdminSessionCookieHeader(env: AdminEnvironment = process.env) {
  const secure = cookieSecure(env) ? '; Secure' : '';
  return `${ADMIN_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}

export function passwordsMatch(provided: string, expected: string) {
  const left = Buffer.from(provided);
  const right = Buffer.from(expected);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** When password is configured, admin management routes require an unlock session. */
export function adminUnlockError(request: Request, env: AdminEnvironment = process.env) {
  if (!adminPasswordRequired(env)) return undefined;
  if (adminSessionFromRequest(request, env)) return undefined;
  return anthropicErrorResponse(
    401,
    'Admin unlock required. Open /auth/grok-build/login and unlock with GROK_BUILD_ADMIN_PASSWORD.',
    'authentication_error',
  );
}

export function deploySecuritySummary(env: AdminEnvironment = process.env) {
  const mode = resolveDeployMode(env);
  const passwordRequired = adminPasswordRequired(env);
  return {
    deployMode: mode,
    apiHost: resolveApiHost(env),
    adminPasswordRequired: passwordRequired,
    adminPasswordEnabled: passwordRequired,
    callbackHost:
      env.GROK_BUILD_CALLBACK_HOST?.trim() || (mode === 'vps' ? '0.0.0.0' : '127.0.0.1'),
    callbackPublicHost: env.GROK_BUILD_CALLBACK_PUBLIC_HOST?.trim() || null,
    callbackPublicPort:
      env.GROK_BUILD_CALLBACK_PUBLIC_PORT?.trim() ||
      env.GROK_BUILD_CALLBACK_PORT?.trim() ||
      '56122',
    callbackProtocol: env.GROK_BUILD_CALLBACK_PROTOCOL?.trim() || 'http',
    tips:
      mode === 'vps'
        ? [
            'Bind API with GROK_BUILD_API_HOST=0.0.0.0 (auto when deploy mode is vps).',
            'Set GROK_BUILD_CALLBACK_PUBLIC_HOST for OAuth on headless VPS.',
            'Change GROK_BUILD_API_KEY away from the default before public exposure.',
            'Optional: set GROK_BUILD_ADMIN_PASSWORD to lock the admin UI.',
          ]
        : [
            'Local mode binds 127.0.0.1 by default.',
            'Switch to VPS with GROK_BUILD_DEPLOY_MODE=vps.',
            'Admin password is optional and off by default.',
          ],
  };
}
