import crypto from 'node:crypto';
import type { WorkerEnv } from './types.ts';

const PLACEHOLDER_VALUES = new Set([
  'MY_GEMINI_API_KEY',
  'MY_APP_URL',
  'your-gemini-api-key',
  'your-strong-admin-passcode',
  'your-messaging-number-with-country-code',
  '+<country_code><number>',
  'change-me',
]);

export function isPlaceholderValue(value: string | undefined | null): boolean {
  if (!value) return true;
  const trimmed = value.trim();
  if (!trimmed) return true;
  return PLACEHOLDER_VALUES.has(trimmed);
}

export function normalizeApiKey(raw: string | undefined | null): string {
  if (!raw) return '';
  let value = raw.replace(/[\u200B-\u200D\u2060\uFEFF]/g, '').trim();
  const quotes = '"\'`\u201C\u201D\u2018\u2019';
  for (let i = 0; i < 3; i++) {
    const before = value;
    if (value.length >= 2 && quotes.includes(value[0]) && quotes.includes(value[value.length - 1])) {
      value = value.slice(1, -1).trim();
    }
    value = value.replace(/^(?:export\s+)?GEMINI_API_KEY\s*=\s*/i, '').trim();
    value = value.replace(/^Bearer\s+/i, '').trim();
    if (value === before) break;
  }
  return value;
}

export function getGeminiApiKey(env: WorkerEnv): string | null {
  const raw = env.GEMINI_API_KEY;
  if (isPlaceholderValue(raw)) return null;
  const normalized = normalizeApiKey(raw);
  if (!normalized || isPlaceholderValue(normalized)) return null;
  return normalized;
}

export interface GeminiKeyInfo {
  configured: boolean;
  source: 'worker_secret' | 'none';
  length: number;
  formatIssue: string | null;
  looksLikeStandardKey: boolean;
  fingerprint: string | null;
}

export function getGeminiKeyInfo(env: WorkerEnv): GeminiKeyInfo {
  const key = getGeminiApiKey(env);
  if (!key) {
    return {
      configured: false,
      source: 'none',
      length: 0,
      formatIssue: null,
      looksLikeStandardKey: false,
      fingerprint: null,
    };
  }

  let formatIssue: string | null = null;
  if (/\s/.test(key)) {
    formatIssue = 'GEMINI_API_KEY contains whitespace or a line break in the middle of the value.';
  } else if (/[^\x21-\x7E]/.test(key)) {
    formatIssue = 'GEMINI_API_KEY contains non-ASCII or non-printable characters.';
  } else if (key.length < 20) {
    formatIssue = 'GEMINI_API_KEY is unusually short; it may have been truncated when pasted.';
  }

  return {
    configured: true,
    source: 'worker_secret',
    length: key.length,
    formatIssue,
    looksLikeStandardKey: /^(?:AIza[0-9A-Za-z_-]{35}|AQ\.[0-9A-Za-z_.-]{20,})$/.test(key),
    fingerprint: crypto.createHash('sha256').update(key).digest('hex').slice(0, 8),
  };
}

export function getAdminPasscode(env: WorkerEnv): string | null {
  const raw = env.ADMIN_PASSCODE;
  if (isPlaceholderValue(raw)) return null;
  return raw!.trim();
}

export function getRawEnvMessagingNumber(env: WorkerEnv): string | null {
  const raw = env.BUDDY_MESSAGING_NUMBER;
  if (isPlaceholderValue(raw)) return null;
  return raw!.trim();
}

export function normalizePhoneWithCountryCode(
  raw: string
): { valid: true; e164: string } | { valid: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: false, error: 'Phone number cannot be empty.' };
  }

  const collapsed = trimmed.replace(/[\s().-]+/g, '');
  if (!collapsed.startsWith('+')) {
    return {
      valid: false,
      error: 'Phone number must include a country code starting with "+" (8 to 15 digits).',
    };
  }

  const digits = collapsed.slice(1);
  if (!/^[1-9]\d{7,14}$/.test(digits)) {
    return {
      valid: false,
      error: 'Phone number must start with "+" followed by country code and 8 to 15 digits total.',
    };
  }

  return { valid: true, e164: `+${digits}` };
}

export function isProductionRuntime(env: WorkerEnv, request?: Request): boolean {
  const envVal = env.ENVIRONMENT?.trim().toLowerCase();
  if (envVal === 'production') return true;
  if (envVal === 'development' || envVal === 'test' || envVal === 'local') return false;
  if (request) {
    try {
      const host = new URL(request.url).hostname;
      if (host === 'localhost' || host === '127.0.0.1' || host === '::1') {
        return false;
      }
      return true;
    } catch {
      return true;
    }
  }
  return true;
}
