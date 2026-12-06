import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';

dotenv.config();

/**
 * Redacts sensitive environment values from log/error strings.
 * @param {string} input
 * @returns {string}
 */
export function redactSecrets(input) {
  let out = String(input ?? '');
  const secretKeys = [
    'PROXY_URL',
    'AVITO_PROXY_URL',
    'LLM_API_KEY',
    'TG_BOT_TOKEN',
    'TG_CHAT_ID',
    'COOKIES_HH',
    'COOKIES_AVITO',
    'COOKIES_RABOTA',
  ];

  for (const key of secretKeys) {
    const val = process.env[key];
    if (val && val.length >= 4) {
      out = out.split(val).join(`[REDACTED:${key}]`);
    }
  }

  // Also scrub any URL credentials like http://user:pass@host:port
  out = out.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^:@\s]+):([^@\s]+)@/g, '$1[REDACTED]@');
  // Scrub Telegram bot token pattern
  out = out.replace(/bot\d{6,}:[A-Za-z0-9_-]{20,}/g, 'bot[REDACTED]');

  return out;
}

/**
 * Parses and validates PROXY_URL for Playwright.
 * Throws immediately if missing or malformed so the runner IP is never exposed.
 * @param {string | undefined} rawUrl
 * @returns {{ server: string, username?: string, password?: string }}
 */
function parseProxyConfig(rawUrl) {
  if (!rawUrl || !rawUrl.trim()) {
    throw new Error('PROXY_URL environment variable is required. Aborting to prevent direct IP exposure.');
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('PROXY_URL is not a valid URL. Aborting to prevent direct IP exposure.');
  }

  if (!['http:', 'https:', 'socks5:'].includes(parsed.protocol)) {
    throw new Error('PROXY_URL protocol must be http, https, or socks5.');
  }

  if (!parsed.hostname || !parsed.port) {
    throw new Error('PROXY_URL must explicitly include hostname and port.');
  }

  const proxy = {
    server: `${parsed.protocol}//${parsed.hostname}:${parsed.port}`,
  };

  if (parsed.username) {
    proxy.username = decodeURIComponent(parsed.username);
  }
  if (parsed.password) {
    proxy.password = decodeURIComponent(parsed.password);
  }

  return proxy;
}

/**
 * Parses cookie JSON from an environment variable.
 * Supports both cookie arrays and Playwright storageState objects.
 * @param {string} envName
 * @returns {Array<object>}
 */
function parseCookiesEnv(envName) {
  const raw = process.env[envName];
  if (!raw || !raw.trim()) {
    return [];
  }

  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed;
    }
    if (parsed && Array.isArray(parsed.cookies)) {
      return parsed.cookies;
    }
    console.warn(`[config] ${envName} must be a JSON array of cookies; continuing without cookies.`);
    return [];
  } catch {
    console.warn(`[config] Failed to parse ${envName} as JSON; continuing without cookies.`);
    return [];
  }
}

/**
 * Loads job selection criteria from criteria.md in the repository root.
 * @returns {string}
 */
function loadCriteria() {
  const criteriaPath = path.resolve(process.cwd(), 'criteria.md');
  if (!fs.existsSync(criteriaPath)) {
    throw new Error('criteria.md not found in repository root.');
  }
  return fs.readFileSync(criteriaPath, 'utf8').trim();
}

/**
 * Loads and validates runtime configuration from environment variables.
 */
export function loadConfig() {
  const proxy = parseProxyConfig(process.env.PROXY_URL);
  const rawAvitoProxy = (process.env.AVITO_PROXY_URL || '').trim();
  const avitoProxy = rawAvitoProxy ? parseProxyConfig(rawAvitoProxy) : null;
  const criteria = loadCriteria();

  const maxJobsRaw = Number.parseInt(process.env.MAX_JOBS_PER_SOURCE || '12', 10);
  const maxJobsPerSource = Number.isFinite(maxJobsRaw) && maxJobsRaw > 0 ? Math.min(maxJobsRaw, 25) : 8;

  const dryRun = String(process.env.DRY_RUN || 'false').toLowerCase() === 'true';

  return {
    proxy,
    avitoProxy,
    criteria,
    maxJobsPerSource,
    dryRun,
    cookies: {
      hh: parseCookiesEnv('COOKIES_HH'),
      avito: parseCookiesEnv('COOKIES_AVITO'),
      rabota: parseCookiesEnv('COOKIES_RABOTA'),
    },
    llm: {
      baseUrl: (process.env.LLM_BASE_URL || '').trim(),
      apiKey: (process.env.LLM_API_KEY || '').trim(),
      model: (process.env.LLM_MODEL || '').trim(),
    },
    telegram: {
      botToken: (process.env.TG_BOT_TOKEN || '').trim(),
      chatId: (process.env.TG_CHAT_ID || '').trim(),
    },
  };
}
