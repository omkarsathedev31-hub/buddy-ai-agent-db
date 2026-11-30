import {
  buildBuddyChatRestBody,
  classifyGeminiError,
  geminiFetchJson,
  getConfiguredGeminiModel,
  redactSecrets,
  requireValidGeminiKey,
  type AiServiceErrorCode,
} from './ai.ts';
import { getGeminiKeyInfo } from './env.ts';
import type { WorkerEnv } from './types.ts';

export type DiagnosticCategory = 'ok' | 'skipped' | AiServiceErrorCode;

export interface DiagnosticStep {
  id: 'config' | 'auth' | 'model' | 'generate' | 'chat_request';
  label: string;
  ok: boolean;
  category: DiagnosticCategory;
  httpStatus?: number;
  reason?: string;
  message: string;
}

export interface GeminiDiagnosticReport {
  ok: boolean;
  verdict: string;
  model: string;
  sdkVersion: string | null;
  key: {
    configured: boolean;
    source: string;
    length: number;
    looksLikeStandardKey: boolean;
    formatIssue: string | null;
    fingerprint?: string | null;
  };
  env: { directory: string; filesRead: string[]; overridden: string[]; conflicts: string[] };
  steps: DiagnosticStep[];
}

function withTimeout<T>(fn: () => Promise<T>, ms = 20000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    fn(),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('ETIMEDOUT: diagnostic step timed out')), ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export async function runGeminiDiagnostics(
  env: WorkerEnv,
  options: { includeFingerprint?: boolean } = {}
): Promise<GeminiDiagnosticReport> {
  const model = getConfiguredGeminiModel(env);
  const keyInfo = getGeminiKeyInfo(env);
  const steps: DiagnosticStep[] = [];

  const report = (): GeminiDiagnosticReport => {
    const failed = steps.find((s) => !s.ok && s.category !== 'skipped');
    return {
      ok: !failed && steps.length > 0,
      verdict: failed ? `${failed.label}: ${failed.message}` : 'Gemini key, model and chat request all work.',
      model,
      sdkVersion: 'workers-fetch-v1beta',
      key: {
        configured: keyInfo.configured,
        source: keyInfo.source,
        length: keyInfo.length,
        looksLikeStandardKey: keyInfo.looksLikeStandardKey,
        formatIssue: keyInfo.formatIssue,
        ...(options.includeFingerprint ? { fingerprint: keyInfo.fingerprint } : {}),
      },
      env: {
        directory: 'cloudflare-worker',
        filesRead: ['worker-secrets'],
        overridden: [],
        conflicts: [],
      },
      steps,
    };
  };

  const skip = (id: DiagnosticStep['id'], label: string, why: string) =>
    steps.push({ id, label, ok: false, category: 'skipped', message: `Skipped: ${why}` });

  if (!keyInfo.configured) {
    steps.push({
      id: 'config',
      label: 'Configuration',
      ok: false,
      category: 'MISSING_API_KEY',
      message: 'GEMINI_API_KEY is missing or still a placeholder in Cloudflare Worker secrets.',
    });
    skip('auth', 'Authentication', 'no key configured');
    skip('model', 'Model availability', 'no key configured');
    skip('generate', 'Minimal generation', 'no key configured');
    skip('chat_request', 'Chat request shape', 'no key configured');
    return report();
  }

  steps.push({
    id: 'config',
    label: 'Configuration',
    ok: !keyInfo.formatIssue,
    category: keyInfo.formatIssue ? 'AI_CONFIG_ERROR' : 'ok',
    message: keyInfo.formatIssue ?? `Key loaded from Cloudflare Worker secret (${keyInfo.length} characters).`,
  });
  if (keyInfo.formatIssue) {
    skip('auth', 'Authentication', 'key format problem');
    skip('model', 'Model availability', 'key format problem');
    skip('generate', 'Minimal generation', 'key format problem');
    skip('chat_request', 'Chat request shape', 'key format problem');
    return report();
  }

  const apiKey = requireValidGeminiKey(env);

  const runStep = async (
    id: DiagnosticStep['id'],
    label: string,
    okMessage: string,
    fn: () => Promise<string | void>
  ): Promise<boolean> => {
    try {
      const extra = await withTimeout(fn);
      steps.push({ id, label, ok: true, category: 'ok', message: (extra as string) || okMessage });
      return true;
    } catch (err) {
      const c = classifyGeminiError(err, model, 0, env);
      steps.push({
        id,
        label,
        ok: false,
        category: c.code,
        httpStatus: c.upstreamStatus,
        reason: c.geminiErrorCode,
        message: redactSecrets(c.message, env),
      });
      return false;
    }
  };

  const authOk = await runStep('auth', 'Authentication', 'Google accepted the key and the API is reachable.', async () => {
    await geminiFetchJson(env, apiKey, '/v1beta/models?pageSize=1');
  });
  if (!authOk) {
    skip('model', 'Model availability', 'authentication failed');
    skip('generate', 'Minimal generation', 'authentication failed');
    skip('chat_request', 'Chat request shape', 'authentication failed');
    return report();
  }

  await runStep('model', 'Model availability', `Model "${model}" exists for this key.`, async () => {
    const info = await geminiFetchJson<{ supportedActions?: string[]; supportedGenerationMethods?: string[] }>(
      env,
      apiKey,
      `/v1beta/models/${encodeURIComponent(model)}`
    );
    const actions = info.supportedActions ?? info.supportedGenerationMethods;
    if (Array.isArray(actions) && actions.length > 0 && !actions.includes('generateContent')) {
      throw new Error(`models/${model} is not supported for generateContent`);
    }
  });

  const genOk = await runStep('generate', 'Minimal generation', 'A tiny test prompt was answered.', async () => {
    await geminiFetchJson(env, apiKey, `/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      body: {
        contents: [{ role: 'user', parts: [{ text: 'Reply with the single word: ok' }] }],
        generationConfig: { maxOutputTokens: 32 },
      },
    });
  });
  if (!genOk) {
    skip('chat_request', 'Chat request shape', 'minimal generation failed');
    return report();
  }

  await runStep('chat_request', 'Chat request shape', 'The chat request settings are accepted by this model.', async () => {
    await geminiFetchJson(env, apiKey, `/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      body: buildBuddyChatRestBody('You are a friendly assistant.', [
        { role: 'user', parts: [{ text: 'Say hello in one short sentence.' }] },
      ]),
    });
  });

  return report();
}
