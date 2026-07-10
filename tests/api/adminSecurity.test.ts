import { describe, expect, it } from 'vitest';
import {
  ADMIN_SESSION_COOKIE,
  adminPasswordRequired,
  adminSessionCookieHeader,
  adminUnlockError,
  createAdminSessionToken,
  deploySecuritySummary,
  parseCookieHeader,
  passwordsMatch,
  resolveApiHost,
  resolveDeployMode,
  verifyAdminSessionToken,
} from '../../src/api/adminSecurity.js';

describe('admin security helpers', () => {
  it('defaults to local deploy mode without password', () => {
    expect(resolveDeployMode({})).toBe('local');
    expect(resolveApiHost({})).toBe('127.0.0.1');
    expect(adminPasswordRequired({})).toBe(false);
    expect(
      adminUnlockError(new Request('http://local/auth/grok-build/accounts'), {}),
    ).toBeUndefined();
  });

  it('maps vps deploy mode to 0.0.0.0 unless host is explicit', () => {
    expect(resolveDeployMode({ GROK_BUILD_DEPLOY_MODE: 'vps' })).toBe('vps');
    expect(resolveApiHost({ GROK_BUILD_DEPLOY_MODE: 'vps' })).toBe('0.0.0.0');
    expect(resolveApiHost({ GROK_BUILD_DEPLOY_MODE: 'vps', GROK_BUILD_API_HOST: '10.0.0.8' })).toBe(
      '10.0.0.8',
    );
  });

  it('creates and verifies admin session tokens when password is set', () => {
    // Intentionally non-secret fixtures for unit tests only.
    const password = 'test-password-not-a-secret';
    const env = {
      GROK_BUILD_ADMIN_PASSWORD: password,
      GROK_BUILD_ADMIN_SESSION_SECRET: 'test-session-secret-not-a-secret',
    };
    expect(adminPasswordRequired(env)).toBe(true);
    const token = createAdminSessionToken(env);
    expect(verifyAdminSessionToken(token, env)).toBe(true);
    expect(verifyAdminSessionToken('v1.1.bad', env)).toBe(false);

    const locked = adminUnlockError(new Request('http://local/auth/grok-build/accounts'), env);
    expect(locked?.status).toBe(401);

    const cookie = adminSessionCookieHeader(token, env);
    const unlocked = adminUnlockError(
      new Request('http://local/auth/grok-build/accounts', {
        headers: { cookie },
      }),
      env,
    );
    expect(unlocked).toBeUndefined();
    expect(parseCookieHeader(cookie)[ADMIN_SESSION_COOKIE]).toBe(token);
    expect(passwordsMatch(password, password)).toBe(true);
    expect(passwordsMatch('test-password-mismatch', password)).toBe(false);
  });

  it('summarizes deploy security tips for local and vps', () => {
    expect(deploySecuritySummary({}).deployMode).toBe('local');
    expect(deploySecuritySummary({ GROK_BUILD_DEPLOY_MODE: 'vps' }).deployMode).toBe('vps');
    expect(deploySecuritySummary({ GROK_BUILD_ADMIN_PASSWORD: 'x' }).adminPasswordRequired).toBe(
      true,
    );
  });
});
