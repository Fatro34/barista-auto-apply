import { firefox } from 'playwright';
import { chromium } from 'playwright-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';

chromium.use(StealthPlugin());

/**
 * Builds a desktop Chrome User-Agent matching the launched Playwright Chromium major version.
 * @param {import('playwright').Browser} browser
 * @returns {string}
 */
function buildMatchedUserAgent(browser) {
  const version = typeof browser?.version === 'function' ? String(browser.version() || '') : '';
  const major = version.split('.')[0] || '134';
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

/**
 * Normalizes exported browser cookies (EditThisCookie / Cookie-Editor / Playwright)
 * into Playwright-compatible cookie objects.
 * @param {Array<object>} rawCookies
 * @returns {Array<object>}
 */
export function normalizeCookies(rawCookies) {
  if (!Array.isArray(rawCookies) || rawCookies.length === 0) {
    return [];
  }

  const normalized = [];

  for (const item of rawCookies) {
    if (!item || typeof item !== 'object' || !item.name || typeof item.value !== 'string') {
      continue;
    }

    const domain = item.domain ? String(item.domain) : undefined;
    const url = item.url ? String(item.url) : undefined;
    if (!domain && !url) {
      continue;
    }

    // Explicitly retain only Playwright-supported fields (strips Firefox fields like
    // firstPartyDomain, partitionKey, storeId, hostOnly, session).
    const cookie = {
      name: String(item.name),
      value: item.value,
      path: item.path ? String(item.path) : '/',
      httpOnly: Boolean(item.httpOnly),
      secure: Boolean(item.secure),
    };

    if (url) {
      cookie.url = url;
    } else {
      cookie.domain = domain;
    }

    const rawExpires = item.expires ?? item.expirationDate;
    if (typeof rawExpires === 'number' && Number.isFinite(rawExpires) && rawExpires > 0) {
      cookie.expires = Math.floor(rawExpires);
    }

    const rawSameSite = typeof item.sameSite === 'string' ? item.sameSite.trim().toLowerCase() : '';
    if (rawSameSite === 'strict') {
      cookie.sameSite = 'Strict';
    } else if (rawSameSite === 'lax') {
      cookie.sameSite = 'Lax';
    } else if (rawSameSite === 'none' || rawSameSite === 'no_restriction') {
      cookie.sameSite = 'None';
      cookie.secure = true;
    }
    // null or empty sameSite is omitted intentionally

    normalized.push(cookie);
  }

  return normalized;
}

/**
 * Launches stealth Chromium strictly routed through the configured proxy.
 * @param {{ server: string, username?: string, password?: string }} proxy
 */
export async function launchProxyBrowser(proxy) {
  if (!proxy || !proxy.server) {
    throw new Error('Proxy configuration is mandatory before launching browser.');
  }

  return chromium.launch({
    headless: true,
    proxy,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-blink-features=AutomationControlled',
      '--disable-webrtc-encryption',
      '--enforce-webrtc-ip-permission-check',
      '--webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    ],
  });
}

/**
 * Creates a localized RU browser context with optional session cookies and per-context proxy override.
 * @param {import('playwright').Browser} browser
 * @param {Array<object>} cookies
 * @param {{ server: string, username?: string, password?: string } | null} [proxyOverride]
 */
export async function createStealthContext(browser, cookies = [], proxyOverride = null) {
  const userAgent = buildMatchedUserAgent(browser);
  const contextOptions = {
    locale: 'ru-RU',
    timezoneId: 'Europe/Moscow',
    viewport: { width: 1366, height: 768 },
    deviceScaleFactor: 1,
    hasTouch: false,
    userAgent,
    extraHTTPHeaders: {
      'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7',
    },
  };

  if (proxyOverride && proxyOverride.server) {
    contextOptions.proxy = proxyOverride;
  }

  const context = await browser.newContext(contextOptions);

  // Prevent WebRTC IP leaks and align JS navigator.language/languages with ru-RU locale
  await context.addInitScript(() => {
    try {
      Object.defineProperty(window, 'RTCPeerConnection', { value: undefined, configurable: true });
      Object.defineProperty(window, 'webkitRTCPeerConnection', { value: undefined, configurable: true });
      Object.defineProperty(navigator, 'language', { get: () => 'ru-RU', configurable: true });
      Object.defineProperty(navigator, 'languages', { get: () => ['ru-RU', 'ru', 'en-US', 'en'], configurable: true });
    } catch {
      // Ignore if non-configurable
    }
  });

  const cleanCookies = normalizeCookies(cookies);
  if (cleanCookies.length > 0) {
    try {
      await context.addCookies(cleanCookies);
    } catch {
      let applied = 0;
      for (const cookie of cleanCookies) {
        try {
          await context.addCookies([cookie]);
          applied += 1;
        } catch {
          // Skip invalid individual cookie without logging cookie contents
        }
      }
      console.warn(`[browser] Loaded ${applied}/${cleanCookies.length} cookies after individual fallback.`);
    }
  }

  return context;
}

/**
 * Launches Playwright Firefox strictly routed through the configured proxy
 * (matches Firefox TLS JA3/HTTP2 fingerprint for Firefox-exported cookies).
 * @param {{ server: string, username?: string, password?: string }} proxy
 */
export async function launchFirefoxProxyBrowser(proxy) {
  if (!proxy || !proxy.server) {
    throw new Error('Proxy configuration is mandatory before launching Firefox.');
  }

  return firefox.launch({
    headless: true,
    proxy,
    firefoxUserPrefs: {
      'media.peerconnection.enabled': false,
      'dom.webdriver.enabled': false,
    },
  });
}

/**
 * Creates a localized RU Firefox browser context with normalized cookies.
 * @param {import('playwright').Browser} ffBrowser
 * @param {Array<object>} cookies
 */
export async function createFirefoxStealthContext(ffBrowser, cookies = []) {
  const context = await ffBrowser.newContext({
    locale: 'ru-RU',
    timezoneId: 'Europe/Moscow',
    viewport: { width: 1366, height: 768 },
    extraHTTPHeaders: {
      'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7',
    },
  });

  const cleanCookies = normalizeCookies(cookies);
  if (cleanCookies.length > 0) {
    try {
      await context.addCookies(cleanCookies);
    } catch {
      let applied = 0;
      for (const cookie of cleanCookies) {
        try {
          await context.addCookies([cookie]);
          applied += 1;
        } catch {
          // Skip invalid individual cookie without logging cookie contents
        }
      }
      console.warn(`[browser] Loaded ${applied}/${cleanCookies.length} Firefox cookies after fallback.`);
    }
  }

  return context;
}

/**
 * Sleeps for a random duration within [minMs, maxMs].
 * @param {number} minMs
 * @param {number} maxMs
 */
export function humanDelay(minMs = 1200, maxMs = 2800) {
  const ms = Math.floor(minMs + Math.random() * (maxMs - minMs));
  return new Promise((resolve) => setTimeout(resolve, ms));
}
