import type { ExecutionContext } from '@cloudflare/workers-types';
import { isProductionRuntime } from './env.ts';
import type { RequestContext, WorkerEnv } from './types.ts';

export type RouteHandler = (ctx: RequestContext) => Promise<Response> | Response;

interface CompiledRoute {
  method: string;
  segments: string[];
  handler: RouteHandler;
}

export class JsonBodyError extends Error {
  status: number;
  code: string;

  constructor(message: string, status = 400, code = 'INVALID_JSON') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function jsonResponse(
  data: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {}
): Response {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    ...extraHeaders,
  });
  return new Response(JSON.stringify(data), { status, headers });
}

export async function readJsonBody<T = Record<string, unknown>>(request: Request, maxBytes = 1_048_576): Promise<T> {
  const contentLength = request.headers.get('content-length');
  if (contentLength) {
    const len = Number(contentLength);
    if (Number.isFinite(len) && len > maxBytes) {
      throw new JsonBodyError('Request body exceeds 1MB limit.', 413, 'PAYLOAD_TOO_LARGE');
    }
  }
  const text = await request.text();
  if (text.length > maxBytes) {
    throw new JsonBodyError('Request body exceeds 1MB limit.', 413, 'PAYLOAD_TOO_LARGE');
  }
  if (!text.trim()) {
    return {} as T;
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new JsonBodyError('Request body must be a JSON object.', 400, 'INVALID_JSON');
    }
    return parsed as T;
  } catch (err) {
    if (err instanceof JsonBodyError) throw err;
    throw new JsonBodyError('Invalid JSON request body.', 400, 'INVALID_JSON');
  }
}

export function createRateLimiter(
  windowMs: number,
  maxRequests: number,
  options: { limiterName?: string; keyByUser?: boolean } = {}
) {
  const hits = new Map<string, number[]>();
  const limiterName = options.limiterName ?? 'api_limiter';
  const keyByUser = options.keyByUser ?? false;

  return (ctx: RequestContext): Response | null => {
    const ip =
      ctx.request.headers.get('cf-connecting-ip') ||
      ctx.request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
      'unknown';
    const userId = keyByUser ? ctx.user?.id : undefined;
    const bucketKey = userId ? `user:${userId}` : `ip:${ip}`;
    const now = Date.now();

    if (hits.size > 1000) {
      for (const [key, timestamps] of hits.entries()) {
        const active = timestamps.filter((ts) => now - ts < windowMs);
        if (active.length === 0) hits.delete(key);
        else hits.set(key, active);
      }
    }

    const list = (hits.get(bucketKey) ?? []).filter((ts) => now - ts < windowMs);
    if (list.length >= maxRequests) {
      const oldestTs = list[0] ?? now;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldestTs + windowMs - now) / 1000));
      console.warn('[Buddy Rate Limit]', {
        rateLimitSource: 'worker_limiter',
        limiter: limiterName,
        httpStatus: 429,
        retryAfter: retryAfterSeconds,
        endpoint: ctx.url.pathname,
        timestamp: new Date(now).toISOString(),
      });
      return jsonResponse(
        {
          success: false,
          code: 'BACKEND_RATE_LIMIT',
          rateLimitSource: 'worker_limiter',
          retryAfterSeconds,
          error: {
            code: 'BACKEND_RATE_LIMIT',
            message: `Buddy is helping many people right now. Please wait ${retryAfterSeconds} seconds before trying again.`,
            retryAfterSeconds,
            rateLimitSource: 'worker_limiter',
          },
        },
        429,
        { 'Retry-After': String(retryAfterSeconds) }
      );
    }

    list.push(now);
    hits.set(bucketKey, list);
    return null;
  };
}

function buildCorsHeaders(request: Request, env: WorkerEnv): Record<string, string> {
  const headers: Record<string, string> = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
  };

  const origin = request.headers.get('origin');
  if (!origin) return headers;

  const configuredOrigins = new Set<string>();
  const appUrl = env.APP_URL?.trim();
  if (appUrl) {
    try {
      configuredOrigins.add(new URL(appUrl).origin);
    } catch {
      // ignore malformed APP_URL
    }
  }

  if (!isProductionRuntime(env, request)) {
    for (const devOrigin of [
      'http://localhost:3000',
      'http://127.0.0.1:3000',
      'http://localhost:5173',
      'http://127.0.0.1:5173',
      'http://localhost:4173',
      'http://127.0.0.1:4173',
      'http://localhost:8787',
      'http://127.0.0.1:8787',
    ]) {
      configuredOrigins.add(devOrigin);
    }
  }

  const extra = env.ALLOWED_ORIGINS?.split(',') ?? [];
  for (const item of extra) {
    const clean = item.trim();
    if (clean) {
      try {
        configuredOrigins.add(new URL(clean).origin);
      } catch {
        // ignore malformed origin entry
      }
    }
  }

  const host =
    request.headers.get('x-forwarded-host') ||
    request.headers.get('host') ||
    (() => {
      try {
        return new URL(request.url).host;
      } catch {
        return '';
      }
    })();

  let isSameHost = false;
  if (host) {
    try {
      isSameHost = new URL(origin).host === host;
    } catch {
      isSameHost = false;
    }
  }

  if (isSameHost || configuredOrigins.has(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Vary'] = 'Origin';
    headers['Access-Control-Allow-Credentials'] = 'true';
    headers['Access-Control-Allow-Methods'] = 'GET, POST, PUT, PATCH, DELETE, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type, Authorization, X-Requested-With';
  }

  return headers;
}

function applySecurityAndCors(response: Response, corsHeaders: Record<string, string>): Response {
  const newHeaders = new Headers(response.headers);
  for (const [k, v] of Object.entries(corsHeaders)) {
    if (!newHeaders.has(k)) {
      newHeaders.set(k, v);
    }
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: newHeaders,
  });
}

export class WorkerRouter {
  private routes: CompiledRoute[] = [];
  private preHandlers: Array<(ctx: RequestContext) => Promise<Response | null> | Response | null> = [];

  use(fn: (ctx: RequestContext) => Promise<Response | null> | Response | null): void {
    this.preHandlers.push(fn);
  }

  private add(method: string, path: string, handler: RouteHandler): void {
    const normalized = path.replace(/\/+$/, '') || '/';
    const segments = normalized === '/' ? [] : normalized.slice(1).split('/');
    this.routes.push({ method: method.toUpperCase(), segments, handler });
  }

  get(path: string, handler: RouteHandler): void {
    this.add('GET', path, handler);
  }

  post(path: string, handler: RouteHandler): void {
    this.add('POST', path, handler);
  }

  put(path: string, handler: RouteHandler): void {
    this.add('PUT', path, handler);
  }

  patch(path: string, handler: RouteHandler): void {
    this.add('PATCH', path, handler);
  }

  delete(path: string, handler: RouteHandler): void {
    this.add('DELETE', path, handler);
  }

  async handle(request: Request, env: WorkerEnv, execCtx?: ExecutionContext): Promise<Response> {
    const corsHeaders = buildCorsHeaders(request, env);

    if (request.method.toUpperCase() === 'OPTIONS') {
      return applySecurityAndCors(new Response(null, { status: 204 }), corsHeaders);
    }

    const url = new URL(request.url);
    const normalizedPath = url.pathname.replace(/\/+$/, '') || '/';
    const reqSegments = normalizedPath === '/' ? [] : normalizedPath.slice(1).split('/');
    const method = request.method.toUpperCase();

    const ctx: RequestContext = {
      request,
      env,
      ctx: execCtx,
      url,
      params: {},
    };

    try {
      for (const pre of this.preHandlers) {
        const res = await pre(ctx);
        if (res) {
          return applySecurityAndCors(res, corsHeaders);
        }
      }

      for (const route of this.routes) {
        if (route.method !== method) continue;
        if (route.segments.length !== reqSegments.length) continue;

        const params: Record<string, string> = {};
        let matched = true;
        for (let i = 0; i < route.segments.length; i++) {
          const pattern = route.segments[i];
          const actual = reqSegments[i];
          if (pattern.startsWith(':')) {
            try {
              params[pattern.slice(1)] = decodeURIComponent(actual);
            } catch {
              params[pattern.slice(1)] = actual;
            }
          } else if (pattern !== actual) {
            matched = false;
            break;
          }
        }

        if (matched) {
          ctx.params = params;
          const res = await route.handler(ctx);
          return applySecurityAndCors(res, corsHeaders);
        }
      }

      return applySecurityAndCors(
        jsonResponse(
          {
            success: false,
            code: 'NOT_FOUND',
            error: 'API endpoint not found.',
          },
          404
        ),
        corsHeaders
      );
    } catch (err) {
      if (err instanceof JsonBodyError) {
        return applySecurityAndCors(
          jsonResponse(
            {
              success: false,
              code: err.code,
              error: err.message,
            },
            err.status
          ),
          corsHeaders
        );
      }

      const message = err instanceof Error ? err.message : 'Internal server error.';
      console.error('[Buddy Elder AI Worker Error]', err);
      return applySecurityAndCors(
        jsonResponse(
          {
            success: false,
            code: 'SERVER_ERROR',
            error: isProductionRuntime(env, request) ? 'Unexpected server error.' : message,
          },
          500
        ),
        corsHeaders
      );
    }
  }
}
