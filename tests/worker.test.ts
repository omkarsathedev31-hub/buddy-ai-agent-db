import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { D1Database, D1PreparedStatement, D1Result, Fetcher } from '@cloudflare/workers-types';
import { hashPassword as nodeHashPassword } from '../server/auth.ts';
import { createWorkerRouter, handleWorkerRequest } from '../worker/app.ts';
import type { WorkerEnv } from '../worker/types.ts';

/**
 * Lightweight in-memory Cloudflare D1 adapter backed by Node SQLite so tests
 * exercise the real SQL statements, D1 async `.first()/.all()/.run()/.batch()`,
 * and both SQL migration files (`0001_initial.sql`, `0002_complete_schema_and_indexes.sql`).
 */
function createTestD1Database(): { db: D1Database; raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = ON;');

  const makeStmt = (sql: string, boundValues: unknown[] = []): D1PreparedStatement => {
    const stmt: D1PreparedStatement = {
      bind(...values: unknown[]) {
        return makeStmt(sql, values);
      },
      async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
        const compiled = raw.prepare(sql);
        const row = compiled.get(...(boundValues as never[])) as Record<string, unknown> | undefined;
        if (!row) return null;
        if (colName) {
          return (colName in row ? (row[colName] as T) : null);
        }
        return row as T;
      },
      async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        const compiled = raw.prepare(sql);
        const info = compiled.run(...(boundValues as never[]));
        return {
          results: [],
          success: true,
          meta: {
            duration: 0,
            size_after: 0,
            rows_read: 0,
            rows_written: Number(info.changes ?? 0),
            last_row_id: Number(info.lastInsertRowid ?? 0),
            changed_db: Number(info.changes ?? 0) > 0,
            changes: Number(info.changes ?? 0),
          },
        } as unknown as D1Result<T>;
      },
      async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        const compiled = raw.prepare(sql);
        const rows = compiled.all(...(boundValues as never[])) as T[];
        return {
          results: rows,
          success: true,
          meta: {
            duration: 0,
            size_after: 0,
            rows_read: rows.length,
            rows_written: 0,
            last_row_id: 0,
            changed_db: false,
            changes: 0,
          },
        } as unknown as D1Result<T>;
      },
      raw: (async (options?: { columnNames?: boolean }) => {
        const compiled = raw.prepare(sql);
        const rows = compiled.all(...(boundValues as never[])) as Record<string, unknown>[];
        if (options?.columnNames) {
          const cols = rows.length > 0 ? Object.keys(rows[0]) : [];
          return [cols, ...rows.map((r) => Object.values(r))];
        }
        return rows.map((r) => Object.values(r));
      }) as D1PreparedStatement['raw'],
    };
    return stmt;
  };

  const db: D1Database = {
    prepare(sql: string) {
      return makeStmt(sql);
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      raw.exec('BEGIN');
      try {
        const out: D1Result<T>[] = [];
        for (const s of statements) {
          out.push(await s.run<T>());
        }
        raw.exec('COMMIT');
        return out;
      } catch (err) {
        raw.exec('ROLLBACK');
        throw err;
      }
    },
    async exec(query: string) {
      raw.exec(query);
      return { count: 1, duration: 0 };
    },
    async dump() {
      return new ArrayBuffer(0);
    },
    withSession() {
      return db as unknown as ReturnType<D1Database['withSession']>;
    },
  } as unknown as D1Database;

  return { db, raw };
}

function createMockAssets(): Fetcher {
  return {
    async fetch(input: RequestInfo | URL) {
      const reqUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      return new Response(`<!doctype html><html><body>SPA:${new URL(reqUrl).pathname}</body></html>`, {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    },
  } as unknown as Fetcher;
}

function applyMigrations(raw: DatabaseSync) {
  const m1 = fs.readFileSync(path.resolve(process.cwd(), 'migrations/0001_initial.sql'), 'utf8');
  const m2 = fs.readFileSync(path.resolve(process.cwd(), 'migrations/0002_complete_schema_and_indexes.sql'), 'utf8');
  raw.exec(m1);
  raw.exec(m2);
}

async function startMockGeminiServer() {
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const urlPath = (req.url || '/').split('?')[0];
      const apiKey = req.headers['x-goog-api-key'];
      const bodyRaw = Buffer.concat(chunks).toString('utf8');
      const body = bodyRaw ? (JSON.parse(bodyRaw) as Record<string, any>) : {};

      if (apiKey === 'AIzaSyGoodWorkerTestKey1234567890123456') {
        if (urlPath === '/v1beta/models') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ models: [{ name: 'models/gemini-4-hydrogen' }] }));
          return;
        }
        if (req.method === 'GET' && urlPath.startsWith('/v1beta/models/')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              name: urlPath.replace('/v1beta/', ''),
              supportedGenerationMethods: ['generateContent'],
            })
          );
          return;
        }
        if (urlPath.endsWith(':generateContent')) {
          const contents = Array.isArray(body.contents) ? body.contents : [];
          const lastText = String(contents.at(-1)?.parts?.[0]?.text ?? '');
          const isScamCheck = lastText.includes('Analyze this');
          const textPayload = isScamCheck
            ? JSON.stringify({
                riskLevel: 'RED',
                explanation: 'This looks like a phishing message asking for secret banking verification.',
                indicators: ['Urgent KYC threat', 'Requests OTP'],
                recommendedActions: ['Never share your OTP', 'Call your bank directly'],
              })
            : JSON.stringify({
                reply: `WORKER_ANSWER[turns=${contents.length}] ${lastText}`,
                suggestions: ['What should I check next?', 'Can you read that again?'],
              });

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              candidates: [{ finishReason: 'STOP', content: { parts: [{ text: textPayload }] } }],
            })
          );
          return;
        }
      }

      if (apiKey === 'AIzaSyQuotaWorkerTestKey123456789012345') {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              code: 429,
              message: 'Quota exceeded for GenerateRequestsPerDayPerProjectPerModel',
              status: 'RESOURCE_EXHAUSTED',
              details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaMetric: 'requests_per_day' }] }],
            },
          })
        );
        return;
      }

      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            code: 400,
            message: 'API key not valid. Please pass a valid API key.',
            status: 'INVALID_ARGUMENT',
            details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' }],
          },
        })
      );
    });
  });

  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  assert(addr && typeof addr === 'object');
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

async function callWorker(
  env: WorkerEnv,
  router: ReturnType<typeof createWorkerRouter>,
  urlPath: string,
  options: {
    method?: string;
    body?: unknown;
    rawBody?: string;
    cookie?: string;
    bearer?: string;
    headers?: Record<string, string>;
    origin?: string;
  } = {}
) {
  const headers = new Headers(options.headers ?? {});
  if (!headers.has('X-Requested-With')) {
    headers.set('X-Requested-With', 'BuddyElderAI');
  }
  if (options.cookie) headers.set('Cookie', options.cookie);
  if (options.bearer) headers.set('Authorization', `Bearer ${options.bearer}`);
  if (options.origin) headers.set('Origin', options.origin);

  let body: string | undefined;
  if (options.rawBody !== undefined) {
    body = options.rawBody;
    if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  } else if (options.body !== undefined) {
    body = JSON.stringify(options.body);
    headers.set('Content-Type', 'application/json');
  }

  const req = new Request(`https://buddy-elder-ai.example.workers.dev${urlPath}`, {
    method: options.method ?? 'GET',
    headers,
    body,
  });

  const res = await handleWorkerRequest(req, env, undefined, router);
  const text = await res.text();
  const setCookie = res.headers.get('set-cookie');
  const cookiePair = setCookie ? setCookie.split(';')[0] : undefined;
  let json: Record<string, any> | null = null;
  try {
    json = JSON.parse(text) as Record<string, any>;
  } catch {
    json = null;
  }
  return { res, status: res.status, text, json, setCookie, cookie: cookiePair };
}

test('Cloudflare D1 migrations are idempotent and preserve existing user records', () => {
  const { raw } = createTestD1Database();
  const m1 = fs.readFileSync(path.resolve(process.cwd(), 'migrations/0001_initial.sql'), 'utf8');
  const m2 = fs.readFileSync(path.resolve(process.cwd(), 'migrations/0002_complete_schema_and_indexes.sql'), 'utf8');

  raw.exec(m1);

  const now = new Date().toISOString();
  const existingHash = nodeHashPassword('LegacyPass123!');
  raw
    .prepare(
      `INSERT INTO users (id, email, name, phone, role, password_hash, language, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
    )
    .run('legacy-user-1', 'legacy@example.com', 'Legacy Senior', '+919999999999', 'senior', existingHash, 'en', now, now);

  // Applying 0002 migration over existing data must succeed and keep existing rows intact
  raw.exec(m2);
  raw.exec(m2);

  const user = raw.prepare(`SELECT id, email, password_hash FROM users WHERE id = ?`).get('legacy-user-1') as {
    id: string;
    email: string;
    password_hash: string;
  };
  assert.equal(user.email, 'legacy@example.com');
  assert.equal(user.password_hash, existingHash);

  const tables = raw
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
    .all() as Array<{ name: string }>;
  const tableSet = new Set(tables.map((t) => t.name));
  for (const required of [
    'users',
    'sessions',
    'password_resets',
    'system_config',
    'user_settings',
    'emergency_contacts',
    'caregiver_links',
    'permission_requests',
    'permission_history',
    'conversations',
    'messages',
    'check_ins',
    'scam_assessments',
    'lesson_progress',
    'alerts',
    'reminders',
    'notifications',
    'messaging_onboarding',
    'feedback',
    'audit_logs',
  ]) {
    assert.ok(tableSet.has(required), `Missing required D1 table: ${required}`);
  }
  raw.close();
});

test('Cloudflare Worker handles full auth lifecycle, legacy scrypt hashes, RBAC, D1 persistence, CORS, and SPA/API routing', async () => {
  const { db, raw } = createTestD1Database();
  applyMigrations(raw);

  // Pre-seed an existing account using the Node server's scrypt password hash format
  const now = new Date().toISOString();
  const legacyHash = nodeHashPassword('OriginalPassword99!');
  await db
    .prepare(
      `INSERT INTO users (id, email, name, phone, role, password_hash, language, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
    )
    .bind('seed-senior-1', 'seed-senior@example.com', 'Seeded Elder', '+919811112222', 'senior', legacyHash, 'hi', now, now)
    .run();

  const router = createWorkerRouter();
  const env: WorkerEnv = {
    DB: db,
    ASSETS: createMockAssets(),
    ENVIRONMENT: 'production',
    APP_URL: 'https://buddy-elder-ai.example.workers.dev',
    ALLOWED_ORIGINS: 'https://trusted-client.example.com',
    ADMIN_PASSCODE: 'Adm1n-Worker-Pass!',
  };

  try {
    // 1. Health endpoint reports Cloudflare Worker runtime + D1 binding & missing-binding diagnostics
    const missingDbHealth = await callWorker({ ...env, DB: undefined as never }, router, '/api/health');
    assert.equal(missingDbHealth.status, 503);
    assert.equal(missingDbHealth.json?.ok, false);
    assert.equal(missingDbHealth.json?.worker, true);
    assert.equal(missingDbHealth.json?.database?.bound, false);

    const health = await callWorker(env, router, '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.json?.ok, true);
    assert.equal(health.json?.worker, true);
    assert.equal(health.json?.runtime, 'cloudflare-workers');
    assert.equal(health.json?.database?.engine, 'd1');
    assert.equal(health.json?.database?.binding, 'DB');
    assert.equal(health.json?.database?.bound, true);
    assert.ok(Number(health.json?.database?.tableCount) >= 20);
    assert.equal(health.json?.database?.mode, 'cloudflare_d1');
    assert.equal(health.json?.ai?.configured, false);

    // 2. Non-API paths delegate cleanly to ASSETS; unknown /api/* returns JSON 404 (never SPA HTML)
    const spaRes = await callWorker(env, router, '/dashboard');
    assert.equal(spaRes.status, 200);
    assert.ok(spaRes.text.includes('<!doctype html>'));

    const api404 = await callWorker(env, router, '/api/does-not-exist');
    assert.equal(api404.status, 404);
    assert.equal(api404.json?.code, 'NOT_FOUND');

    const apiRoot404 = await callWorker(env, router, '/api');
    assert.equal(apiRoot404.status, 404);
    assert.equal(apiRoot404.json?.code, 'NOT_FOUND');

    // 3. CORS & OPTIONS preflight + CSRF protection
    const preflight = await callWorker(env, router, '/api/health', {
      method: 'OPTIONS',
      origin: 'https://trusted-client.example.com',
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.res.headers.get('access-control-allow-origin'), 'https://trusted-client.example.com');
    assert.equal(preflight.res.headers.get('access-control-allow-credentials'), 'true');

    const untrustedGet = await callWorker(env, router, '/api/health', {
      origin: 'https://evil.example.net',
    });
    assert.equal(untrustedGet.status, 200);
    assert.equal(untrustedGet.res.headers.get('access-control-allow-origin'), null);

    const badJson = await callWorker(env, router, '/api/auth/login', {
      method: 'POST',
      rawBody: '{broken-json',
    });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.json?.code, 'INVALID_JSON');

    // Missing CSRF header on POST is blocked
    const noCsrfReq = new Request('https://buddy-elder-ai.example.workers.dev/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'a@b.com', password: 'password123' }),
    });
    const noCsrfRes = await handleWorkerRequest(noCsrfReq, env, undefined, router);
    assert.equal(noCsrfRes.status, 403);

    // 4. Existing pre-seeded Node scrypt account logs in seamlessly
    const seedLogin = await callWorker(env, router, '/api/auth/login', {
      method: 'POST',
      body: { email: 'seed-senior@example.com', password: 'OriginalPassword99!' },
    });
    assert.equal(seedLogin.status, 200);
    assert.equal(seedLogin.json?.user?.id, 'seed-senior-1');
    assert.equal(seedLogin.json?.user?.language, 'hi');
    assert.ok(seedLogin.setCookie?.includes('HttpOnly'));
    assert.ok(seedLogin.setCookie?.includes('Secure'));
    assert.ok(seedLogin.setCookie?.includes('SameSite=None'));

    // 5. Senior registration + duplicate email rejection
    const regSenior = await callWorker(env, router, '/api/auth/register', {
      method: 'POST',
      body: {
        name: 'Meera Patel',
        email: 'meera@example.com',
        phone: '+919822223333',
        password: 'SeniorPassWord1',
        role: 'senior',
        language: 'en',
      },
    });
    assert.equal(regSenior.status, 201);
    assert.equal(regSenior.json?.user?.role, 'senior');
    const seniorCookie = regSenior.cookie!;
    const seniorToken = String(regSenior.json?.token);
    assert.ok(seniorCookie && seniorToken);

    const dupEmail = await callWorker(env, router, '/api/auth/register', {
      method: 'POST',
      body: {
        name: 'Duplicate',
        email: 'MEERA@example.com',
        password: 'SeniorPassWord1',
        role: 'senior',
      },
    });
    assert.equal(dupEmail.status, 409);

    // 6. Session restoration via cookie AND Bearer token, plus logout & expired session handling
    const sessionViaCookie = await callWorker(env, router, '/api/auth/session', { cookie: seniorCookie });
    assert.equal(sessionViaCookie.status, 200);
    assert.equal(sessionViaCookie.json?.authenticated, true);
    assert.equal(sessionViaCookie.json?.user?.email, 'meera@example.com');

    const sessionViaBearer = await callWorker(env, router, '/api/auth/session', { bearer: seniorToken });
    assert.equal(sessionViaBearer.status, 200);
    assert.equal(sessionViaBearer.json?.authenticated, true);

    const logoutRes = await callWorker(env, router, '/api/auth/logout', { method: 'POST', cookie: seniorCookie });
    assert.equal(logoutRes.status, 200);
    assert.ok(logoutRes.setCookie?.includes('Max-Age=0'));

    const afterLogout = await callWorker(env, router, '/api/auth/session', { cookie: seniorCookie });
    assert.equal(afterLogout.json?.authenticated, false);

    // Re-login and test invalid password + expired session rejection
    const badLogin = await callWorker(env, router, '/api/auth/login', {
      method: 'POST',
      body: { email: 'meera@example.com', password: 'WrongPassword!' },
    });
    assert.equal(badLogin.status, 401);

    const relogin = await callWorker(env, router, '/api/auth/login', {
      method: 'POST',
      body: { email: 'meera@example.com', password: 'SeniorPassWord1' },
    });
    assert.equal(relogin.status, 200);
    const activeSeniorCookie = relogin.cookie!;

    // Test expired session row cleanup
    const expLogin = await callWorker(env, router, '/api/auth/login', {
      method: 'POST',
      body: { email: 'meera@example.com', password: 'SeniorPassWord1' },
    });
    const expCookie = expLogin.cookie!;
    await db
      .prepare(`UPDATE sessions SET expires_at = ? WHERE user_id = ? AND id = (SELECT id FROM sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1)`)
      .bind('2020-01-01T00:00:00.000Z', regSenior.json?.user?.id, regSenior.json?.user?.id)
      .run();
    const expiredCheck = await callWorker(env, router, '/api/settings', { cookie: expCookie });
    assert.equal(expiredCheck.status, 401);

    // 7. Password reset flow: production omits devResetCode; development returns code; reset invalidates old password & sessions
    const forgotProd = await callWorker(env, router, '/api/auth/forgot-password', {
      method: 'POST',
      body: { email: 'meera@example.com' },
    });
    assert.equal(forgotProd.status, 200);
    assert.equal(forgotProd.json?.devResetCode, undefined);

    env.ENVIRONMENT = 'development';
    const forgot = await callWorker(env, router, '/api/auth/forgot-password', {
      method: 'POST',
      body: { email: 'meera@example.com' },
    });
    env.ENVIRONMENT = 'production';
    assert.equal(forgot.status, 200);
    const resetCode = String(forgot.json?.devResetCode);
    assert.match(resetCode, /^\d{6}$/);

    const reset = await callWorker(env, router, '/api/auth/reset-password', {
      method: 'POST',
      body: { email: 'meera@example.com', code: resetCode, newPassword: 'NewSeniorPassword2' },
    });
    assert.equal(reset.status, 200);

    // Old activeSeniorCookie was wiped by reset-password
    assert.equal((await callWorker(env, router, '/api/settings', { cookie: activeSeniorCookie })).status, 401);
    assert.equal(
      (await callWorker(env, router, '/api/auth/login', { method: 'POST', body: { email: 'meera@example.com', password: 'SeniorPassWord1' } })).status,
      401
    );
    const loginNewPass = await callWorker(env, router, '/api/auth/login', {
      method: 'POST',
      body: { email: 'meera@example.com', password: 'NewSeniorPassword2' },
    });
    assert.equal(loginNewPass.status, 200);
    const freshSeniorCookie = loginNewPass.cookie!;

    // 8. Caregiver registration, invite, link, permissions, check-in alerts, reminders
    const regCaregiver = await callWorker(env, router, '/api/auth/register', {
      method: 'POST',
      body: {
        name: 'Rohan Patel',
        email: 'rohan@example.com',
        phone: '+919833334444',
        password: 'CaregiverPass1',
        role: 'caregiver',
        language: 'en',
      },
    });
    assert.equal(regCaregiver.status, 201);
    const caregiverCookie = regCaregiver.cookie!;

    // RBAC check: senior & caregiver cannot hit admin endpoints
    assert.equal((await callWorker(env, router, '/api/admin/users', { cookie: freshSeniorCookie })).status, 403);
    assert.equal((await callWorker(env, router, '/api/admin/users', { cookie: caregiverCookie })).status, 403);
    assert.equal((await callWorker(env, router, '/api/admin/users')).status, 401);

    // Invite & link
    const invite = await callWorker(env, router, '/api/permissions/invite', {
      method: 'POST',
      cookie: freshSeniorCookie,
      body: { relationship: 'Son', sharingLevel: 'balanced' },
    });
    assert.equal(invite.status, 201);
    const inviteCode = String(invite.json?.inviteCode);

    const linked = await callWorker(env, router, '/api/caregiver/link', {
      method: 'POST',
      cookie: caregiverCookie,
      body: { inviteCode },
    });
    assert.equal(linked.status, 200);

    // Senior submits daily check-in requesting help -> triggers alert visible to caregiver
    const checkin = await callWorker(env, router, '/api/checkins', {
      method: 'POST',
      cookie: freshSeniorCookie,
      body: {
        mood: 'not_good',
        medicationTaken: 'skipped',
        needsHelp: true,
        wantsFamilyCall: true,
        feelsSafe: false,
        note: 'Need help with phone audio',
      },
    });
    assert.equal(checkin.status, 201);

    const cgDash = await callWorker(env, router, '/api/caregiver/dashboard', { cookie: caregiverCookie });
    assert.equal(cgDash.status, 200);
    assert.equal(cgDash.json?.seniors?.length, 1);
    assert.ok((cgDash.json?.seniors?.[0]?.alerts ?? []).length >= 1);

    // Lessons & Reminders
    const lessons = await callWorker(env, router, '/api/lessons', { cookie: freshSeniorCookie });
    assert.equal(lessons.status, 200);
    assert.ok(Array.isArray(lessons.json?.lessons) && lessons.json.lessons.length > 0);
    const lessonId = String(lessons.json.lessons[0].id);

    const prog = await callWorker(env, router, `/api/lessons/${lessonId}/progress`, {
      method: 'PUT',
      cookie: freshSeniorCookie,
      body: { completedSteps: [1], lastStep: 1, isCompleted: false },
    });
    assert.equal(prog.status, 200);

    const rem = await callWorker(env, router, '/api/reminders', {
      method: 'POST',
      cookie: freshSeniorCookie,
      body: {
        category: 'medicine',
        title: 'Evening Medicine',
        message: 'Take blood pressure tablet',
        scheduledFor: new Date(Date.now() + 3600_000).toISOString(),
      },
    });
    assert.equal(rem.status, 201);
    const remId = String(rem.json?.reminder?.id);

    const ack = await callWorker(env, router, `/api/reminders/${remId}/acknowledge`, {
      method: 'POST',
      cookie: freshSeniorCookie,
    });
    assert.equal(ack.status, 200);

    // 9. Admin authentication & messaging configuration
    const adminLogin = await callWorker(env, router, '/api/auth/admin/login', {
      method: 'POST',
      body: { passcode: 'Adm1n-Worker-Pass!' },
    });
    assert.equal(adminLogin.status, 200);
    const adminCookie = adminLogin.cookie!;

    const adminUsers = await callWorker(env, router, '/api/admin/users', { cookie: adminCookie });
    assert.equal(adminUsers.status, 200);
    assert.ok((adminUsers.json?.users ?? []).length >= 3);

    const msgCfg = await callWorker(env, router, '/api/admin/messaging-config', {
      method: 'PUT',
      cookie: adminCookie,
      body: { messagingNumber: '+919800001234' },
    });
    assert.equal(msgCfg.status, 200);
    assert.equal(msgCfg.json?.number, '+919800001234');
  } finally {
    raw.close();
  }
});

test('Cloudflare Worker Gemini AI chat, scam fallback, diagnostics, and error classification never leak secrets', async () => {
  const mockGemini = await startMockGeminiServer();
  const { db, raw } = createTestD1Database();
  applyMigrations(raw);
  const router = createWorkerRouter();

  const env: WorkerEnv = {
    DB: db,
    ASSETS: createMockAssets(),
    ENVIRONMENT: 'production',
    GOOGLE_GEMINI_BASE_URL: mockGemini.baseUrl,
    GEMINI_MODEL: 'gemini-4-hydrogen',
    ADMIN_PASSCODE: 'AdminGeminiPass99!',
  };

  try {
    const reg = await callWorker(env, router, '/api/auth/register', {
      method: 'POST',
      body: {
        name: 'AI Senior',
        email: 'ai-senior@example.com',
        phone: '+919877776666',
        password: 'Password123!',
        role: 'senior',
        language: 'en',
      },
    });
    assert.equal(reg.status, 201);
    const seniorCookie = reg.cookie!;

    const conv = await callWorker(env, router, '/api/ai/conversations', {
      method: 'POST',
      cookie: seniorCookie,
      body: { title: 'Phone Help' },
    });
    assert.equal(conv.status, 201);
    const convId = String(conv.json?.conversation?.id);

    // 1. Missing GEMINI_API_KEY yields structured 503 while auth/scam-offline still works
    const noKeyChat = await callWorker(env, router, `/api/ai/conversations/${convId}/messages`, {
      method: 'POST',
      cookie: seniorCookie,
      body: { message: 'How do I connect Wi-Fi?' },
    });
    assert.equal(noKeyChat.status, 503);
    assert.equal(noKeyChat.json?.code, 'MISSING_API_KEY');

    const offlineScam = await callWorker(env, router, '/api/scam/analyze', {
      method: 'POST',
      cookie: seniorCookie,
      body: { content: 'Urgent! Share OTP now or your KYC will be blocked.', inputType: 'message', language: 'en' },
    });
    assert.equal(offlineScam.status, 200);
    assert.equal(offlineScam.json?.riskLevel, 'RED');
    assert.equal(offlineScam.json?.source, 'heuristic_offline');

    // 2. Valid GEMINI_API_KEY executes multi-turn AI chat and persists turns in D1
    env.GEMINI_API_KEY = 'AIzaSyGoodWorkerTestKey1234567890123456';
    const turn1 = await callWorker(env, router, `/api/ai/conversations/${convId}/messages`, {
      method: 'POST',
      cookie: seniorCookie,
      body: { message: 'How do I turn up volume?' },
    });
    assert.equal(turn1.status, 200);
    assert.match(String(turn1.json?.response), /^WORKER_ANSWER\[turns=1\] How do I turn up volume\?/);

    const turn2 = await callWorker(env, router, `/api/ai/conversations/${convId}/messages`, {
      method: 'POST',
      cookie: seniorCookie,
      body: { message: 'And how do I mute it?' },
    });
    assert.equal(turn2.status, 200);
    assert.match(String(turn2.json?.response), /^WORKER_ANSWER\[turns=3\] And how do I mute it\?/);

    const historyRes = await callWorker(env, router, `/api/ai/conversations/${convId}/messages`, { cookie: seniorCookie });
    assert.equal(historyRes.status, 200);
    assert.equal(historyRes.json?.messages?.length, 4);

    // 3. Invalid key reports 502 AI_AUTH_ERROR & triggers scam heuristic_fallback without leaking key
    env.GEMINI_API_KEY = 'AIzaSyBadWorkerTestKey00000000000000000';
    const badKeyChat = await callWorker(env, router, `/api/ai/conversations/${convId}/messages`, {
      method: 'POST',
      cookie: seniorCookie,
      body: { message: 'Hello?' },
    });
    assert.equal(badKeyChat.status, 502);
    assert.equal(badKeyChat.json?.code, 'AI_AUTH_ERROR');
    assert.ok(!badKeyChat.text.includes('AIzaSy'));

    const fallbackScam = await callWorker(env, router, '/api/scam/analyze', {
      method: 'POST',
      cookie: seniorCookie,
      body: { content: 'Click this link immediately for bank KYC update and OTP', inputType: 'message', language: 'en' },
    });
    assert.equal(fallbackScam.status, 200);
    assert.equal(fallbackScam.json?.source, 'heuristic_fallback');

    // 4. Daily quota exhaustion returns 429 AI_QUOTA_EXHAUSTED
    env.GEMINI_API_KEY = 'AIzaSyQuotaWorkerTestKey123456789012345';
    const quotaChat = await callWorker(env, router, `/api/ai/conversations/${convId}/messages`, {
      method: 'POST',
      cookie: seniorCookie,
      body: { message: 'Hello?' },
    });
    assert.equal(quotaChat.status, 429);
    assert.equal(quotaChat.json?.code, 'AI_QUOTA_EXHAUSTED');
    assert.equal(quotaChat.json?.quotaExhausted, true);

    // 5. Admin Gemini diagnostics runs cleanly across all 5 steps
    env.GEMINI_API_KEY = 'AIzaSyGoodWorkerTestKey1234567890123456';
    const adminLogin = await callWorker(env, router, '/api/auth/admin/login', {
      method: 'POST',
      body: { passcode: 'AdminGeminiPass99!' },
    });
    assert.equal(adminLogin.status, 200);
    const diag = await callWorker(env, router, '/api/ai/diagnose', { cookie: adminLogin.cookie });
    assert.equal(diag.status, 200);
    assert.equal(diag.json?.success, true);
    assert.equal(diag.json?.report?.ok, true);
    assert.equal(diag.json?.report?.steps?.length, 5);
    assert.ok(!diag.text.includes('AIzaSy'));
  } finally {
    await mockGemini.close();
    raw.close();
  }
});

test('Frontend apiRequest classifies HTTP 405 Method Not Allowed from misrouted static hosting clearly', async () => {
  const { apiRequest, ApiError } = await import('../src/lib/api.ts');
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () =>
      new Response('Method Not Allowed', {
        status: 405,
        headers: { 'Content-Type': 'text/plain' },
      })) as typeof fetch;

    await assert.rejects(
      () => apiRequest('/api/auth/login', { method: 'POST', body: { email: 'a@b.com', password: 'secret' } }),
      (err: unknown) =>
        err instanceof ApiError &&
        err.status === 405 &&
        err.code === 'METHOD_NOT_ALLOWED' &&
        err.message.includes('Cloudflare Worker')
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Frontend apiRequest defaults to same-origin /api and prevents duplicate /api/api paths', async () => {
  const { resolveApiBase, normalizeApiPath, apiRequest } = await import('../src/lib/api.ts');
  assert.deepEqual(resolveApiBase(undefined), { baseUrl: '' });
  assert.deepEqual(resolveApiBase('/api'), { baseUrl: '' });
  assert.deepEqual(resolveApiBase('/api/'), { baseUrl: '' });
  assert.deepEqual(resolveApiBase('/'), { baseUrl: '' });
  assert.equal(normalizeApiPath('/api/auth/register'), '/api/auth/register');
  assert.equal(normalizeApiPath('/api/api/auth/register'), '/api/auth/register');
  assert.equal(normalizeApiPath('auth/login'), '/api/auth/login');
  assert.equal(normalizeApiPath('/auth/login'), '/api/auth/login');

  const requestedUrls: string[] = [];
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requestedUrls.push(String(input));
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    await apiRequest('/api/api/health');
    await apiRequest('auth/session');
    assert.deepEqual(requestedUrls, ['/api/health', '/api/auth/session']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
