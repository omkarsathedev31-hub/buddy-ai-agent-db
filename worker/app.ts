import crypto from 'node:crypto';
import type { D1Database, ExecutionContext } from '@cloudflare/workers-types';
import {
  PERMISSION_PRESETS,
  type AlertSeverity,
  type CheckinMood,
  type GranularPermissions,
  type MessagingOnboardingStatus,
  type MessagingSetupMode,
  type PublicUser,
  type SharingLevel,
  type SupportedLanguage,
  type UserRole,
} from '../shared/types.ts';
import { LESSONS_CATALOG } from '../server/lessons.ts';
import { analyzeScamContent, AiServiceError, generateBuddyReply, getAiStatus } from './ai.ts';
import { runGeminiDiagnostics } from './ai-diagnostics.ts';
import {
  authenticateRequest,
  buildClearSessionCookie,
  buildSessionCookie,
  createSession,
  deleteSessionByHash,
  ensureDefaultSettings,
  extractToken,
  hasAdminConfigured,
  hashPassword,
  hashToken,
  verifyAdminPasscode,
  verifyCsrf,
  verifyPassword,
} from './auth.ts';
import { getRawEnvMessagingNumber, isProductionRuntime, normalizePhoneWithCountryCode } from './env.ts';
import {
  createAlertIfNotDuplicate,
  createNotification,
  getActiveCaregiverLink,
  parsePermissions,
  recordAuditLog,
  recordPermissionHistory,
} from './permissions.ts';
import { createRateLimiter, jsonResponse, readJsonBody, WorkerRouter } from './router.ts';
import type { RequestContext, WorkerEnv } from './types.ts';

export interface MessagingConfigStatus {
  configured: boolean;
  number: string | null;
  source: 'env' | 'database' | 'none';
  error: string | null;
}

export async function getMessagingConfigStatus(
  db: D1Database,
  env: WorkerEnv
): Promise<MessagingConfigStatus> {
  const envRaw = getRawEnvMessagingNumber(env);
  if (envRaw) {
    const check = normalizePhoneWithCountryCode(envRaw);
    if (check.valid) {
      return { configured: true, number: check.e164, source: 'env', error: null };
    }
    return {
      configured: false,
      number: null,
      source: 'env',
      error: `BUDDY_MESSAGING_NUMBER is set in the server environment, but is invalid: ${check.error}`,
    };
  }

  const row = await db
    .prepare(`SELECT value FROM system_config WHERE key = 'buddy_messaging_number'`)
    .first<{ value: string }>();
  const dbRaw = row?.value?.trim();
  if (dbRaw) {
    const check = normalizePhoneWithCountryCode(dbRaw);
    if (check.valid) {
      return { configured: true, number: check.e164, source: 'database', error: null };
    }
    return {
      configured: false,
      number: null,
      source: 'database',
      error: `Saved messaging number is invalid: ${check.error}`,
    };
  }

  return {
    configured: false,
    number: null,
    source: 'none',
    error: 'BUDDY_MESSAGING_NUMBER is not configured in the Worker environment or Admin Console.',
  };
}

function generateInviteCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let suffix = '';
  for (let i = 0; i < 6; i++) {
    suffix += chars[crypto.randomInt(0, chars.length)];
  }
  return `BE-${suffix}`;
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

async function requireAuth(ctx: RequestContext): Promise<Response | null> {
  const result = await authenticateRequest(ctx.request, ctx.env.DB);
  if (!result.ok) {
    return jsonResponse({ error: result.error }, result.status);
  }
  ctx.user = result.user;
  ctx.sessionTokenHash = result.tokenHash;
  return null;
}

function requireRole(ctx: RequestContext, ...roles: UserRole[]): Response | null {
  if (!ctx.user) {
    return jsonResponse({ error: 'Authentication required.' }, 401);
  }
  if (!roles.includes(ctx.user.role)) {
    return jsonResponse({ error: 'You do not have permission to access this resource.' }, 403);
  }
  return null;
}

function withAuth(
  handler: (ctx: RequestContext) => Promise<Response> | Response,
  options: { roles?: UserRole[]; limiter?: (ctx: RequestContext) => Response | null } = {}
) {
  return async (ctx: RequestContext): Promise<Response> => {
    const authErr = await requireAuth(ctx);
    if (authErr) return authErr;

    if (options.roles && options.roles.length > 0) {
      const roleErr = requireRole(ctx, ...options.roles);
      if (roleErr) return roleErr;
    }

    if (options.limiter) {
      const limited = options.limiter(ctx);
      if (limited) return limited;
    }

    return handler(ctx);
  };
}

export function createWorkerRouter(): WorkerRouter {
  const router = new WorkerRouter();

  router.use((ctx) => {
    if (!verifyCsrf(ctx.request)) {
      return jsonResponse({ error: 'Invalid request origin or missing security header.' }, 403);
    }
    return null;
  });

  const authLimiter = createRateLimiter(60_000, 30, { limiterName: 'auth_limiter', keyByUser: false });
  const chatLimiter = createRateLimiter(60_000, 20, { limiterName: 'chat_limiter', keyByUser: true });
  const scamLimiter = createRateLimiter(60_000, 30, { limiterName: 'scam_limiter', keyByUser: true });
  const diagnoseLimiter = createRateLimiter(60_000, 3, { limiterName: 'ai_diagnose_limiter', keyByUser: true });

  // Health & Integration Status
  router.get('/api/health', async (ctx) => {
    const hasD1Binding = Boolean(ctx.env?.DB && typeof ctx.env.DB.prepare === 'function');
    let dbOk = false;
    let tableCount: number | null = null;
    let dbWarning: string | null = hasD1Binding
      ? null
      : 'Cloudflare D1 binding "DB" is missing in the Worker environment.';

    if (hasD1Binding) {
      try {
        const row = await ctx.env.DB.prepare('SELECT 1 AS ok').first<{ ok?: number }>();
        dbOk = row?.ok === 1;
        if (dbOk) {
          const tableRow = await ctx.env.DB
            .prepare(`SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
            .first<{ cnt?: number }>();
          tableCount = typeof tableRow?.cnt === 'number' ? tableRow.cnt : null;
          if (tableCount !== null && tableCount === 0) {
            dbWarning = 'D1 database is connected, but no application tables exist yet. Apply migrations first.';
          }
        }
      } catch (err) {
        dbOk = false;
        dbWarning =
          err instanceof Error && err.message
            ? `D1 query failed: ${err.message}`
            : 'D1 connectivity check failed.';
      }
    }

    const messaging = dbOk
      ? await getMessagingConfigStatus(ctx.env.DB, ctx.env)
      : { configured: false, number: null, source: 'none' as const, error: 'Database unavailable.' };
    const adminSetup = dbOk
      ? await hasAdminConfigured(ctx.env.DB, ctx.env)
      : { hasEnvPasscode: false, hasClaimedPasscode: false, hasAdminUser: false };

    return jsonResponse(
      {
        ok: dbOk,
        worker: true,
        runtime: 'cloudflare-workers',
        status: dbOk ? 'ok' : 'degraded',
        ai: getAiStatus(ctx.env),
        messaging: {
          configured: messaging.configured,
          number: messaging.number,
          error: messaging.error,
        },
        database: {
          engine: 'd1',
          binding: 'DB',
          bound: hasD1Binding,
          durable: true,
          mode: 'cloudflare_d1',
          tableCount,
          warning: dbWarning,
          ok: dbOk,
        },
        adminSetup,
      },
      dbOk ? 200 : 503
    );
  });

  // Session Inspection
  router.get('/api/auth/session', async (ctx) => {
    const db = ctx.env.DB;
    const adminSetup = await hasAdminConfigured(db, ctx.env);
    const token = extractToken(ctx.request);
    if (!token) {
      return jsonResponse({ authenticated: false, user: null, settings: null, adminSetup });
    }

    const tokenHash = hashToken(token);
    const row = await db
      .prepare(
        `SELECT u.id, u.email, u.name, u.phone, u.role, u.language, u.is_active, u.created_at, s.expires_at
         FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`
      )
      .bind(tokenHash)
      .first<Omit<PublicUser, 'is_active'> & { is_active: number; expires_at: string }>();

    if (!row || new Date(row.expires_at).getTime() <= Date.now() || !row.is_active) {
      if (row && new Date(row.expires_at).getTime() <= Date.now()) {
        await deleteSessionByHash(db, tokenHash);
      }
      return jsonResponse({ authenticated: false, user: null, settings: null, adminSetup });
    }

    const settings = await ensureDefaultSettings(db, row.id);
    return jsonResponse({
      authenticated: true,
      user: {
        id: row.id,
        email: row.email,
        name: row.name,
        phone: row.phone,
        role: row.role,
        language: row.language,
        is_active: Boolean(row.is_active),
        created_at: row.created_at,
      },
      settings,
      adminSetup,
    });
  });

  // Register (Senior or Caregiver only)
  router.post('/api/auth/register', async (ctx) => {
    const limited = authLimiter(ctx);
    if (limited) return limited;

    const body = await readJsonBody<{
      email?: string;
      password?: string;
      name?: string;
      phone?: string;
      role?: UserRole;
      language?: SupportedLanguage;
    }>(ctx.request);

    const cleanEmail = body.email?.trim().toLowerCase();
    const cleanName = body.name?.trim();
    const selectedRole: UserRole = body.role === 'caregiver' ? 'caregiver' : 'senior';
    const selectedLang: SupportedLanguage =
      body.language && ['en', 'hi', 'mr', 'hinglish'].includes(body.language) ? body.language : 'en';

    if (!cleanEmail || !cleanEmail.includes('@')) {
      return jsonResponse({ error: 'Please enter a valid email address.' }, 400);
    }
    if (!cleanName || cleanName.length < 2) {
      return jsonResponse({ error: 'Please enter your full name.' }, 400);
    }
    if (!body.password || body.password.length < 6) {
      return jsonResponse({ error: 'Password must be at least 6 characters long.' }, 400);
    }

    let cleanPhone: string | null = null;
    if (body.phone?.trim()) {
      const phoneCheck = normalizePhoneWithCountryCode(body.phone);
      if (!phoneCheck.valid) {
        return jsonResponse({ error: phoneCheck.error }, 400);
      }
      cleanPhone = phoneCheck.e164;
    }

    const db = ctx.env.DB;
    const existing = await db.prepare(`SELECT id FROM users WHERE email = ?`).bind(cleanEmail).first<{ id: string }>();
    if (existing) {
      return jsonResponse({ error: 'An account with this email already exists. Please sign in.' }, 409);
    }

    const userId = crypto.randomUUID();
    const now = new Date().toISOString();
    const passwordHash = hashPassword(body.password);

    const stmts = [
      db
        .prepare(
          `INSERT INTO users (id, email, name, phone, role, password_hash, language, is_active, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
        )
        .bind(userId, cleanEmail, cleanName, cleanPhone, selectedRole, passwordHash, selectedLang, now, now),
      db
        .prepare(
          `INSERT OR IGNORE INTO user_settings (
            user_id, text_size, contrast_mode, theme, reduced_motion,
            voice_enabled, voice_speed, voice_name, notifications_enabled,
            onboarding_completed, updated_at
          ) VALUES (?, 'normal', 'standard', 'light', 0, 1, 'normal', NULL, 1, 0, ?)`
        )
        .bind(userId, now),
    ];

    if (selectedRole === 'senior') {
      stmts.push(
        db
          .prepare(
            `INSERT OR IGNORE INTO messaging_onboarding (id, senior_id, setup_mode, senior_phone, status, verified_at, updated_at)
             VALUES (?, ?, 'self', ?, 'not_started', NULL, ?)`
          )
          .bind(crypto.randomUUID(), userId, cleanPhone, now)
      );
    }

    await db.batch(stmts);
    const settings = await ensureDefaultSettings(db, userId);
    const session = await createSession(db, userId);
    await recordAuditLog(db, userId, 'user.register', 'users', { role: selectedRole });

    return jsonResponse(
      {
        user: {
          id: userId,
          email: cleanEmail,
          name: cleanName,
          phone: cleanPhone,
          role: selectedRole,
          language: selectedLang,
          is_active: true,
          created_at: now,
        },
        settings,
        token: session.token,
      },
      201,
      { 'Set-Cookie': buildSessionCookie(ctx.request, ctx.env, session.token) }
    );
  });

  // Login
  router.post('/api/auth/login', async (ctx) => {
    const limited = authLimiter(ctx);
    if (limited) return limited;

    const body = await readJsonBody<{ email?: string; password?: string }>(ctx.request);
    const cleanEmail = body.email?.trim().toLowerCase();
    if (!cleanEmail || !body.password) {
      return jsonResponse({ error: 'Email and password are required.' }, 400);
    }

    const db = ctx.env.DB;
    const row = await db
      .prepare(`SELECT * FROM users WHERE email = ? LIMIT 1`)
      .bind(cleanEmail)
      .first<{
        id: string;
        email: string;
        name: string;
        phone: string | null;
        role: UserRole;
        password_hash: string;
        language: SupportedLanguage;
        is_active: number;
        created_at: string;
      }>();

    if (!row || !verifyPassword(body.password, row.password_hash)) {
      return jsonResponse({ error: 'Invalid email or password.' }, 401);
    }

    if (!row.is_active) {
      return jsonResponse({ error: 'This account is inactive. Please contact an administrator.' }, 403);
    }

    const settings = await ensureDefaultSettings(db, row.id);
    const session = await createSession(db, row.id);
    await recordAuditLog(db, row.id, 'user.login', 'sessions', { role: row.role });

    return jsonResponse(
      {
        user: {
          id: row.id,
          email: row.email,
          name: row.name,
          phone: row.phone,
          role: row.role,
          language: row.language,
          is_active: Boolean(row.is_active),
          created_at: row.created_at,
        },
        settings,
        token: session.token,
      },
      200,
      { 'Set-Cookie': buildSessionCookie(ctx.request, ctx.env, session.token) }
    );
  });

  // First-Run Admin Claim
  router.post('/api/auth/admin/claim', async (ctx) => {
    const limited = authLimiter(ctx);
    if (limited) return limited;

    const db = ctx.env.DB;
    const body = await readJsonBody<{ email?: string; name?: string; passcode?: string }>(ctx.request);
    const status = await hasAdminConfigured(db, ctx.env);
    if (status.hasEnvPasscode || status.hasClaimedPasscode) {
      return jsonResponse({ error: 'Admin access has already been configured. Please use Admin Sign In.' }, 403);
    }

    const cleanEmail = body.email?.trim().toLowerCase() || 'admin@buddyelder.local';
    const cleanName = body.name?.trim() || 'Platform Administrator';
    if (!cleanEmail.includes('@')) {
      return jsonResponse({ error: 'Please enter a valid administrator email address.' }, 400);
    }
    if (!body.passcode || body.passcode.length < 8) {
      return jsonResponse({ error: 'Admin passcode must be at least 8 characters.' }, 400);
    }

    const existing = await db
      .prepare(`SELECT id, role FROM users WHERE email = ?`)
      .bind(cleanEmail)
      .first<{ id: string; role: UserRole }>();
    if (existing && existing.role !== 'admin') {
      return jsonResponse({ error: 'This email is already used by a non-administrator account.' }, 403);
    }

    const now = new Date().toISOString();
    const passHash = hashPassword(body.passcode);
    const userId = existing ? existing.id : crypto.randomUUID();

    const userStmt = existing
      ? db
          .prepare(`UPDATE users SET role = 'admin', password_hash = ?, is_active = 1, updated_at = ? WHERE id = ?`)
          .bind(passHash, now, userId)
      : db
          .prepare(
            `INSERT INTO users (id, email, name, phone, role, password_hash, language, is_active, created_at, updated_at)
             VALUES (?, ?, ?, NULL, 'admin', ?, 'en', 1, ?, ?)`
          )
          .bind(userId, cleanEmail, cleanName, passHash, now, now);

    try {
      await db.batch([
        db
          .prepare(`INSERT INTO system_config (key, value, updated_at) VALUES ('admin_passcode_hash', ?, ?)`)
          .bind(passHash, now),
        userStmt,
      ]);
    } catch {
      return jsonResponse({ error: 'Admin access has already been configured. Please use Admin Sign In.' }, 403);
    }

    const settings = await ensureDefaultSettings(db, userId);
    const session = await createSession(db, userId);
    await recordAuditLog(db, userId, 'admin.claim', 'system_config', { email: cleanEmail });

    const userRow = await db
      .prepare(`SELECT id, email, name, phone, role, language, is_active, created_at FROM users WHERE id = ?`)
      .bind(userId)
      .first<{
        id: string;
        email: string;
        name: string;
        phone: string | null;
        role: UserRole;
        language: SupportedLanguage;
        is_active: number;
        created_at: string;
      }>();

    return jsonResponse(
      {
        user: { ...userRow!, is_active: Boolean(userRow!.is_active) },
        settings,
        token: session.token,
      },
      201,
      { 'Set-Cookie': buildSessionCookie(ctx.request, ctx.env, session.token) }
    );
  });

  // Admin Passcode Sign In
  router.post('/api/auth/admin/login', async (ctx) => {
    const limited = authLimiter(ctx);
    if (limited) return limited;

    const db = ctx.env.DB;
    const adminConfig = await hasAdminConfigured(db, ctx.env);
    if (!adminConfig.hasEnvPasscode && !adminConfig.hasClaimedPasscode) {
      return jsonResponse(
        {
          error:
            'Administrator passcode is not configured on the server (ADMIN_PASSCODE is missing). Set ADMIN_PASSCODE in Cloudflare Worker secrets or complete first-run setup.',
          code: 'ADMIN_PASSCODE_MISSING',
        },
        503
      );
    }

    const body = await readJsonBody<{ passcode?: string; email?: string }>(ctx.request);
    if (!body.passcode || !body.passcode.trim()) {
      return jsonResponse({ error: 'Administrator passcode is required.' }, 400);
    }
    if (!(await verifyAdminPasscode(db, ctx.env, body.passcode))) {
      return jsonResponse({ error: 'Invalid administrator passcode.' }, 401);
    }

    const cleanEmail = body.email?.trim().toLowerCase();

    type AdminRow = {
      id: string;
      email: string;
      name: string;
      phone: string | null;
      role: UserRole;
      language: SupportedLanguage;
      is_active: number;
      created_at: string;
    };

    let adminRow: AdminRow | null = null;
    if (cleanEmail) {
      const existingByEmail = await db
        .prepare(`SELECT id, email, name, phone, role, language, is_active, created_at FROM users WHERE email = ? LIMIT 1`)
        .bind(cleanEmail)
        .first<AdminRow>();
      if (existingByEmail && existingByEmail.role !== 'admin') {
        return jsonResponse({ error: 'This email is registered as a non-administrator account.' }, 403);
      }
      adminRow = existingByEmail;
    } else {
      adminRow = await db
        .prepare(
          `SELECT id, email, name, phone, role, language, is_active, created_at FROM users WHERE role = 'admin' AND is_active = 1 LIMIT 1`
        )
        .first<AdminRow>();
      if (!adminRow) {
        adminRow = await db
          .prepare(`SELECT id, email, name, phone, role, language, is_active, created_at FROM users WHERE role = 'admin' LIMIT 1`)
          .first<AdminRow>();
      }
    }

    if (adminRow && !adminRow.is_active) {
      return jsonResponse(
        { error: 'This administrator account is inactive. Please contact another administrator.' },
        403
      );
    }

    if (!adminRow) {
      const now = new Date().toISOString();
      const id = crypto.randomUUID();
      const adminEmail = cleanEmail || 'admin@buddyelder.local';
      await db
        .prepare(
          `INSERT INTO users (id, email, name, phone, role, password_hash, language, is_active, created_at, updated_at)
           VALUES (?, ?, 'Platform Administrator', NULL, 'admin', ?, 'en', 1, ?, ?)`
        )
        .bind(id, adminEmail, hashPassword(body.passcode), now, now)
        .run();
      adminRow = {
        id,
        email: adminEmail,
        name: 'Platform Administrator',
        phone: null,
        role: 'admin',
        language: 'en',
        is_active: 1,
        created_at: now,
      };
    }

    const settings = await ensureDefaultSettings(db, adminRow.id);
    const session = await createSession(db, adminRow.id);
    await recordAuditLog(db, adminRow.id, 'admin.login', 'sessions', {});

    return jsonResponse(
      {
        user: { ...adminRow, is_active: Boolean(adminRow.is_active) },
        settings,
        token: session.token,
      },
      200,
      { 'Set-Cookie': buildSessionCookie(ctx.request, ctx.env, session.token) }
    );
  });

  // Forgot Password & Reset Password
  router.post('/api/auth/forgot-password', async (ctx) => {
    const limited = authLimiter(ctx);
    if (limited) return limited;

    const body = await readJsonBody<{ email?: string }>(ctx.request);
    const cleanEmail = body.email?.trim().toLowerCase();
    if (!cleanEmail) {
      return jsonResponse({ error: 'Please provide your registered email address.' }, 400);
    }

    const db = ctx.env.DB;
    const user = await db
      .prepare(`SELECT id, is_active FROM users WHERE email = ?`)
      .bind(cleanEmail)
      .first<{ id: string; is_active: number }>();

    if (!user || !user.is_active) {
      return jsonResponse({
        ok: true,
        message: 'If that email exists, a verification reset code has been prepared.',
      });
    }

    const resetCode = String(crypto.randomInt(100000, 999999));
    const now = new Date();
    const nowIso = now.toISOString();
    const expiresAt = new Date(now.getTime() + 15 * 60 * 1000).toISOString();

    await db.batch([
      db
        .prepare(`UPDATE password_resets SET used_at = ? WHERE user_id = ? AND used_at IS NULL`)
        .bind(nowIso, user.id),
      db
        .prepare(
          `INSERT INTO password_resets (id, user_id, code_hash, expires_at, used_at, created_at)
           VALUES (?, ?, ?, ?, NULL, ?)`
        )
        .bind(crypto.randomUUID(), user.id, hashToken(resetCode), expiresAt, nowIso),
    ]);

    const responsePayload: Record<string, unknown> = {
      ok: true,
      message: 'Verification reset code generated. Enter the 6-digit code below to set a new password.',
    };
    if (!isProductionRuntime(ctx.env, ctx.request)) {
      responsePayload.devResetCode = resetCode;
    }
    return jsonResponse(responsePayload);
  });

  router.post('/api/auth/reset-password', async (ctx) => {
    const limited = authLimiter(ctx);
    if (limited) return limited;

    const body = await readJsonBody<{ email?: string; code?: string; newPassword?: string }>(ctx.request);
    const cleanEmail = body.email?.trim().toLowerCase();
    if (!cleanEmail || !body.code || !body.newPassword || body.newPassword.length < 6) {
      return jsonResponse(
        { error: 'Valid email, 6-digit code, and new password (min 6 chars) are required.' },
        400
      );
    }

    const db = ctx.env.DB;
    const user = await db
      .prepare(`SELECT id FROM users WHERE email = ?`)
      .bind(cleanEmail)
      .first<{ id: string }>();
    if (!user) {
      return jsonResponse({ error: 'Invalid reset code or email.' }, 400);
    }

    const codeHash = hashToken(body.code.trim());
    const resetRow = await db
      .prepare(
        `SELECT id, expires_at, used_at FROM password_resets
         WHERE user_id = ? AND code_hash = ? ORDER BY created_at DESC LIMIT 1`
      )
      .bind(user.id, codeHash)
      .first<{ id: string; expires_at: string; used_at: string | null }>();

    if (!resetRow || resetRow.used_at || new Date(resetRow.expires_at).getTime() <= Date.now()) {
      return jsonResponse({ error: 'Reset code is invalid or expired.' }, 400);
    }

    const now = new Date().toISOString();
    await db.batch([
      db
        .prepare(`UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?`)
        .bind(hashPassword(body.newPassword), now, user.id),
      db.prepare(`UPDATE password_resets SET used_at = ? WHERE id = ?`).bind(now, resetRow.id),
      db.prepare(`DELETE FROM sessions WHERE user_id = ?`).bind(user.id),
    ]);

    await recordAuditLog(db, user.id, 'user.password_reset', 'users', {});
    return jsonResponse({ ok: true, message: 'Password updated successfully. Please sign in.' });
  });

  // Logout
  router.post(
    '/api/auth/logout',
    withAuth(async (ctx) => {
      if (ctx.sessionTokenHash) {
        await deleteSessionByHash(ctx.env.DB, ctx.sessionTokenHash);
      }
      return jsonResponse({ ok: true }, 200, {
        'Set-Cookie': buildClearSessionCookie(ctx.request, ctx.env),
      });
    })
  );

  // Profile & Settings
  router.get(
    '/api/settings',
    withAuth(async (ctx) => {
      const settings = await ensureDefaultSettings(ctx.env.DB, ctx.user!.id);
      return jsonResponse({ user: ctx.user, settings });
    })
  );

  router.put(
    '/api/settings',
    withAuth(async (ctx) => {
      const userId = ctx.user!.id;
      const body = await readJsonBody<{
        name?: string;
        phone?: string;
        language?: SupportedLanguage;
        text_size?: 'sm' | 'normal' | 'lg' | 'xl';
        contrast_mode?: 'standard' | 'high';
        theme?: 'light' | 'dark';
        reduced_motion?: boolean;
        voice_enabled?: boolean;
        voice_speed?: 'slow' | 'normal' | 'fast';
        voice_name?: string | null;
        notifications_enabled?: boolean;
        onboarding_completed?: boolean;
      }>(ctx.request);

      const db = ctx.env.DB;
      const now = new Date().toISOString();
      const currentSettings = await ensureDefaultSettings(db, userId);

      const nextName = body.name?.trim() || ctx.user!.name;
      let nextPhone = ctx.user!.phone;
      if (body.phone !== undefined) {
        const trimmedPhone = body.phone.trim();
        if (!trimmedPhone) {
          nextPhone = null;
        } else {
          const phoneCheck = normalizePhoneWithCountryCode(trimmedPhone);
          if (!phoneCheck.valid) {
            return jsonResponse({ error: phoneCheck.error }, 400);
          }
          nextPhone = phoneCheck.e164;
        }
      }

      const nextLang: SupportedLanguage =
        body.language && ['en', 'hi', 'mr', 'hinglish'].includes(body.language)
          ? body.language
          : ctx.user!.language;

      const nextTextSize =
        body.text_size && ['sm', 'normal', 'lg', 'xl'].includes(body.text_size)
          ? body.text_size
          : currentSettings.text_size;
      const nextContrast =
        body.contrast_mode && ['standard', 'high'].includes(body.contrast_mode)
          ? body.contrast_mode
          : currentSettings.contrast_mode;
      const nextTheme = body.theme && ['light', 'dark'].includes(body.theme) ? body.theme : currentSettings.theme;
      const nextReducedMotion =
        typeof body.reduced_motion === 'boolean' ? body.reduced_motion : currentSettings.reduced_motion;
      const nextVoiceEnabled =
        typeof body.voice_enabled === 'boolean' ? body.voice_enabled : currentSettings.voice_enabled;
      const nextVoiceSpeed =
        body.voice_speed && ['slow', 'normal', 'fast'].includes(body.voice_speed)
          ? body.voice_speed
          : currentSettings.voice_speed;
      const nextVoiceName = body.voice_name !== undefined ? body.voice_name : currentSettings.voice_name;
      const nextNotifications =
        typeof body.notifications_enabled === 'boolean'
          ? body.notifications_enabled
          : currentSettings.notifications_enabled;
      const nextOnboarding =
        typeof body.onboarding_completed === 'boolean'
          ? body.onboarding_completed
          : currentSettings.onboarding_completed;

      await db.batch([
        db
          .prepare(`UPDATE users SET name = ?, phone = ?, language = ?, updated_at = ? WHERE id = ?`)
          .bind(nextName, nextPhone, nextLang, now, userId),
        db
          .prepare(
            `UPDATE user_settings SET
              text_size = ?, contrast_mode = ?, theme = ?, reduced_motion = ?,
              voice_enabled = ?, voice_speed = ?, voice_name = ?,
              notifications_enabled = ?, onboarding_completed = ?, updated_at = ?
             WHERE user_id = ?`
          )
          .bind(
            nextTextSize,
            nextContrast,
            nextTheme,
            nextReducedMotion ? 1 : 0,
            nextVoiceEnabled ? 1 : 0,
            nextVoiceSpeed,
            nextVoiceName,
            nextNotifications ? 1 : 0,
            nextOnboarding ? 1 : 0,
            now,
            userId
          ),
      ]);

      const updatedUser = {
        ...ctx.user!,
        name: nextName,
        phone: nextPhone,
        language: nextLang,
      };
      const updatedSettings = await ensureDefaultSettings(db, userId);
      return jsonResponse({ user: updatedUser, settings: updatedSettings });
    })
  );

  // Data Export & Account Deletion
  router.get(
    '/api/account/export',
    withAuth(async (ctx) => {
      const userId = ctx.user!.id;
      const db = ctx.env.DB;
      const [settings, contacts, checkIns, lessons, scams, reminders, conversations] = await Promise.all([
        ensureDefaultSettings(db, userId),
        db.prepare(`SELECT * FROM emergency_contacts WHERE senior_id = ?`).bind(userId).all(),
        db.prepare(`SELECT * FROM check_ins WHERE senior_id = ? ORDER BY checkin_date DESC`).bind(userId).all(),
        db.prepare(`SELECT * FROM lesson_progress WHERE user_id = ?`).bind(userId).all(),
        db.prepare(`SELECT * FROM scam_assessments WHERE user_id = ?`).bind(userId).all(),
        db.prepare(`SELECT * FROM reminders WHERE senior_id = ?`).bind(userId).all(),
        db.prepare(`SELECT id, title, language, created_at FROM conversations WHERE user_id = ?`).bind(userId).all(),
      ]);

      return jsonResponse({
        exportedAt: new Date().toISOString(),
        user: ctx.user,
        settings,
        emergencyContacts: contacts.results,
        checkIns: checkIns.results,
        lessonProgress: lessons.results,
        scamAssessments: scams.results,
        reminders: reminders.results,
        conversations: conversations.results,
      });
    })
  );

  router.delete(
    '/api/account',
    withAuth(async (ctx) => {
      await ctx.env.DB.prepare(`DELETE FROM users WHERE id = ?`).bind(ctx.user!.id).run();
      return jsonResponse({ ok: true }, 200, {
        'Set-Cookie': buildClearSessionCookie(ctx.request, ctx.env),
      });
    })
  );

  // Emergency Contacts
  router.get(
    '/api/senior/contacts',
    withAuth(
      async (ctx) => {
        const res = await ctx.env.DB
          .prepare(`SELECT * FROM emergency_contacts WHERE senior_id = ? ORDER BY is_primary DESC, created_at ASC`)
          .bind(ctx.user!.id)
          .all();
        return jsonResponse({ contacts: res.results });
      },
      { roles: ['senior'] }
    )
  );

  router.post(
    '/api/senior/contacts',
    withAuth(
      async (ctx) => {
        const body = await readJsonBody<{
          name?: string;
          relationship?: string;
          phone?: string;
          isPrimary?: boolean;
        }>(ctx.request);

        if (!body.name?.trim() || !body.phone?.trim()) {
          return jsonResponse({ error: 'Contact name and phone number are required.' }, 400);
        }
        const cleanedPhone = body.phone.trim();
        if (!/^[+\d\s()-]{6,20}$/.test(cleanedPhone)) {
          return jsonResponse({ error: 'Please enter a valid phone number.' }, 400);
        }

        const db = ctx.env.DB;
        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const insertStmt = db
          .prepare(
            `INSERT INTO emergency_contacts (id, senior_id, name, relationship, phone, is_primary, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(id, ctx.user!.id, body.name.trim(), body.relationship?.trim() || 'Family', cleanedPhone, body.isPrimary ? 1 : 0, now);

        if (body.isPrimary) {
          await db.batch([
            db.prepare(`UPDATE emergency_contacts SET is_primary = 0 WHERE senior_id = ?`).bind(ctx.user!.id),
            insertStmt,
          ]);
        } else {
          await insertStmt.run();
        }

        const contacts = await db
          .prepare(`SELECT * FROM emergency_contacts WHERE senior_id = ? ORDER BY is_primary DESC, created_at ASC`)
          .bind(ctx.user!.id)
          .all();
        return jsonResponse({ contacts: contacts.results }, 201);
      },
      { roles: ['senior'] }
    )
  );

  router.delete(
    '/api/senior/contacts/:id',
    withAuth(
      async (ctx) => {
        await ctx.env.DB
          .prepare(`DELETE FROM emergency_contacts WHERE id = ? AND senior_id = ?`)
          .bind(ctx.params.id, ctx.user!.id)
          .run();
        return jsonResponse({ ok: true });
      },
      { roles: ['senior'] }
    )
  );

  // AI Buddy Chat
  router.get(
    '/api/ai/status',
    withAuth((ctx) => jsonResponse(getAiStatus(ctx.env)))
  );

  router.get(
    '/api/ai/diagnose',
    withAuth(
      async (ctx) => {
        try {
          return jsonResponse({ success: true, report: await runGeminiDiagnostics(ctx.env) });
        } catch {
          return jsonResponse(
            {
              success: false,
              code: 'DIAGNOSTIC_FAILED',
              error: { code: 'DIAGNOSTIC_FAILED', message: 'Diagnostic could not run.' },
            },
            500
          );
        }
      },
      { roles: ['admin'], limiter: diagnoseLimiter }
    )
  );

  router.get(
    '/api/ai/conversations',
    withAuth(async (ctx) => {
      const res = await ctx.env.DB
        .prepare(`SELECT * FROM conversations WHERE user_id = ? ORDER BY updated_at DESC`)
        .bind(ctx.user!.id)
        .all();
      return jsonResponse({ conversations: res.results });
    })
  );

  router.post(
    '/api/ai/conversations',
    withAuth(async (ctx) => {
      const body = await readJsonBody<{ title?: string; language?: SupportedLanguage }>(ctx.request);
      const db = ctx.env.DB;
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      const lang: SupportedLanguage =
        body.language && ['en', 'hi', 'mr', 'hinglish'].includes(body.language)
          ? body.language
          : ctx.user!.language;
      const convTitle = body.title?.trim() || 'New Conversation';

      await db
        .prepare(
          `INSERT INTO conversations (id, user_id, title, language, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .bind(id, ctx.user!.id, convTitle, lang, now, now)
        .run();

      const conversation = await db.prepare(`SELECT * FROM conversations WHERE id = ?`).bind(id).first();
      return jsonResponse({ conversation }, 201);
    })
  );

  router.get(
    '/api/ai/conversations/:id/messages',
    withAuth(async (ctx) => {
      const db = ctx.env.DB;
      const conv = await db
        .prepare(`SELECT * FROM conversations WHERE id = ? AND user_id = ?`)
        .bind(ctx.params.id, ctx.user!.id)
        .first();
      if (!conv) {
        return jsonResponse({ error: 'Conversation not found.' }, 404);
      }
      const messages = await db
        .prepare(`SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC`)
        .bind(ctx.params.id)
        .all();
      return jsonResponse({ conversation: conv, messages: messages.results });
    })
  );

  router.post(
    '/api/ai/conversations/:id/messages',
    withAuth(
      async (ctx) => {
        const startedAt = Date.now();
        const routePath = '/api/ai/conversations/:id/messages';
        const currentModel = getAiStatus(ctx.env).model;
        const body = await readJsonBody<{ message?: string; language?: SupportedLanguage }>(ctx.request);
        const cleanMsg = typeof body.message === 'string' ? body.message.trim() : '';

        if (!cleanMsg) {
          return jsonResponse(
            {
              success: false,
              code: 'INVALID_INPUT',
              error: {
                code: 'INVALID_INPUT',
                message: 'Please type or speak a question first.',
              },
            },
            400
          );
        }

        let dbErrorCategory: string | null = null;
        try {
          const db = ctx.env.DB;
          let conv: { id: string; title: string; language: SupportedLanguage } | null = null;
          let existingHistory: Array<{ role: 'user' | 'assistant'; content: string }> = [];

          try {
            conv = await db
              .prepare(`SELECT id, title, language FROM conversations WHERE id = ? AND user_id = ?`)
              .bind(ctx.params.id, ctx.user!.id)
              .first<{ id: string; title: string; language: SupportedLanguage }>();

            if (!conv) {
              return jsonResponse(
                {
                  success: false,
                  code: 'CONVERSATION_NOT_FOUND',
                  error: {
                    code: 'CONVERSATION_NOT_FOUND',
                    message: 'Conversation not found.',
                  },
                },
                404
              );
            }

            const historyRes = await db
              .prepare(`SELECT role, content FROM messages WHERE conversation_id = ? ORDER BY created_at ASC`)
              .bind(conv.id)
              .all<{ role: 'user' | 'assistant'; content: string }>();
            existingHistory = historyRes.results;
          } catch (dbErr) {
            dbErrorCategory = 'conversation_read_error';
            throw dbErr;
          }

          const lang: SupportedLanguage =
            body.language && ['en', 'hi', 'mr', 'hinglish'].includes(body.language)
              ? body.language
              : ctx.user!.language;

          const aiResult = await generateBuddyReply(ctx.env, {
            history: existingHistory,
            userMessage: cleanMsg,
            language: lang,
            userName: ctx.user!.name,
          });

          const nowUser = new Date().toISOString();
          const userMsgId = crypto.randomUUID();
          const nowBot = new Date(Date.now() + 1).toISOString();
          const botMsgId = crypto.randomUUID();
          const nextTitle =
            conv.title === 'New Conversation'
              ? cleanMsg.slice(0, 48) + (cleanMsg.length > 48 ? '…' : '')
              : conv.title;

          try {
            await db.batch([
              db
                .prepare(
                  `INSERT INTO messages (id, conversation_id, role, content, language, created_at)
                   VALUES (?, ?, 'user', ?, ?, ?)`
                )
                .bind(userMsgId, conv.id, cleanMsg, lang, nowUser),
              db
                .prepare(
                  `INSERT INTO messages (id, conversation_id, role, content, language, created_at)
                   VALUES (?, ?, 'assistant', ?, ?, ?)`
                )
                .bind(botMsgId, conv.id, aiResult.reply, lang, nowBot),
              db
                .prepare(`UPDATE conversations SET title = ?, language = ?, updated_at = ? WHERE id = ?`)
                .bind(nextTitle, lang, nowBot, conv.id),
            ]);
          } catch (dbErr) {
            dbErrorCategory = 'message_write_error';
            throw dbErr;
          }

          return jsonResponse({
            success: true,
            response: aiResult.reply,
            conversationId: conv.id,
            userMessage: {
              id: userMsgId,
              conversation_id: conv.id,
              role: 'user',
              content: cleanMsg,
              language: lang,
              created_at: nowUser,
            },
            assistantMessage: {
              id: botMsgId,
              conversation_id: conv.id,
              role: 'assistant',
              content: aiResult.reply,
              language: lang,
              created_at: nowBot,
            },
            suggestions: aiResult.suggestions,
            title: nextTitle,
          });
        } catch (err) {
          const durationMs = Date.now() - startedAt;
          if (err instanceof AiServiceError) {
            const extraHeaders: Record<string, string> = err.retryAfterSeconds
              ? { 'Retry-After': String(err.retryAfterSeconds) }
              : {};
            console.warn('[Buddy AI Chat Notice]', {
              endpoint: routePath,
              httpStatus: err.statusCode,
              errorCategory: err.code,
              model: err.model ?? currentModel,
              durationMs,
            });
            return jsonResponse(
              {
                success: false,
                code: err.code,
                ...(err.rateLimitSource ? { rateLimitSource: err.rateLimitSource } : {}),
                ...(err.retryAfterSeconds !== undefined ? { retryAfterSeconds: err.retryAfterSeconds } : {}),
                ...(err.quotaExhausted !== undefined ? { quotaExhausted: err.quotaExhausted } : {}),
                ...(err.upstreamStatus !== undefined ? { upstreamStatus: err.upstreamStatus } : {}),
                ...(err.geminiErrorCode ? { geminiErrorCode: err.geminiErrorCode } : {}),
                error: {
                  code: err.code,
                  message: err.message,
                  ...(err.rateLimitSource ? { rateLimitSource: err.rateLimitSource } : {}),
                  ...(err.retryAfterSeconds !== undefined ? { retryAfterSeconds: err.retryAfterSeconds } : {}),
                  ...(err.quotaExhausted !== undefined ? { quotaExhausted: err.quotaExhausted } : {}),
                },
              },
              err.statusCode,
              extraHeaders
            );
          }

          console.error('[Buddy AI Chat Failure]', {
            route: routePath,
            errorCategory: dbErrorCategory ?? 'unexpected_server_error',
            model: currentModel,
            durationMs,
          });
          return jsonResponse(
            {
              success: false,
              code: 'AI_SERVICE_ERROR',
              error: {
                code: 'AI_SERVICE_ERROR',
                message: dbErrorCategory
                  ? 'Unable to save your conversation right now. Please try again in a moment.'
                  : 'Buddy is temporarily unable to respond. Please try again in a moment.',
              },
            },
            500
          );
        }
      },
      { limiter: chatLimiter }
    )
  );

  router.post(
    '/api/ai/conversations/:id/clear',
    withAuth(async (ctx) => {
      const db = ctx.env.DB;
      const conv = await db
        .prepare(`SELECT id FROM conversations WHERE id = ? AND user_id = ?`)
        .bind(ctx.params.id, ctx.user!.id)
        .first();
      if (!conv) {
        return jsonResponse({ error: 'Conversation not found.' }, 404);
      }
      await db.prepare(`DELETE FROM messages WHERE conversation_id = ?`).bind(ctx.params.id).run();
      return jsonResponse({ ok: true });
    })
  );

  router.delete(
    '/api/ai/conversations/:id',
    withAuth(async (ctx) => {
      await ctx.env.DB
        .prepare(`DELETE FROM conversations WHERE id = ? AND user_id = ?`)
        .bind(ctx.params.id, ctx.user!.id)
        .run();
      return jsonResponse({ ok: true });
    })
  );

  // Scam Detection ("Is This Safe?")
  router.get(
    '/api/scam/history',
    withAuth(async (ctx) => {
      try {
        const res = await ctx.env.DB
          .prepare(`SELECT * FROM scam_assessments WHERE user_id = ? ORDER BY created_at DESC LIMIT 20`)
          .bind(ctx.user!.id)
          .all<{
            id: string;
            input_type: string;
            content: string;
            risk_level: 'GREEN' | 'YELLOW' | 'RED';
            explanation: string;
            indicators_json: string;
            actions_json: string;
            source: string;
            created_at: string;
          }>();

        return jsonResponse({
          success: true,
          assessments: res.results.map((a) => {
            const indicators = parseJsonStringArray(a.indicators_json);
            const recommendedActions = parseJsonStringArray(a.actions_json);
            return {
              ...a,
              indicators,
              recommendedActions,
              actions: recommendedActions,
            };
          }),
        });
      } catch {
        return jsonResponse(
          {
            success: false,
            code: 'SCAM_HISTORY_ERROR',
            error: { code: 'SCAM_HISTORY_ERROR', message: 'Unable to load safety check history right now.' },
          },
          500
        );
      }
    })
  );

  router.post(
    '/api/scam/analyze',
    withAuth(
      async (ctx) => {
        const startedAt = Date.now();
        const body = await readJsonBody<{
          content?: unknown;
          inputType?: unknown;
          language?: SupportedLanguage;
        }>(ctx.request);
        const cleanContent = typeof body.content === 'string' ? body.content.trim() : '';
        if (!cleanContent) {
          return jsonResponse(
            {
              success: false,
              code: 'INVALID_INPUT',
              error: {
                code: 'INVALID_INPUT',
                message: 'Please paste a message, link, or phone number to check.',
              },
            },
            400
          );
        }

        const lang: SupportedLanguage =
          body.language && ['en', 'hi', 'mr', 'hinglish'].includes(body.language)
            ? body.language
            : ctx.user!.language;
        const rawType = typeof body.inputType === 'string' ? body.inputType.trim().toLowerCase() : 'message';
        const typeLabel = ['sms', 'whatsapp', 'url', 'phone', 'email', 'message'].includes(rawType)
          ? rawType
          : 'message';

        try {
          const result = await analyzeScamContent(ctx.env, {
            content: cleanContent.slice(0, 4000),
            inputType: typeLabel,
            language: lang,
          });

          const id = crypto.randomUUID();
          const now = new Date().toISOString();
          let persisted = true;
          const db = ctx.env.DB;

          try {
            await db
              .prepare(
                `INSERT INTO scam_assessments (
                  id, user_id, input_type, content, risk_level, explanation,
                  indicators_json, actions_json, source, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
              )
              .bind(
                id,
                ctx.user!.id,
                typeLabel,
                cleanContent.slice(0, 2000),
                result.riskLevel,
                result.explanation,
                JSON.stringify(result.indicators),
                JSON.stringify(result.recommendedActions),
                result.source,
                now
              )
              .run();
          } catch (dbErr) {
            persisted = false;
            console.error('[Buddy Scam Check DB Warning]', {
              route: '/api/scam/analyze',
              message: dbErr instanceof Error ? dbErr.message : 'DB insert failed',
            });
          }

          if (ctx.user!.role === 'senior' && (result.riskLevel === 'RED' || result.riskLevel === 'YELLOW')) {
            try {
              const dedupeKey = `scam_${hashToken(cleanContent.slice(0, 200))}`;
              await createAlertIfNotDuplicate(db, {
                seniorId: ctx.user!.id,
                type: 'scam_alert',
                severity: result.riskLevel === 'RED' ? 'critical' : 'warning',
                title: result.riskLevel === 'RED' ? 'High-Risk Scam Message Checked' : 'Suspicious Message Checked',
                description: `${ctx.user!.name} checked a suspicious ${typeLabel} (${result.riskLevel}).`,
                explanation: result.explanation,
                recommendedAction: result.recommendedActions[0] || 'Check in with your family member gently.',
                dedupeKey,
              });
            } catch {
              // ignore alert failure
            }
          }

          return jsonResponse({
            success: true,
            id,
            riskLevel: result.riskLevel,
            risk_level: result.riskLevel,
            explanation: result.explanation,
            indicators: result.indicators,
            recommendedActions: result.recommendedActions,
            actions: result.recommendedActions,
            requiresPause: result.requiresPause,
            source: result.source,
            ...(result.fallbackReason ? { fallbackReason: result.fallbackReason } : {}),
            persisted,
            created_at: now,
            assessment: {
              id,
              input_type: typeLabel,
              risk_level: result.riskLevel,
              riskLevel: result.riskLevel,
              explanation: result.explanation,
              indicators: result.indicators,
              recommendedActions: result.recommendedActions,
              actions: result.recommendedActions,
              requiresPause: result.requiresPause,
              source: result.source,
              ...(result.fallbackReason ? { fallbackReason: result.fallbackReason } : {}),
              created_at: now,
            },
          });
        } catch (err) {
          if (err instanceof AiServiceError) {
            return jsonResponse(
              {
                success: false,
                code: err.code,
                error: { code: err.code, message: err.message },
              },
              err.statusCode
            );
          }
          console.error('[Buddy Scam Check Error]', {
            route: '/api/scam/analyze',
            durationMs: Date.now() - startedAt,
          });
          return jsonResponse(
            {
              success: false,
              code: 'SCAM_CHECK_FAILED',
              error: {
                code: 'SCAM_CHECK_FAILED',
                message: 'Unable to analyze content right now. Please try again in a moment.',
              },
            },
            500
          );
        }
      },
      { limiter: scamLimiter }
    )
  );

  router.post(
    '/api/scam/report',
    withAuth(
      async (ctx) => {
        const body = await readJsonBody<{ content?: string; notes?: string }>(ctx.request);
        if (!body.content?.trim()) {
          return jsonResponse({ error: 'Please describe or paste the suspicious call/message.' }, 400);
        }

        const dedupeKey = `report_${hashToken(body.content.trim().slice(0, 150))}`;
        const alertRes = await createAlertIfNotDuplicate(ctx.env.DB, {
          seniorId: ctx.user!.id,
          type: 'scam_alert',
          severity: 'critical',
          title: 'Suspicious Call or Message Reported',
          description: `${ctx.user!.name} requested family review for a suspicious contact.`,
          explanation: body.notes?.trim() || body.content.trim().slice(0, 400),
          recommendedAction: 'Call your family member to verify and reassure them.',
          dedupeKey,
        });

        return jsonResponse({ ok: true, alertId: alertRes.id }, 201);
      },
      { roles: ['senior'] }
    )
  );

  // Audio Reader Document Upload Parser
  router.post(
    '/api/reader/parse-upload',
    withAuth(async (ctx) => {
      const body = await readJsonBody<{ filename?: string; content?: string }>(ctx.request);
      if (!body.filename || typeof body.content !== 'string') {
        return jsonResponse({ error: 'File name and content are required.' }, 400);
      }
      const ext = body.filename.toLowerCase().split('.').pop() || '';
      if (!['txt', 'md', 'csv', 'json', 'log'].includes(ext)) {
        return jsonResponse(
          {
            error: `Unsupported file format (.${ext}). Please upload plain text (.txt, .md, .csv) or paste the text directly.`,
          },
          400
        );
      }
      if (!body.content.trim()) {
        return jsonResponse({ error: 'The uploaded document is empty.' }, 400);
      }
      return jsonResponse({ filename: body.filename, text: body.content.slice(0, 50_000) });
    })
  );

  // Digital Education Lessons & Progress
  router.get(
    '/api/lessons',
    withAuth(async (ctx) => {
      const res = await ctx.env.DB
        .prepare(`SELECT * FROM lesson_progress WHERE user_id = ?`)
        .bind(ctx.user!.id)
        .all<{
          lesson_id: string;
          completed_steps_json: string;
          is_completed: number;
          last_step: number;
          updated_at: string;
        }>();

      const progressMap = new Map(
        res.results.map((p) => [
          p.lesson_id,
          {
            completedSteps: JSON.parse(p.completed_steps_json) as number[],
            isCompleted: Boolean(p.is_completed),
            lastStep: p.last_step,
            updatedAt: p.updated_at,
          },
        ])
      );

      const lessons = LESSONS_CATALOG.map((lesson) => ({
        ...lesson,
        progress: progressMap.get(lesson.id) ?? {
          completedSteps: [],
          isCompleted: false,
          lastStep: 1,
          updatedAt: null,
        },
      }));

      const completedCount = lessons.filter((l) => l.progress.isCompleted).length;
      return jsonResponse({ lessons, completedCount, totalCount: lessons.length });
    })
  );

  router.put(
    '/api/lessons/:lessonId/progress',
    withAuth(async (ctx) => {
      const lesson = LESSONS_CATALOG.find((l) => l.id === ctx.params.lessonId);
      if (!lesson) {
        return jsonResponse({ error: 'Lesson not found.' }, 404);
      }

      const body = await readJsonBody<{
        completedSteps?: number[];
        lastStep?: number;
        isCompleted?: boolean;
      }>(ctx.request);

      const validSteps = Array.isArray(body.completedSteps)
        ? Array.from(new Set(body.completedSteps.filter((n) => Number.isInteger(n) && n >= 1)))
        : [];
      const stepPos = Number.isInteger(body.lastStep) && (body.lastStep as number) >= 1 ? (body.lastStep as number) : 1;
      const totalSteps = lesson.steps.en.length;
      const completed = Boolean(body.isCompleted) || validSteps.length >= totalSteps;

      const db = ctx.env.DB;
      const now = new Date().toISOString();
      const existing = await db
        .prepare(`SELECT id FROM lesson_progress WHERE user_id = ? AND lesson_id = ?`)
        .bind(ctx.user!.id, lesson.id)
        .first<{ id: string }>();

      if (existing) {
        await db
          .prepare(
            `UPDATE lesson_progress SET completed_steps_json = ?, is_completed = ?, last_step = ?, updated_at = ?
             WHERE id = ?`
          )
          .bind(JSON.stringify(validSteps), completed ? 1 : 0, stepPos, now, existing.id)
          .run();
      } else {
        await db
          .prepare(
            `INSERT INTO lesson_progress (id, user_id, lesson_id, completed_steps_json, is_completed, last_step, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(crypto.randomUUID(), ctx.user!.id, lesson.id, JSON.stringify(validSteps), completed ? 1 : 0, stepPos, now)
          .run();
      }

      return jsonResponse({
        lessonId: lesson.id,
        completedSteps: validSteps,
        isCompleted: completed,
        lastStep: stepPos,
        updatedAt: now,
      });
    })
  );

  // Daily Check-in (Senior)
  router.get(
    '/api/checkins',
    withAuth(
      async (ctx) => {
        const today = new Date().toISOString().slice(0, 10);
        const res = await ctx.env.DB
          .prepare(`SELECT * FROM check_ins WHERE senior_id = ? ORDER BY checkin_date DESC LIMIT 30`)
          .bind(ctx.user!.id)
          .all<{
            id: string;
            senior_id: string;
            checkin_date: string;
            mood: CheckinMood;
            medication_taken: string | null;
            needs_help: number | null;
            wants_family_call: number | null;
            feels_safe: number | null;
            note: string | null;
            created_at: string;
            updated_at: string;
          }>();

        const formatted = res.results.map((c) => ({
          ...c,
          needs_help: c.needs_help === null ? null : Boolean(c.needs_help),
          wants_family_call: c.wants_family_call === null ? null : Boolean(c.wants_family_call),
          feels_safe: c.feels_safe === null ? null : Boolean(c.feels_safe),
        }));

        return jsonResponse({
          todayCheckIn: formatted.find((c) => c.checkin_date === today) || null,
          history: formatted,
        });
      },
      { roles: ['senior'] }
    )
  );

  router.post(
    '/api/checkins',
    withAuth(
      async (ctx) => {
        const body = await readJsonBody<{
          mood?: CheckinMood;
          medicationTaken?: 'yes' | 'no' | 'skipped' | null;
          needsHelp?: boolean | null;
          wantsFamilyCall?: boolean | null;
          feelsSafe?: boolean | null;
          note?: string;
          date?: string;
        }>(ctx.request);

        if (!body.mood || !['good', 'okay', 'not_good'].includes(body.mood)) {
          return jsonResponse({ error: 'Please select how you are feeling today.' }, 400);
        }

        const checkinDate =
          body.date && /^\d{4}-\d{2}-\d{2}$/.test(body.date) ? body.date : new Date().toISOString().slice(0, 10);
        const db = ctx.env.DB;
        const now = new Date().toISOString();

        const existing = await db
          .prepare(`SELECT id FROM check_ins WHERE senior_id = ? AND checkin_date = ?`)
          .bind(ctx.user!.id, checkinDate)
          .first<{ id: string }>();

        const needsHelpInt = body.needsHelp === null || body.needsHelp === undefined ? null : body.needsHelp ? 1 : 0;
        const wantsCallInt =
          body.wantsFamilyCall === null || body.wantsFamilyCall === undefined ? null : body.wantsFamilyCall ? 1 : 0;
        const feelsSafeInt = body.feelsSafe === null || body.feelsSafe === undefined ? null : body.feelsSafe ? 1 : 0;
        const medVal = body.medicationTaken ?? null;
        const cleanNote = body.note?.trim().slice(0, 500) || null;

        let id: string;
        let updated = false;

        if (existing) {
          id = existing.id;
          updated = true;
          await db
            .prepare(
              `UPDATE check_ins SET mood = ?, medication_taken = ?, needs_help = ?, wants_family_call = ?, feels_safe = ?, note = ?, updated_at = ?
               WHERE id = ?`
            )
            .bind(body.mood, medVal, needsHelpInt, wantsCallInt, feelsSafeInt, cleanNote, now, id)
            .run();
        } else {
          id = crypto.randomUUID();
          await db
            .prepare(
              `INSERT INTO check_ins (
                id, senior_id, checkin_date, mood, medication_taken,
                needs_help, wants_family_call, feels_safe, note, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .bind(id, ctx.user!.id, checkinDate, body.mood, medVal, needsHelpInt, wantsCallInt, feelsSafeInt, cleanNote, now, now)
            .run();
        }

        if (body.feelsSafe === false) {
          await createAlertIfNotDuplicate(db, {
            seniorId: ctx.user!.id,
            type: 'safety_alert',
            severity: 'critical',
            title: 'Safety Check-in Concern',
            description: `${ctx.user!.name} indicated they do not feel safe in today's check-in.`,
            explanation: cleanNote || 'Senior selected "No" for feeling safe during daily check-in.',
            recommendedAction: 'Call your family member promptly to check in.',
            dedupeKey: `checkin_unsafe_${checkinDate}`,
          });
        } else if (body.needsHelp === true || body.mood === 'not_good' || body.wantsFamilyCall === true) {
          await createAlertIfNotDuplicate(db, {
            seniorId: ctx.user!.id,
            type: 'assistance_request',
            severity: body.needsHelp === true ? 'warning' : 'informational',
            title: body.wantsFamilyCall ? 'Family Call Requested' : 'Check-in Needs Attention',
            description: `${ctx.user!.name} checked in (${body.mood.replace('_', ' ')})${body.needsHelp ? ' and asked for help' : ''}.`,
            explanation: cleanNote || 'Reported during daily wellness check-in.',
            recommendedAction: 'Give your family member a friendly call.',
            dedupeKey: `checkin_help_${checkinDate}`,
          });
        }

        return jsonResponse(
          {
            updated,
            checkIn: {
              id,
              senior_id: ctx.user!.id,
              checkin_date: checkinDate,
              mood: body.mood,
              medication_taken: medVal,
              needs_help: body.needsHelp ?? null,
              wants_family_call: body.wantsFamilyCall ?? null,
              feels_safe: body.feelsSafe ?? null,
              note: cleanNote,
              updated_at: now,
            },
          },
          updated ? 200 : 201
        );
      },
      { roles: ['senior'] }
    )
  );

  // Family Permission Centre (Senior)
  router.get(
    '/api/permissions',
    withAuth(
      async (ctx) => {
        const db = ctx.env.DB;
        const [linksRes, requestsRes, historyRes] = await Promise.all([
          db
            .prepare(
              `SELECT cl.*, u.name as caregiver_name, u.email as caregiver_email, u.phone as caregiver_phone
               FROM caregiver_links cl
               LEFT JOIN users u ON u.id = cl.caregiver_id
               WHERE cl.senior_id = ?
               ORDER BY cl.created_at DESC`
            )
            .bind(ctx.user!.id)
            .all<{
              id: string;
              senior_id: string;
              caregiver_id: string | null;
              invite_code: string;
              relationship: string;
              sharing_level: SharingLevel;
              permissions_json: string;
              status: string;
              caregiver_name: string | null;
              caregiver_email: string | null;
              caregiver_phone: string | null;
              created_at: string;
              updated_at: string;
            }>(),
          db
            .prepare(
              `SELECT pr.*, u.name as caregiver_name, u.email as caregiver_email
               FROM permission_requests pr
               JOIN users u ON u.id = pr.caregiver_id
               WHERE pr.senior_id = ?
               ORDER BY pr.created_at DESC`
            )
            .bind(ctx.user!.id)
            .all<{
              id: string;
              link_id: string;
              requested_level: SharingLevel;
              requested_permissions_json: string;
              reason: string;
              status: string;
              caregiver_name: string;
              caregiver_email: string;
              created_at: string;
              reviewed_at: string | null;
            }>(),
          db
            .prepare(
              `SELECT ph.*, u.name as actor_name
               FROM permission_history ph
               JOIN users u ON u.id = ph.actor_id
               WHERE ph.senior_id = ?
               ORDER BY ph.created_at DESC LIMIT 25`
            )
            .bind(ctx.user!.id)
            .all(),
        ]);

        return jsonResponse({
          links: linksRes.results.map((l) => ({
            ...l,
            permissions: parsePermissions(l.permissions_json, l.sharing_level),
          })),
          requests: requestsRes.results.map((r) => ({
            ...r,
            requestedPermissions: JSON.parse(r.requested_permissions_json),
          })),
          history: historyRes.results,
        });
      },
      { roles: ['senior'] }
    )
  );

  router.post(
    '/api/permissions/invite',
    withAuth(
      async (ctx) => {
        const body = await readJsonBody<{ relationship?: string; sharingLevel?: SharingLevel }>(ctx.request);
        const level: SharingLevel =
          body.sharingLevel && ['minimal', 'balanced', 'full'].includes(body.sharingLevel)
            ? body.sharingLevel
            : 'balanced';
        const perms = PERMISSION_PRESETS[level];

        const db = ctx.env.DB;
        const id = crypto.randomUUID();
        const inviteCode = generateInviteCode();
        const now = new Date().toISOString();

        await db
          .prepare(
            `INSERT INTO caregiver_links (
              id, senior_id, caregiver_id, invite_code, relationship,
              sharing_level, permissions_json, status, created_at, updated_at
            ) VALUES (?, ?, NULL, ?, ?, ?, ?, 'pending', ?, ?)`
          )
          .bind(id, ctx.user!.id, inviteCode, body.relationship?.trim() || 'Family Member', level, JSON.stringify(perms), now, now)
          .run();

        await recordPermissionHistory(db, ctx.user!.id, ctx.user!.id, id, 'invite.created', {
          relationship: body.relationship?.trim() || 'Family Member',
          sharingLevel: level,
        });

        return jsonResponse({ id, inviteCode, sharingLevel: level, permissions: perms }, 201);
      },
      { roles: ['senior'] }
    )
  );

  router.put(
    '/api/permissions/links/:linkId',
    withAuth(
      async (ctx) => {
        const db = ctx.env.DB;
        const link = await db
          .prepare(`SELECT * FROM caregiver_links WHERE id = ? AND senior_id = ?`)
          .bind(ctx.params.linkId, ctx.user!.id)
          .first<{
            id: string;
            caregiver_id: string | null;
            sharing_level: SharingLevel;
            permissions_json: string;
            status: string;
          }>();

        if (!link) {
          return jsonResponse({ error: 'Family member link not found.' }, 404);
        }

        const body = await readJsonBody<{
          sharingLevel?: SharingLevel;
          permissions?: Partial<GranularPermissions>;
        }>(ctx.request);

        const nextLevel: SharingLevel =
          body.sharingLevel && ['minimal', 'balanced', 'full'].includes(body.sharingLevel)
            ? body.sharingLevel
            : link.sharing_level;
        const basePerms = body.sharingLevel
          ? { ...PERMISSION_PRESETS[nextLevel] }
          : parsePermissions(link.permissions_json, nextLevel);
        const nextPerms: GranularPermissions = parsePermissions(
          JSON.stringify({
            ...basePerms,
            ...(body.permissions && typeof body.permissions === 'object' ? body.permissions : {}),
          }),
          nextLevel
        );

        const now = new Date().toISOString();
        await db
          .prepare(`UPDATE caregiver_links SET sharing_level = ?, permissions_json = ?, updated_at = ? WHERE id = ?`)
          .bind(nextLevel, JSON.stringify(nextPerms), now, link.id)
          .run();

        await recordPermissionHistory(db, ctx.user!.id, ctx.user!.id, link.id, 'permissions.updated', {
          sharingLevel: nextLevel,
          permissions: nextPerms,
        });
        if (link.caregiver_id) {
          await createNotification(
            db,
            link.caregiver_id,
            'permission_update',
            'Sharing Preferences Updated',
            `${ctx.user!.name} updated family sharing to ${nextLevel}.`
          );
        }

        return jsonResponse({ id: link.id, sharingLevel: nextLevel, permissions: nextPerms });
      },
      { roles: ['senior'] }
    )
  );

  router.post(
    '/api/permissions/links/:linkId/revoke',
    withAuth(
      async (ctx) => {
        const db = ctx.env.DB;
        const link = await db
          .prepare(`SELECT * FROM caregiver_links WHERE id = ? AND senior_id = ?`)
          .bind(ctx.params.linkId, ctx.user!.id)
          .first<{ id: string; caregiver_id: string | null }>();

        if (!link) {
          return jsonResponse({ error: 'Family member link not found.' }, 404);
        }

        const now = new Date().toISOString();
        await db
          .prepare(`UPDATE caregiver_links SET status = 'revoked', updated_at = ? WHERE id = ?`)
          .bind(now, link.id)
          .run();
        await recordPermissionHistory(db, ctx.user!.id, ctx.user!.id, link.id, 'access.revoked', {});
        if (link.caregiver_id) {
          await createNotification(
            db,
            link.caregiver_id,
            'permission_revoked',
            'Family Access Revoked',
            `${ctx.user!.name} revoked sharing access.`
          );
        }
        return jsonResponse({ ok: true });
      },
      { roles: ['senior'] }
    )
  );

  router.post(
    '/api/permissions/requests/:requestId/respond',
    withAuth(
      async (ctx) => {
        const body = await readJsonBody<{ decision?: 'approved' | 'rejected' }>(ctx.request);
        if (body.decision !== 'approved' && body.decision !== 'rejected') {
          return jsonResponse({ error: 'Decision must be approved or rejected.' }, 400);
        }

        const db = ctx.env.DB;
        const pr = await db
          .prepare(`SELECT * FROM permission_requests WHERE id = ? AND senior_id = ?`)
          .bind(ctx.params.requestId, ctx.user!.id)
          .first<{
            id: string;
            link_id: string;
            caregiver_id: string;
            requested_level: SharingLevel;
            requested_permissions_json: string;
            status: string;
          }>();

        if (!pr || pr.status !== 'pending') {
          return jsonResponse({ error: 'Pending sharing request not found.' }, 404);
        }

        const now = new Date().toISOString();
        const updateReqStmt = db
          .prepare(`UPDATE permission_requests SET status = ?, reviewed_at = ? WHERE id = ?`)
          .bind(body.decision, now, pr.id);

        if (body.decision === 'approved') {
          const nextPerms = parsePermissions(pr.requested_permissions_json, pr.requested_level);
          await db.batch([
            updateReqStmt,
            db
              .prepare(`UPDATE caregiver_links SET sharing_level = ?, permissions_json = ?, updated_at = ? WHERE id = ?`)
              .bind(pr.requested_level, JSON.stringify(nextPerms), now, pr.link_id),
          ]);
        } else {
          await updateReqStmt.run();
        }

        await recordPermissionHistory(db, ctx.user!.id, ctx.user!.id, pr.link_id, `request.${body.decision}`, {
          requestedLevel: pr.requested_level,
        });
        await createNotification(
          db,
          pr.caregiver_id,
          'permission_request',
          `Sharing Request ${body.decision === 'approved' ? 'Approved' : 'Declined'}`,
          `${ctx.user!.name} ${body.decision} your request for ${pr.requested_level} sharing.`
        );

        return jsonResponse({ ok: true, status: body.decision });
      },
      { roles: ['senior'] }
    )
  );

  // Senior Messaging Onboarding
  router.get(
    '/api/messaging/onboarding',
    withAuth(
      async (ctx) => {
        const db = ctx.env.DB;
        const msgConfig = await getMessagingConfigStatus(db, ctx.env);
        let row = await db
          .prepare(`SELECT * FROM messaging_onboarding WHERE senior_id = ?`)
          .bind(ctx.user!.id)
          .first<{
            id: string;
            senior_id: string;
            setup_mode: MessagingSetupMode;
            senior_phone: string | null;
            status: MessagingOnboardingStatus;
            verified_at: string | null;
            updated_at: string;
          }>();

        if (!row) {
          const now = new Date().toISOString();
          const id = crypto.randomUUID();
          await db
            .prepare(
              `INSERT INTO messaging_onboarding (id, senior_id, setup_mode, senior_phone, status, verified_at, updated_at)
               VALUES (?, ?, 'self', ?, 'not_started', NULL, ?)`
            )
            .bind(id, ctx.user!.id, ctx.user!.phone, now)
            .run();
          row = {
            id,
            senior_id: ctx.user!.id,
            setup_mode: 'self',
            senior_phone: ctx.user!.phone,
            status: 'not_started',
            verified_at: null,
            updated_at: now,
          };
        }

        return jsonResponse({
          configured: msgConfig.configured,
          messagingNumber: msgConfig.number,
          configError: msgConfig.error,
          source: msgConfig.source,
          onboarding: row,
          cliAvailable: false,
        });
      },
      { roles: ['senior'] }
    )
  );

  router.put(
    '/api/messaging/onboarding',
    withAuth(
      async (ctx) => {
        const body = await readJsonBody<{
          setupMode?: MessagingSetupMode;
          seniorPhone?: string;
          status?: MessagingOnboardingStatus;
        }>(ctx.request);

        const allowedUserStatuses: MessagingOnboardingStatus[] = [
          'not_started',
          'instructions_viewed',
          'ready_to_send',
          'user_confirmed',
        ];
        if (body.status === 'backend_verified') {
          return jsonResponse(
            {
              error:
                'Backend verification can only be completed when the messaging backend receives HELLO from the senior phone.',
            },
            403
          );
        }

        const db = ctx.env.DB;
        const msgConfig = await getMessagingConfigStatus(db, ctx.env);
        if (body.status === 'user_confirmed' && !msgConfig.configured) {
          return jsonResponse(
            {
              error: msgConfig.error || 'BUDDY_MESSAGING_NUMBER is not configured yet.',
              code: 'MESSAGING_NUMBER_MISSING',
            },
            503
          );
        }

        let normalizedPhone: string | null | undefined;
        if (body.seniorPhone !== undefined) {
          const trimmedPhone = body.seniorPhone.trim();
          if (!trimmedPhone) {
            normalizedPhone = null;
          } else {
            const phoneCheck = normalizePhoneWithCountryCode(trimmedPhone);
            if (!phoneCheck.valid) {
              return jsonResponse({ error: phoneCheck.error }, 400);
            }
            normalizedPhone = phoneCheck.e164;
          }
        }

        const existing = await db
          .prepare(`SELECT * FROM messaging_onboarding WHERE senior_id = ?`)
          .bind(ctx.user!.id)
          .first<{
            id: string;
            setup_mode: MessagingSetupMode;
            senior_phone: string | null;
            status: MessagingOnboardingStatus;
            verified_at: string | null;
          }>();

        const nextMode: MessagingSetupMode =
          body.setupMode && ['self', 'caregiver_assisted'].includes(body.setupMode)
            ? body.setupMode
            : existing?.setup_mode || 'self';
        const nextPhone = normalizedPhone !== undefined ? normalizedPhone : existing?.senior_phone || ctx.user!.phone;
        const nextStatus: MessagingOnboardingStatus =
          body.status && allowedUserStatuses.includes(body.status)
            ? body.status
            : existing?.status || 'not_started';

        const now = new Date().toISOString();
        if (existing) {
          await db
            .prepare(
              `UPDATE messaging_onboarding SET setup_mode = ?, senior_phone = ?, status = ?, updated_at = ? WHERE senior_id = ?`
            )
            .bind(nextMode, nextPhone, nextStatus, now, ctx.user!.id)
            .run();
        } else {
          await db
            .prepare(
              `INSERT INTO messaging_onboarding (id, senior_id, setup_mode, senior_phone, status, verified_at, updated_at)
               VALUES (?, ?, ?, ?, ?, NULL, ?)`
            )
            .bind(crypto.randomUUID(), ctx.user!.id, nextMode, nextPhone, nextStatus, now)
            .run();
        }

        await recordAuditLog(db, ctx.user!.id, 'messaging.onboarding_update', 'messaging_onboarding', {
          setupMode: nextMode,
          status: nextStatus,
        });

        const updated = await db
          .prepare(`SELECT * FROM messaging_onboarding WHERE senior_id = ?`)
          .bind(ctx.user!.id)
          .first();
        return jsonResponse({ onboarding: updated });
      },
      { roles: ['senior'] }
    )
  );

  router.post(
    '/api/messaging/onboarding/disconnect',
    withAuth(
      async (ctx) => {
        const db = ctx.env.DB;
        const now = new Date().toISOString();
        await db
          .prepare(
            `UPDATE messaging_onboarding SET status = 'not_started', verified_at = NULL, updated_at = ? WHERE senior_id = ?`
          )
          .bind(now, ctx.user!.id)
          .run();
        await recordAuditLog(db, ctx.user!.id, 'messaging.disconnect', 'messaging_onboarding', {});
        const updated = await db
          .prepare(`SELECT * FROM messaging_onboarding WHERE senior_id = ?`)
          .bind(ctx.user!.id)
          .first();
        return jsonResponse({ onboarding: updated });
      },
      { roles: ['senior'] }
    )
  );

  // Reminders (Senior & Authorized Caregiver)
  router.get(
    '/api/reminders',
    withAuth(async (ctx) => {
      const db = ctx.env.DB;
      if (ctx.user!.role === 'senior') {
        const res = await db
          .prepare(
            `SELECT r.*, u.name as created_by_name FROM reminders r
             JOIN users u ON u.id = r.created_by
             WHERE r.senior_id = ? ORDER BY r.scheduled_for ASC`
          )
          .bind(ctx.user!.id)
          .all();
        return jsonResponse({ reminders: res.results });
      }

      if (ctx.user!.role === 'caregiver') {
        const seniorId = ctx.url.searchParams.get('seniorId') || undefined;
        if (!seniorId) {
          const linksRes = await db
            .prepare(`SELECT * FROM caregiver_links WHERE caregiver_id = ? AND status = 'active'`)
            .bind(ctx.user!.id)
            .all<{ senior_id: string; sharing_level: SharingLevel; permissions_json: string }>();
          const permittedSeniorIds = linksRes.results
            .filter((l) => parsePermissions(l.permissions_json, l.sharing_level).reminder_status)
            .map((l) => l.senior_id);
          if (permittedSeniorIds.length === 0) {
            return jsonResponse({ reminders: [] });
          }
          const placeholders = permittedSeniorIds.map(() => '?').join(',');
          const res = await db
            .prepare(
              `SELECT r.*, u.name as senior_name FROM reminders r
               JOIN users u ON u.id = r.senior_id
               WHERE r.senior_id IN (${placeholders}) ORDER BY r.scheduled_for ASC`
            )
            .bind(...permittedSeniorIds)
            .all();
          return jsonResponse({ reminders: res.results });
        }

        const active = await getActiveCaregiverLink(db, ctx.user!.id, seniorId);
        if (!active || !active.permissions.reminder_status) {
          return jsonResponse({ error: 'Not authorized to view reminders for this senior.' }, 403);
        }
        const res = await db
          .prepare(`SELECT * FROM reminders WHERE senior_id = ? ORDER BY scheduled_for ASC`)
          .bind(seniorId)
          .all();
        return jsonResponse({ reminders: res.results });
      }

      const res = await db.prepare(`SELECT * FROM reminders ORDER BY scheduled_for DESC LIMIT 100`).all();
      return jsonResponse({ reminders: res.results });
    })
  );

  router.post(
    '/api/reminders',
    withAuth(async (ctx) => {
      const body = await readJsonBody<{
        seniorId?: string;
        category?: string;
        title?: string;
        message?: string;
        scheduledFor?: string;
        voiceEnabled?: boolean;
      }>(ctx.request);

      const targetSeniorId = ctx.user!.role === 'senior' ? ctx.user!.id : body.seniorId;
      if (!targetSeniorId || !body.title?.trim() || !body.scheduledFor) {
        return jsonResponse({ error: 'Reminder title, schedule time, and senior target are required.' }, 400);
      }

      const db = ctx.env.DB;
      if (ctx.user!.role === 'caregiver') {
        const active = await getActiveCaregiverLink(db, ctx.user!.id, targetSeniorId);
        if (!active || !active.permissions.reminder_status) {
          return jsonResponse({ error: 'You do not have reminder permission for this senior.' }, 403);
        }
      } else if (ctx.user!.role !== 'senior') {
        return jsonResponse({ error: 'Only seniors or authorized caregivers can create reminders.' }, 403);
      }

      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      await db
        .prepare(
          `INSERT INTO reminders (
            id, senior_id, created_by, category, title, message,
            scheduled_for, voice_enabled, delivery_status, retry_count, last_error, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'scheduled', 0, NULL, ?, ?)`
        )
        .bind(
          id,
          targetSeniorId,
          ctx.user!.id,
          body.category?.trim() || 'custom',
          body.title.trim(),
          body.message?.trim() || body.title.trim(),
          body.scheduledFor,
          body.voiceEnabled === false ? 0 : 1,
          now,
          now
        )
        .run();

      await createNotification(
        db,
        targetSeniorId,
        'reminder',
        `New Reminder: ${body.title.trim()}`,
        `Scheduled for ${new Date(body.scheduledFor).toLocaleString()}`
      );

      const reminder = await db.prepare(`SELECT * FROM reminders WHERE id = ?`).bind(id).first();
      return jsonResponse({ reminder }, 201);
    })
  );

  router.post(
    '/api/reminders/:id/acknowledge',
    withAuth(
      async (ctx) => {
        const db = ctx.env.DB;
        const reminder = await db
          .prepare(`SELECT * FROM reminders WHERE id = ? AND senior_id = ?`)
          .bind(ctx.params.id, ctx.user!.id)
          .first();
        if (!reminder) {
          return jsonResponse({ error: 'Reminder not found.' }, 404);
        }
        const now = new Date().toISOString();
        await db
          .prepare(`UPDATE reminders SET delivery_status = 'acknowledged', updated_at = ? WHERE id = ?`)
          .bind(now, ctx.params.id)
          .run();
        return jsonResponse({ ok: true, delivery_status: 'acknowledged' });
      },
      { roles: ['senior'] }
    )
  );

  router.post(
    '/api/reminders/:id/deliver',
    withAuth(async (ctx) => {
      const body = await readJsonBody<{ simulateFailure?: boolean }>(ctx.request);
      const db = ctx.env.DB;
      const reminder = await db
        .prepare(`SELECT * FROM reminders WHERE id = ?`)
        .bind(ctx.params.id)
        .first<{ id: string; senior_id: string; title: string; message: string; retry_count: number }>();

      if (!reminder) {
        return jsonResponse({ error: 'Reminder not found.' }, 404);
      }

      if (ctx.user!.role === 'caregiver') {
        const active = await getActiveCaregiverLink(db, ctx.user!.id, reminder.senior_id);
        if (!active || !active.permissions.reminder_status) {
          return jsonResponse({ error: 'Forbidden' }, 403);
        }
      } else if (ctx.user!.role === 'senior' && reminder.senior_id !== ctx.user!.id) {
        return jsonResponse({ error: 'Forbidden' }, 403);
      }

      const now = new Date().toISOString();
      if (body.simulateFailure) {
        await db
          .prepare(
            `UPDATE reminders SET delivery_status = 'failed', retry_count = retry_count + 1, last_error = ?, updated_at = ? WHERE id = ?`
          )
          .bind('Delivery channel unavailable. Please retry.', now, reminder.id)
          .run();
        const updated = await db.prepare(`SELECT * FROM reminders WHERE id = ?`).bind(reminder.id).first();
        return jsonResponse({ reminder: updated });
      }

      await db
        .prepare(`UPDATE reminders SET delivery_status = 'sent', last_error = NULL, updated_at = ? WHERE id = ?`)
        .bind(now, reminder.id)
        .run();
      await createNotification(db, reminder.senior_id, 'reminder', `Reminder: ${reminder.title}`, reminder.message);

      const updated = await db.prepare(`SELECT * FROM reminders WHERE id = ?`).bind(reminder.id).first();
      return jsonResponse({ reminder: updated });
    })
  );

  // Caregiver Portal
  router.post(
    '/api/caregiver/link',
    withAuth(
      async (ctx) => {
        const body = await readJsonBody<{ inviteCode?: string }>(ctx.request);
        const cleanCode = body.inviteCode?.trim().toUpperCase();
        if (!cleanCode) {
          return jsonResponse({ error: 'Please enter the family invite code.' }, 400);
        }

        const db = ctx.env.DB;
        const link = await db
          .prepare(`SELECT * FROM caregiver_links WHERE invite_code = ? AND status = 'pending'`)
          .bind(cleanCode)
          .first<{ id: string; senior_id: string; sharing_level: SharingLevel }>();

        if (!link) {
          return jsonResponse({ error: 'Invite code is invalid or has already been used.' }, 404);
        }

        const existingActive = await db
          .prepare(`SELECT id FROM caregiver_links WHERE senior_id = ? AND caregiver_id = ? AND status = 'active'`)
          .bind(link.senior_id, ctx.user!.id)
          .first();
        if (existingActive) {
          return jsonResponse({ error: 'You are already linked to this senior.' }, 409);
        }

        const now = new Date().toISOString();
        await db
          .prepare(`UPDATE caregiver_links SET caregiver_id = ?, status = 'active', updated_at = ? WHERE id = ?`)
          .bind(ctx.user!.id, now, link.id)
          .run();

        await recordPermissionHistory(db, link.senior_id, ctx.user!.id, link.id, 'caregiver.linked', {
          caregiverEmail: ctx.user!.email,
        });
        await createNotification(
          db,
          link.senior_id,
          'family_linked',
          'Family Member Linked',
          `${ctx.user!.name} connected using your invite code.`
        );

        return jsonResponse({ ok: true, linkId: link.id, seniorId: link.senior_id });
      },
      { roles: ['caregiver'] }
    )
  );

  router.get(
    '/api/caregiver/dashboard',
    withAuth(
      async (ctx) => {
        const db = ctx.env.DB;
        const linksRes = await db
          .prepare(
            `SELECT cl.*, u.name as senior_name, u.phone as senior_phone, u.language as senior_language
             FROM caregiver_links cl
             JOIN users u ON u.id = cl.senior_id
             WHERE cl.caregiver_id = ? AND cl.status = 'active'
             ORDER BY cl.updated_at DESC`
          )
          .bind(ctx.user!.id)
          .all<{
            id: string;
            senior_id: string;
            relationship: string;
            sharing_level: SharingLevel;
            permissions_json: string;
            senior_name: string;
            senior_phone: string | null;
            senior_language: SupportedLanguage;
          }>();

        const seniors = await Promise.all(
          linksRes.results.map(async (link) => {
            const perms = parsePermissions(link.permissions_json, link.sharing_level);

            let latestCheckIn: Record<string, unknown> | null = null;
            let wellnessSummary: Record<string, unknown> | null = null;

            if (perms.checkin_status || perms.checkin_responses || perms.wellness_summaries) {
              const recentRes = await db
                .prepare(`SELECT * FROM check_ins WHERE senior_id = ? ORDER BY checkin_date DESC LIMIT 14`)
                .bind(link.senior_id)
                .all<{
                  id: string;
                  checkin_date: string;
                  mood: CheckinMood;
                  medication_taken: string | null;
                  needs_help: number | null;
                  wants_family_call: number | null;
                  feels_safe: number | null;
                  note: string | null;
                  updated_at: string;
                }>();
              const recentCheckins = recentRes.results;

              if (recentCheckins.length > 0 && (perms.checkin_status || perms.checkin_responses)) {
                const latest = recentCheckins[0];
                latestCheckIn = {
                  checkin_date: latest.checkin_date,
                  updated_at: latest.updated_at,
                  completed: true,
                  ...(perms.checkin_responses
                    ? {
                        mood: latest.mood,
                        medication_taken: latest.medication_taken,
                        needs_help: latest.needs_help === null ? null : Boolean(latest.needs_help),
                        wants_family_call: latest.wants_family_call === null ? null : Boolean(latest.wants_family_call),
                        feels_safe: latest.feels_safe === null ? null : Boolean(latest.feels_safe),
                        note: latest.note,
                      }
                    : {}),
                };
              }

              if (perms.wellness_summaries) {
                const last7 = recentCheckins.slice(0, 7);
                const moodCounts = { good: 0, okay: 0, not_good: 0 };
                for (const item of last7) {
                  moodCounts[item.mood]++;
                }
                wellnessSummary = {
                  checkInsLast7Days: last7.length,
                  completionRatePercent: Math.round((last7.length / 7) * 100),
                  moodCounts,
                  history: perms.checkin_responses
                    ? last7.map((c) => ({
                        checkin_date: c.checkin_date,
                        mood: c.mood,
                        medication_taken: c.medication_taken,
                      }))
                    : [],
                };
              }
            }

            const alertsRes = await db
              .prepare(`SELECT * FROM alerts WHERE senior_id = ? ORDER BY created_at DESC LIMIT 30`)
              .bind(link.senior_id)
              .all<{
                id: string;
                type: string;
                severity: AlertSeverity;
                title: string;
                description: string;
                explanation: string;
                recommended_action: string;
                is_read: number;
                status: string;
                created_at: string;
              }>();

            const alerts = alertsRes.results.filter((a) => {
              if (a.type === 'scam_alert') return perms.scam_alerts;
              return perms.safety_alerts;
            });

            const reminders = perms.reminder_status
              ? (await db.prepare(`SELECT * FROM reminders WHERE senior_id = ? ORDER BY scheduled_for ASC`).bind(link.senior_id).all()).results
              : [];

            let activitySummary: Record<string, unknown> | null = null;
            if (perms.activity_summaries) {
              const lessonsRow = await db
                .prepare(`SELECT COUNT(*) as cnt FROM lesson_progress WHERE user_id = ? AND is_completed = 1`)
                .bind(link.senior_id)
                .first<{ cnt: number }>();
              const scamRow = await db
                .prepare(`SELECT COUNT(*) as cnt FROM scam_assessments WHERE user_id = ?`)
                .bind(link.senior_id)
                .first<{ cnt: number }>();
              activitySummary = {
                lessonsCompleted: lessonsRow?.cnt ?? 0,
                totalLessons: LESSONS_CATALOG.length,
                scamChecksCount: scamRow?.cnt ?? 0,
              };
            }

            let aiSummary: Record<string, unknown> | null = null;
            if (perms.ai_summaries) {
              const convRow = await db
                .prepare(`SELECT COUNT(*) as cnt FROM conversations WHERE user_id = ?`)
                .bind(link.senior_id)
                .first<{ cnt: number }>();
              aiSummary = {
                conversationCount: convRow?.cnt ?? 0,
                note: 'Private chat messages remain confidential to the senior.',
              };
            }

            const pendingReqRes = await db
              .prepare(`SELECT * FROM permission_requests WHERE link_id = ? ORDER BY created_at DESC LIMIT 5`)
              .bind(link.id)
              .all();

            return {
              linkId: link.id,
              seniorId: link.senior_id,
              seniorName: link.senior_name,
              seniorLanguage: link.senior_language,
              relationship: link.relationship,
              sharingLevel: link.sharing_level,
              permissions: perms,
              seniorPhone: perms.contact_info ? link.senior_phone : null,
              latestCheckIn,
              wellnessSummary,
              alerts,
              reminders,
              activitySummary,
              aiSummary,
              pendingRequests: pendingReqRes.results,
            };
          })
        );

        return jsonResponse({ seniors });
      },
      { roles: ['caregiver'] }
    )
  );

  router.post(
    '/api/caregiver/alerts/:alertId/status',
    withAuth(
      async (ctx) => {
        const body = await readJsonBody<{ status?: 'reviewed' | 'resolved' }>(ctx.request);
        if (body.status !== 'reviewed' && body.status !== 'resolved') {
          return jsonResponse({ error: 'Status must be reviewed or resolved.' }, 400);
        }

        const db = ctx.env.DB;
        const alert = await db
          .prepare(`SELECT * FROM alerts WHERE id = ?`)
          .bind(ctx.params.alertId)
          .first<{ id: string; senior_id: string; type: string }>();
        if (!alert) {
          return jsonResponse({ error: 'Alert not found.' }, 404);
        }

        const active = await getActiveCaregiverLink(db, ctx.user!.id, alert.senior_id);
        const allowed =
          active &&
          ((alert.type === 'scam_alert' && active.permissions.scam_alerts) ||
            (alert.type !== 'scam_alert' && active.permissions.safety_alerts));

        if (!allowed) {
          return jsonResponse({ error: 'Not authorized to manage this alert.' }, 403);
        }

        const now = new Date().toISOString();
        await db
          .prepare(`UPDATE alerts SET status = ?, is_read = 1, reviewed_by = ?, updated_at = ? WHERE id = ?`)
          .bind(body.status, ctx.user!.id, now, alert.id)
          .run();
        return jsonResponse({ ok: true, status: body.status });
      },
      { roles: ['caregiver'] }
    )
  );

  router.post(
    '/api/caregiver/permission-requests',
    withAuth(
      async (ctx) => {
        const body = await readJsonBody<{
          linkId?: string;
          requestedLevel?: SharingLevel;
          requestedPermissions?: Partial<GranularPermissions>;
          reason?: string;
        }>(ctx.request);

        if (
          !body.linkId ||
          !body.requestedLevel ||
          !['minimal', 'balanced', 'full'].includes(body.requestedLevel) ||
          !body.reason?.trim()
        ) {
          return jsonResponse({ error: 'Link ID, requested sharing level, and reason are required.' }, 400);
        }

        const db = ctx.env.DB;
        const link = await db
          .prepare(`SELECT * FROM caregiver_links WHERE id = ? AND caregiver_id = ? AND status = 'active'`)
          .bind(body.linkId, ctx.user!.id)
          .first<{ id: string; senior_id: string }>();

        if (!link) {
          return jsonResponse({ error: 'Active link to this senior not found.' }, 403);
        }

        const mergedPerms = parsePermissions(
          JSON.stringify({
            ...PERMISSION_PRESETS[body.requestedLevel],
            ...(body.requestedPermissions && typeof body.requestedPermissions === 'object'
              ? body.requestedPermissions
              : {}),
          }),
          body.requestedLevel
        );
        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        await db
          .prepare(
            `INSERT INTO permission_requests (
              id, link_id, senior_id, caregiver_id, requested_level,
              requested_permissions_json, reason, status, reviewed_at, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?)`
          )
          .bind(
            id,
            link.id,
            link.senior_id,
            ctx.user!.id,
            body.requestedLevel,
            JSON.stringify(mergedPerms),
            body.reason.trim(),
            now
          )
          .run();

        await createNotification(
          db,
          link.senior_id,
          'permission_request',
          'Family Sharing Request',
          `${ctx.user!.name} requested ${body.requestedLevel} sharing access: "${body.reason.trim()}"`
        );

        return jsonResponse({ id, status: 'pending' }, 201);
      },
      { roles: ['caregiver'] }
    )
  );

  // Notifications
  router.get(
    '/api/notifications',
    withAuth(async (ctx) => {
      const res = await ctx.env.DB
        .prepare(`SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 30`)
        .bind(ctx.user!.id)
        .all<{
          id: string;
          type: string;
          title: string;
          body: string;
          is_read: number;
          created_at: string;
        }>();

      return jsonResponse({
        notifications: res.results.map((n) => ({ ...n, is_read: Boolean(n.is_read) })),
        unreadCount: res.results.filter((n) => !n.is_read).length,
      });
    })
  );

  router.post(
    '/api/notifications/:id/read',
    withAuth(async (ctx) => {
      await ctx.env.DB
        .prepare(`UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?`)
        .bind(ctx.params.id, ctx.user!.id)
        .run();
      return jsonResponse({ ok: true });
    })
  );

  router.post(
    '/api/notifications/read-all',
    withAuth(async (ctx) => {
      await ctx.env.DB.prepare(`UPDATE notifications SET is_read = 1 WHERE user_id = ?`).bind(ctx.user!.id).run();
      return jsonResponse({ ok: true });
    })
  );

  // Feedback
  router.post(
    '/api/feedback',
    withAuth(async (ctx) => {
      const body = await readJsonBody<{ category?: string; rating?: number; message?: string }>(ctx.request);
      if (!body.message?.trim() || !body.rating || body.rating < 1 || body.rating > 5) {
        return jsonResponse({ error: 'Please provide a rating (1-5) and feedback message.' }, 400);
      }
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      await ctx.env.DB
        .prepare(`INSERT INTO feedback (id, user_id, category, rating, message, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
        .bind(id, ctx.user!.id, body.category?.trim() || 'general', Math.round(body.rating), body.message.trim().slice(0, 1000), now)
        .run();
      return jsonResponse({ id, created_at: now }, 201);
    })
  );

  router.get(
    '/api/feedback',
    withAuth(async (ctx) => {
      const db = ctx.env.DB;
      if (ctx.user!.role === 'admin') {
        const res = await db
          .prepare(
            `SELECT f.*, u.name as user_name, u.role as user_role FROM feedback f
             JOIN users u ON u.id = f.user_id ORDER BY f.created_at DESC LIMIT 50`
          )
          .all();
        return jsonResponse({ feedback: res.results });
      }
      const res = await db
        .prepare(`SELECT * FROM feedback WHERE user_id = ? ORDER BY created_at DESC LIMIT 20`)
        .bind(ctx.user!.id)
        .all();
      return jsonResponse({ feedback: res.results });
    })
  );

  // Admin Portal
  router.get(
    '/api/admin/overview',
    withAuth(
      async (ctx) => {
        const db = ctx.env.DB;
        const count = async (sql: string) => ((await db.prepare(sql).first<{ cnt: number }>())?.cnt ?? 0);
        const [
          totalUsers,
          seniors,
          caregivers,
          admins,
          totalCheckIns,
          openAlerts,
          scamAssessments,
          lessonsCompleted,
          feedbackCount,
          messaging,
        ] = await Promise.all([
          count(`SELECT COUNT(*) as cnt FROM users`),
          count(`SELECT COUNT(*) as cnt FROM users WHERE role = 'senior'`),
          count(`SELECT COUNT(*) as cnt FROM users WHERE role = 'caregiver'`),
          count(`SELECT COUNT(*) as cnt FROM users WHERE role = 'admin'`),
          count(`SELECT COUNT(*) as cnt FROM check_ins`),
          count(`SELECT COUNT(*) as cnt FROM alerts WHERE status != 'resolved'`),
          count(`SELECT COUNT(*) as cnt FROM scam_assessments`),
          count(`SELECT COUNT(*) as cnt FROM lesson_progress WHERE is_completed = 1`),
          count(`SELECT COUNT(*) as cnt FROM feedback`),
          getMessagingConfigStatus(db, ctx.env),
        ]);

        return jsonResponse({
          stats: {
            totalUsers,
            seniors,
            caregivers,
            admins,
            totalCheckIns,
            openAlerts,
            scamAssessments,
            lessonsCompleted,
            feedbackCount,
          },
          ai: getAiStatus(ctx.env),
          messaging,
          database: {
            engine: 'd1',
            durable: true,
            mode: 'cloudflare_d1',
            warning: null,
          },
        });
      },
      { roles: ['admin'] }
    )
  );

  router.get(
    '/api/admin/users',
    withAuth(
      async (ctx) => {
        const res = await ctx.env.DB
          .prepare(`SELECT id, email, name, phone, role, language, is_active, created_at FROM users ORDER BY created_at DESC`)
          .all<{
            id: string;
            email: string;
            name: string;
            phone: string | null;
            role: UserRole;
            language: SupportedLanguage;
            is_active: number;
            created_at: string;
          }>();
        return jsonResponse({ users: res.results.map((u) => ({ ...u, is_active: Boolean(u.is_active) })) });
      },
      { roles: ['admin'] }
    )
  );

  router.patch(
    '/api/admin/users/:id',
    withAuth(
      async (ctx) => {
        const targetId = ctx.params.id;
        const body = await readJsonBody<{ isActive?: boolean; role?: UserRole }>(ctx.request);

        if (targetId === ctx.user!.id && body.isActive === false) {
          return jsonResponse({ error: 'You cannot deactivate your own active administrator account.' }, 400);
        }

        const db = ctx.env.DB;
        const existing = await db
          .prepare(`SELECT id, role, is_active FROM users WHERE id = ?`)
          .bind(targetId)
          .first<{ id: string; role: UserRole; is_active: number }>();
        if (!existing) {
          return jsonResponse({ error: 'User not found.' }, 404);
        }

        const nextActive = typeof body.isActive === 'boolean' ? (body.isActive ? 1 : 0) : existing.is_active;
        const nextRole: UserRole =
          body.role && ['senior', 'caregiver', 'admin'].includes(body.role) ? body.role : existing.role;
        const now = new Date().toISOString();

        const stmts = [
          db
            .prepare(`UPDATE users SET is_active = ?, role = ?, updated_at = ? WHERE id = ?`)
            .bind(nextActive, nextRole, now, targetId),
        ];
        if (!nextActive) {
          stmts.push(db.prepare(`DELETE FROM sessions WHERE user_id = ?`).bind(targetId));
        }
        await db.batch(stmts);

        await recordAuditLog(db, ctx.user!.id, 'admin.user_update', 'users', {
          targetId,
          isActive: Boolean(nextActive),
          role: nextRole,
        });
        return jsonResponse({ ok: true, id: targetId, is_active: Boolean(nextActive), role: nextRole });
      },
      { roles: ['admin'] }
    )
  );

  router.put(
    '/api/admin/messaging-config',
    withAuth(
      async (ctx) => {
        const body = await readJsonBody<{ messagingNumber?: string }>(ctx.request);
        const clean = body.messagingNumber?.trim() || '';
        let normalizedValue = '';
        if (clean) {
          const phoneCheck = normalizePhoneWithCountryCode(clean);
          if (!phoneCheck.valid) {
            return jsonResponse({ error: phoneCheck.error }, 400);
          }
          normalizedValue = phoneCheck.e164;
        }

        const db = ctx.env.DB;
        const now = new Date().toISOString();
        if (normalizedValue) {
          await db
            .prepare(
              `INSERT INTO system_config (key, value, updated_at) VALUES ('buddy_messaging_number', ?, ?)
               ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
            )
            .bind(normalizedValue, now)
            .run();
        } else {
          await db.prepare(`DELETE FROM system_config WHERE key = 'buddy_messaging_number'`).run();
        }
        await recordAuditLog(db, ctx.user!.id, 'admin.messaging_config', 'system_config', {
          configured: Boolean(normalizedValue),
        });
        const current = await getMessagingConfigStatus(db, ctx.env);
        return jsonResponse({
          ...current,
          envOverride: Boolean(getRawEnvMessagingNumber(ctx.env)),
        });
      },
      { roles: ['admin'] }
    )
  );

  router.get(
    '/api/admin/audit-logs',
    withAuth(
      async (ctx) => {
        const res = await ctx.env.DB
          .prepare(
            `SELECT a.*, u.email as actor_email FROM audit_logs a
             LEFT JOIN users u ON u.id = a.user_id ORDER BY a.created_at DESC LIMIT 40`
          )
          .all();
        return jsonResponse({ logs: res.results });
      },
      { roles: ['admin'] }
    )
  );

  return router;
}

export async function handleWorkerRequest(
  request: Request,
  env: WorkerEnv,
  execCtx?: ExecutionContext,
  router: WorkerRouter = createWorkerRouter()
): Promise<Response> {
  const url = new URL(request.url);

  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
    return router.handle(request, env, execCtx);
  }

  if (env.ASSETS) {
    return env.ASSETS.fetch(request as unknown as Parameters<typeof env.ASSETS.fetch>[0]) as unknown as Promise<Response>;
  }

  return jsonResponse({ error: 'Not found.' }, 404);
}
