import type { ExecutionContext } from '@cloudflare/workers-types';
import { createWorkerRouter, handleWorkerRequest } from './app.ts';
import type { WorkerEnv } from './types.ts';

const router = createWorkerRouter();

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
    return handleWorkerRequest(request, env, ctx, router);
  },
};
