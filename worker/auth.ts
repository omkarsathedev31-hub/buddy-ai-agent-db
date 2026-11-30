import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import type { D1Database } from '@cloudflare/workers-types';
import type { PublicUser, SupportedLanguage, UserRole, UserSettings } from '../shared/types.ts';
import { getAdminPasscode } from './env.ts';
import type { WorkerEnv } from './types.ts';

export const SESSION_COOKIE_NAME = 'buddy_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Preserves 100% compatibility with existing Node scrypt `${salt}:${hex}` password hashes
 * stored in the database while running natively on Cloudflare Workers (`nodejs_compat`).
 */
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  if (!salt || !keyHex) return false;
  try {
    const keyBuf = Buffer.from(keyHex, 'hex');
    const derived = crypto.scryptSync(password, salt, 64);
    if (keyBuf.length !== derived.length) return false;
    return crypto.timingSafeEqual(keyBuf, derived);
  } catch {
    return false;
  }
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export async function createSession(db: D1Database, userId: string): Promise<{ token: string; expiresAt: string }> {
  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashToken(token);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();
  await db
    .prepare(`INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)`)
    .bind(crypto.randomUUID(), userId, tokenHash, expiresAt, now.toISOString())
    .run();
  return { token, expiresAt };
}

export async function deleteSessionByHash(db: D1Database, tokenHash: string): Promise<void> {
  await db.prepare(`DELETE FROM sessions WHERE token_hash = ?`).bind(tokenHash).run();
}

export function isHttpsRequest(request: Request, env: WorkerEnv): boolean {
  const forwardedProto = request.headers.get('x-forwarded-proto');
  if (forwardedProto && forwardedProto.split(',')[0].trim() === 'https') return true;

  try {
    const reqUrl = new URL(request.url);
    if (reqUrl.protocol === 'https:') return true;
  } catch {
    // ignore malformed URL
  }

  const origin = request.headers.get('origin');
  if (origin && origin.startsWith('https://')) return true;

  const referer = request.headers.get('referer');
  if (referer && referer.startsWith('https://')) return true;

  const host = request.headers.get('host') || '';
  if (!host.startsWith('127.0.0.1') && !host.startsWith('localhost') && env.APP_URL?.startsWith('https://')) {
    return true;
  }
  return false;
}

export function buildSessionCookie(request: Request, env: WorkerEnv, token: string): string {
  const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
  const isHttps = isHttpsRequest(request, env);
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${maxAgeSec}`,
  ];
  if (isHttps) {
    parts.push('SameSite=None', 'Secure', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  return parts.join('; ');
}

export function buildClearSessionCookie(request: Request, env: WorkerEnv): string {
  const isHttps = isHttpsRequest(request, env);
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'Max-Age=0',
  ];
  if (isHttps) {
    parts.push('SameSite=None', 'Secure', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  return parts.join('; ');
}

export function parseCookies(cookieHeader: string | null): Record<string, string> {
  if (!cookieHeader) return {};
  const result: Record<string, string> = {};
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  }
  return result;
}

export function extractToken(request: Request): string | null {
  const authHeader = request.headers.get('authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) return bearer;
  }
  const cookies = parseCookies(request.headers.get('cookie'));
  return cookies[SESSION_COOKIE_NAME] || null;
}

export function verifyCsrf(request: Request): boolean {
  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return true;
  }
  const authHeader = request.headers.get('authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return true;
  }
  if (request.headers.get('x-requested-with') === 'BuddyElderAI') {
    return true;
  }
  const origin = request.headers.get('origin');
  const host = request.headers.get('x-forwarded-host') || request.headers.get('host');
  if (origin && host) {
    try {
      const parsed = new URL(origin);
      if (parsed.host === host) {
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

export async function authenticateRequest(
  request: Request,
  db: D1Database
): Promise<
  | { ok: true; user: PublicUser; tokenHash: string }
  | { ok: false; status: 401 | 403; error: string }
> {
  const token = extractToken(request);
  if (!token) {
    return { ok: false, status: 401, error: 'Authentication required. Please sign in.' };
  }

  const tokenHash = hashToken(token);
  const row = await db
    .prepare(
      `SELECT u.id, u.email, u.name, u.phone, u.role, u.language, u.is_active, u.created_at, s.expires_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`
    )
    .bind(tokenHash)
    .first<Omit<PublicUser, 'is_active'> & { is_active: number; expires_at: string }>();

  if (!row) {
    return { ok: false, status: 401, error: 'Session not found or expired. Please sign in again.' };
  }

  if (new Date(row.expires_at).getTime() <= Date.now()) {
    await deleteSessionByHash(db, tokenHash);
    return { ok: false, status: 401, error: 'Session expired. Please sign in again.' };
  }

  if (!row.is_active) {
    return { ok: false, status: 403, error: 'Account is deactivated. Please contact an administrator.' };
  }

  return {
    ok: true,
    user: {
      id: row.id,
      email: row.email,
      name: row.name,
      phone: row.phone,
      role: row.role as UserRole,
      language: row.language as SupportedLanguage,
      is_active: Boolean(row.is_active),
      created_at: row.created_at,
    },
    tokenHash,
  };
}

export async function ensureDefaultSettings(db: D1Database, userId: string): Promise<UserSettings> {
  const existing = await db
    .prepare(`SELECT * FROM user_settings WHERE user_id = ?`)
    .bind(userId)
    .first<
      Omit<UserSettings, 'reduced_motion' | 'voice_enabled' | 'notifications_enabled' | 'onboarding_completed'> & {
        reduced_motion: number;
        voice_enabled: number;
        notifications_enabled: number;
        onboarding_completed: number;
      }
    >();

  if (existing) {
    return {
      ...existing,
      reduced_motion: Boolean(existing.reduced_motion),
      voice_enabled: Boolean(existing.voice_enabled),
      notifications_enabled: Boolean(existing.notifications_enabled),
      onboarding_completed: Boolean(existing.onboarding_completed),
    };
  }

  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT OR IGNORE INTO user_settings (
        user_id, text_size, contrast_mode, theme, reduced_motion,
        voice_enabled, voice_speed, voice_name, notifications_enabled,
        onboarding_completed, updated_at
      ) VALUES (?, 'normal', 'standard', 'light', 0, 1, 'normal', NULL, 1, 0, ?)`
    )
    .bind(userId, now)
    .run();

  return {
    user_id: userId,
    text_size: 'normal',
    contrast_mode: 'standard',
    theme: 'light',
    reduced_motion: false,
    voice_enabled: true,
    voice_speed: 'normal',
    voice_name: null,
    notifications_enabled: true,
    onboarding_completed: false,
    updated_at: now,
  };
}

export async function hasAdminConfigured(
  db: D1Database,
  env: WorkerEnv
): Promise<{
  hasEnvPasscode: boolean;
  hasClaimedPasscode: boolean;
  hasAdminUser: boolean;
}> {
  const hasEnvPasscode = Boolean(getAdminPasscode(env));
  const claimedRow = await db
    .prepare(`SELECT value FROM system_config WHERE key = 'admin_passcode_hash'`)
    .first<{ value: string }>();
  const adminUserRow = await db
    .prepare(`SELECT id FROM users WHERE role = 'admin' LIMIT 1`)
    .first<{ id: string }>();
  return {
    hasEnvPasscode,
    hasClaimedPasscode: Boolean(claimedRow?.value),
    hasAdminUser: Boolean(adminUserRow?.id),
  };
}

export async function verifyAdminPasscode(db: D1Database, env: WorkerEnv, passcode: string): Promise<boolean> {
  const envPass = getAdminPasscode(env);
  if (envPass) {
    const a = Buffer.from(passcode);
    const b = Buffer.from(envPass);
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }
  const claimedRow = await db
    .prepare(`SELECT value FROM system_config WHERE key = 'admin_passcode_hash'`)
    .first<{ value: string }>();
  if (!claimedRow?.value) return false;
  return verifyPassword(passcode, claimedRow.value);
}
