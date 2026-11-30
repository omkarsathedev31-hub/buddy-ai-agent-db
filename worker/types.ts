import type { D1Database, ExecutionContext, Fetcher } from '@cloudflare/workers-types';
import type { PublicUser } from '../shared/types.ts';

export interface WorkerEnv {
  DB: D1Database;
  ASSETS?: Fetcher;
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  GOOGLE_GEMINI_BASE_URL?: string;
  ADMIN_PASSCODE?: string;
  BUDDY_MESSAGING_NUMBER?: string;
  ALLOWED_ORIGINS?: string;
  APP_URL?: string;
  ENVIRONMENT?: string;
}

export interface RequestContext {
  request: Request;
  env: WorkerEnv;
  ctx?: ExecutionContext;
  url: URL;
  params: Record<string, string>;
  user?: PublicUser;
  sessionTokenHash?: string;
}
