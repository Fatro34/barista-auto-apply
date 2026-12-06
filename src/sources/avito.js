import { humanDelay } from '../browser.js';
import { isBaristaTitle } from './hh.js';

const HOME_URL = 'https://www.avito.ru/';
const MOBILE_HOME_URL = 'https://m.avito.ru/';
const MAKHACHKALA_SEARCH_URL =
  'https://www.avito.ru/mahachkala/vakansii?q=%D0%B1%D0%B0%D1%80%D0%B8%D1%81%D1%82%D0%B0&s=104';

/**
 * Normalizes an avito.ru vacancy URL.
 * @param {string} href
 * @returns {{ id: string, url: string } | null}
 */
function canonicalizeAvitoUrl(href) {
  try {
    const parsed = new URL(href, 'https://www.avito.ru');
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    const idMatch = cleanPath.match(/_(\d+)$/);
    if (!idMatch) return null;
    // Keep only vacancy-like listings when path contains vakansii/rabota, or accept valid item IDs from vacancy search
    return {
      id: `avito:${idMatch[1]}`,
      url: `https://www.avito.ru${cleanPath}`,
    };
  } catch {
    return null;
  }
}

/**
 * Waits for Avito's Service-Worker / Qrator splash ("Loading https://...") to auto-redirect
 * before checking page content or anti-bot state.
 * @param {import('playwright').Page} page
 */
async function waitForAvitoSplash(page) {
  const initialTitle = (await page.title().catch(() => '')).toLowerCase();
  if (initialTitle.startsWith('loading ') || page.url().includes('#block')) {
    await page
      .waitForFunction(
        () =>
          !document.title.toLowerCase().startsWith('loading ') &&
          !window.location.hash.includes('block'),
        { timeout: 12000 }
      )
      .catch(() => {});
    await humanDelay(1200, 2200);
  }
}

/**
 * Checks whether Avito returned an anti-bot or firewall block page.
 * @param {import('playwright').Page} page
 */
async function isBlocked(page) {
  await waitForAvitoSplash(page);
  const title = (await page.title().catch(() => '')).toLowerCase();
  const bodySnippet = await page
    .evaluate(() => (document.body?.innerText || '').slice(0, 700).toLowerCase())
    .catch(() => '');

  return (
    title.includes('доступ ограничен') ||
    title.includes('проблема с ip') ||
    bodySnippet.includes('доступ ограничен') ||
    bodySnippet.includes('пройдите проверку') ||
    bodySnippet.includes('подтвердите, что вы не робот') ||
    bodySnippet.includes('captcha')
  );
}

/**
 * Performs smooth human-like scrolling down the page.
 * @param {import('playwright').Page} page
 */
async function smoothScroll(page) {
  await page
    .evaluate(async () => {
      const steps = 4;
      for (let i = 0; i < steps; i++) {
        window.scrollBy({ top: 320 + Math.floor(Math.random() * 180), behavior: 'smooth' });
        await new Promise((r) => setTimeout(r, 350 + Math.floor(Math.random() * 300)));
      }
    })
    .catch(() => {});
}

/**
 * Recursively extracts vacancy items from intercepted Avito XHR/fetch JSON payloads.
 * @param {unknown} node
 * @param {Map<string, object>} foundMap
 * @param {number} depth
 */
function extractJobsFromJson(node, foundMap, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 8) return;

  if (Array.isArray(node)) {
    for (const entry of node) {
      extractJobsFromJson(entry, foundMap, depth + 1);
    }
    return;
  }

  const obj = /** @type {Record<string, any>} */ (node);
  const rawUrl = obj.urlPath || obj.uri || obj.url || '';
  const rawTitle = obj.title || obj.name || '';

  if (
    typeof rawUrl === 'string' &&
    typeof rawTitle === 'string' &&
    rawTitle.trim().length > 2 &&
    rawUrl.includes('/vakansii/')
  ) {
    const canon = canonicalizeAvitoUrl(rawUrl);
    if (canon && !foundMap.has(canon.id)) {
      const salaryText =
        obj.priceDetailed?.string ||
        obj.price?.text ||
        (typeof obj.price === 'string' ? obj.price : '') ||
        '';
      const locationText =
        obj.location?.name ||
        obj.addressDetailed?.locationName ||
        obj.geo?.formattedAddress ||
        (typeof obj.address === 'string' ? obj.address : '') ||
        '';
      const apiDesc = typeof obj.description === 'string' ? obj.description.trim() : '';

      foundMap.set(canon.id, {
        id: canon.id,
        source: 'avito.ru',
        url: canon.url,
        title: rawTitle.trim(),
        company: obj.seller?.name || obj.companyName || '',
        salary: String(salaryText).trim(),
        location: String(locationText).trim(),
        apiDescription: apiDesc,
      });
    }
  }

  for (const val of Object.values(obj)) {
    if (val && typeof val === 'object') {
      extractJobsFromJson(val, foundMap, depth + 1);
    }
  }
}

/**
 * Types "бариста" into Avito's search input like a real user and submits.
 * @param {import('playwright').Page} page
 * @returns {Promise<boolean>}
 */
async function performHumanSearch(page) {
  const triggerSelectors = [
    '[data-marker="search-bar/button"]',
    '[data-marker="search-form/suggest"]',
  ];

  const inputSelectors = [
    'input[data-marker="search-form/suggest/input"]',
    'input[data-marker="search-form/suggest"]',
    'input[placeholder*="Поиск"]',
    'input[type="search"]',
    'input[name="q"]',
  ];

  let input = null;
  for (const sel of inputSelectors) {
    const loc = page.locator(sel).first();
    if (await loc.isVisible().catch(() => false)) {
      input = loc;
      break;
    }
  }

  if (!input) {
    for (const trigSel of triggerSelectors) {
      const trig = page.locator(trigSel).first();
      if (await trig.isVisible().catch(() => false)) {
        await trig.click().catch(() => {});
        await humanDelay(600, 1200);
        break;
      }
    }
    for (const sel of inputSelectors) {
      const loc = page.locator(sel).first();
      if (await loc.isVisible().catch(() => false)) {
        input = loc;
        break;
      }
    }
  }

  if (!input) {
    return false;
  }

  await input.click();
  await humanDelay(400, 900);
  await input.fill('');
  await input.type('бариста', { delay: 95 });
  await humanDelay(700, 1400);
  await input.press('Enter');
  await page.waitForLoadState('domcontentloaded', { timeout: 30000 }).catch(() => {});
  await humanDelay(2500, 4200);

  // If Avito defaulted to goods instead of vacancies, click the "Вакансии" category link/tab if visible
  if (!page.url().includes('/vakansii')) {
    const vacanciesLink = page
      .locator('a[href*="/vakansii"]:has-text("Вакансии"), a[href*="/vakansii"]:has-text("Работа"), [data-marker*="category"]:has-text("Вакансии")')
      .first();
    if (await vacanciesLink.isVisible().catch(() => false)) {
      await vacanciesLink.click().catch(() => {});
      await page.waitForLoadState('domcontentloaded', { timeout: 30000 }).catch(() => {});
      await humanDelay(2200, 3800);
    }
  }

  await smoothScroll(page);
  await humanDelay(1200, 2200);
  return true;
}

export const avitoSource = {
  name: 'avito',
  engine: 'firefox',

  /**
   * Uses dedicated residential AVITO_PROXY_URL when configured, otherwise falls back to default proxy.
   * @param {object} config
   */
  selectProxy(config) {
    return config?.avitoProxy || null;
  },

  /**
   * Collects recent barista vacancies in Makhachkala from avito.ru using human-like navigation
   * and XHR/fetch JSON interception.
   * @param {import('playwright').Page} page
   * @param {number} limit
   */
  async collectList(page, limit) {
    const interceptedJobs = new Map();

    const onResponse = async (response) => {
      try {
        const url = response.url();
        if (!url.includes('avito.ru')) return;
        const ct = (response.headers()['content-type'] || '').toLowerCase();
        if (!ct.includes('application/json')) return;
        if (response.status() !== 200) return;

        const payload = await response.json().catch(() => null);
        if (payload) {
          extractJobsFromJson(payload, interceptedJobs);
        }
      } catch {
        // Ignore non-JSON or aborted responses
      }
    };

    page.on('response', onResponse);

    try {
      let homeRes;
      try {
        homeRes = await page.goto(HOME_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
      } catch (navErr) {
        const msg = String(navErr?.message || '');
        if (/ERR_TUNNEL_CONNECTION_FAILED|ERR_PROXY_CONNECTION_FAILED|502|Timeout/i.test(msg)) {
          console.warn('[avito] Residential proxy tunnel is unreachable or offline; skipping Avito for this run.');
          return [];
        }
        throw navErr;
      }

      if (homeRes && homeRes.status() >= 502) {
        console.warn(`[avito] Upstream proxy returned HTTP ${homeRes.status()} (tunnel offline); skipping Avito for this run.`);
        return [];
      }

      await waitForAvitoSplash(page);
      await humanDelay(2500, 4000);
      await smoothScroll(page);

      if (await isBlocked(page)) {
        console.warn('[avito] Anti-bot challenge on desktop homepage; trying mobile version...');
        await page.goto(MOBILE_HOME_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
        await humanDelay(3000, 5000);
        await smoothScroll(page);

        if (await isBlocked(page)) {
          console.warn('[avito] Anti-bot challenge detected on both desktop and mobile; skipping source for this run.');
          return [];
        }
      }

      // Navigate from warmed-up homepage to Makhachkala barista vacancies sorted by newest (s=104)
      await page.goto(MAKHACHKALA_SEARCH_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await waitForAvitoSplash(page);
      await humanDelay(2500, 4200);
      await smoothScroll(page);

      if (await isBlocked(page)) {
        const searched = await performHumanSearch(page);
        if (!searched || (await isBlocked(page))) {
          console.warn('[avito] Anti-bot challenge detected after search; skipping source for this run.');
          return [];
        }
      }

      // Wait for vacancy cards to mount (handles Avito client-side redirect to /vakansii/tag/barista)
      await page
        .locator('[data-marker="item"]')
        .first()
        .waitFor({ state: 'visible', timeout: 15000 })
        .catch(() => {});
      await humanDelay(1000, 1800);

      // Extract from DOM (both desktop and mobile markup)
      const domItems = await page.evaluate(() => {
        const results = [];
        const cards = document.querySelectorAll('[data-marker="item"]');
        for (const card of cards) {
          const titleLink =
            card.querySelector('a[data-marker="item-title"]') ||
            card.querySelector('a[href*="/vakansii/"]');
          if (!titleLink) continue;

          const href = titleLink.getAttribute('href') || '';
          const title = (titleLink.textContent || '').trim();
          const priceEl = card.querySelector('[data-marker="item-price"]');
          const locationEl = card.querySelector('[data-marker="item-address"], [class*="geo-root"]');

          results.push({
            href,
            title,
            salary: priceEl ? priceEl.textContent.trim() : '',
            location: locationEl ? locationEl.textContent.trim() : '',
          });
        }

        // Fallback link scan if item cards use alternative markers on mobile
        if (results.length === 0) {
          for (const a of document.querySelectorAll('a[href*="/vakansii/"]')) {
            const href = a.getAttribute('href') || '';
            const title = (a.textContent || '').trim();
            if (title.length > 3 && /_\d+$/.test(href.split('?')[0])) {
              results.push({ href, title, salary: '', location: '' });
            }
          }
        }
        return results;
      });

      const merged = new Map();

      for (const item of domItems) {
        if (!item.href.includes('/vakansii/')) continue;
        if (!isBaristaTitle(item.title)) continue;
        const canon = canonicalizeAvitoUrl(item.href);
        if (!canon || merged.has(canon.id)) continue;
        const apiMatch = interceptedJobs.get(canon.id);
        merged.set(canon.id, {
          id: canon.id,
          source: 'avito.ru',
          url: canon.url,
          title: item.title || apiMatch?.title || '',
          company: apiMatch?.company || '',
          salary: item.salary || apiMatch?.salary || '',
          location: item.location || apiMatch?.location || '',
          apiDescription: apiMatch?.apiDescription || '',
        });
      }

      for (const [id, apiJob] of interceptedJobs.entries()) {
        if (!merged.has(id) && isBaristaTitle(apiJob.title)) {
          merged.set(id, apiJob);
        }
      }

      return Array.from(merged.values()).slice(0, limit);
    } finally {
      page.off('response', onResponse);
    }
  },

  /**
   * Loads an Avito vacancy page and extracts full details including parameters, address, and description.
   * @param {import('playwright').Page} page
   * @param {object} job
   */
  async extractDetails(page, job) {
    await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await waitForAvitoSplash(page);
    await humanDelay(2000, 3600);
    await smoothScroll(page);

    if (await isBlocked(page)) {
      if (job.apiDescription && job.apiDescription.length >= 30) {
        return {
          ...job,
          description: [job.location ? `Адрес: ${job.location}` : '', job.apiDescription]
            .filter(Boolean)
            .join('\n\n'),
        };
      }
      throw new Error('avito_antibot_blocked');
    }

    const details = await page.evaluate(() => {
      const textOf = (sel) => {
        const el = document.querySelector(sel);
        return el ? el.innerText.trim() : '';
      };

      const title = textOf('[data-marker="item-view/title-info"], h1');
      const salary = textOf('[data-marker="item-view/item-price"]');
      const company = textOf('[data-marker="seller-info/name"]');
      const location = textOf(
        '[itemprop="address"], [class*="style-item-address"], [data-marker="delivery/location"], #item-address'
      );
      const params = textOf('[data-marker="item-view/item-params"]');
      const desc = textOf('[data-marker="item-view/item-description"]');

      const infoBlocks = [
        location ? `Адрес: ${location}` : '',
        params ? `Параметры вакансии:\n${params}` : '',
        desc ? `Описание:\n${desc}` : '',
      ].filter(Boolean);

      const combined = infoBlocks.join('\n\n').trim();
      const fallbackText = (document.querySelector('main')?.innerText || document.body?.innerText || '').trim();

      return {
        title,
        company,
        salary,
        location,
        description: combined || fallbackText.slice(0, 6000),
      };
    });

    const finalTitle = details.title || job.title;
    if (!isBaristaTitle(finalTitle)) {
      return { ...job, title: finalTitle, description: '' };
    }

    return {
      ...job,
      title: finalTitle,
      company: details.company || job.company,
      salary: details.salary || job.salary,
      location: details.location || job.location,
      description: details.description || job.apiDescription || '',
    };
  },

  /**
   * Attempts to click "Откликнуться" and send cover letter on avito.ru.
   * @param {import('playwright').Page} page
   * @param {string} coverLetter
   * @returns {Promise<'applied' | 'already_applied' | 'manual_required' | 'failed'>}
   */
  async apply(page, coverLetter) {
    const h1Title = (
      await page
        .locator('[data-marker="item-view/title-info"], h1')
        .first()
        .textContent()
        .catch(() => '')
    ).trim();
    if (!isBaristaTitle(h1Title)) {
      console.error('[avito] ERROR: Aborting apply — h1 title does not contain "бариста"/"barista".');
      return 'aborted_title_mismatch';
    }

    const alreadyApplied = await page
      .getByText(/Вы откликнулись|Отклик отправлен/i)
      .first()
      .isVisible()
      .catch(() => false);
    if (alreadyApplied) {
      return 'already_applied';
    }

    const applyBtn = page
      .locator('[data-marker="vacancy-apply-button"], button:has-text("Откликнуться"), a:has-text("Откликнуться")')
      .first();

    if (!(await applyBtn.isVisible().catch(() => false))) {
      return 'manual_required';
    }

    await applyBtn.click();
    await humanDelay(1500, 2500);

    // Check if login modal appeared
    const loginVisible = await page
      .locator('[data-marker="login-form"], input[name="login"]')
      .or(page.getByText(/Вход и регистрация/i))
      .first()
      .isVisible()
      .catch(() => false);
    if (loginVisible) {
      return 'manual_required';
    }

    const letterInput = page
      .locator('textarea[data-marker*="message"], textarea[data-marker*="comment"], [role="dialog"] textarea, textarea')
      .first();

    if (coverLetter && (await letterInput.isVisible().catch(() => false))) {
      await letterInput.fill(coverLetter);
      await humanDelay(500, 1000);
    }

    const submitBtn = page
      .locator(
        '[role="dialog"] button[type="submit"], [data-marker*="apply"] button[type="submit"], button:has-text("Отправить"), button:has-text("Откликнуться")'
      )
      .first();

    if (await submitBtn.isVisible().catch(() => false)) {
      await submitBtn.click();
      await humanDelay(1500, 2500);
    }

    const confirmed = await page
      .getByText(/Отклик отправлен|Вы откликнулись|Сообщение отправлено/i)
      .first()
      .isVisible()
      .catch(() => false);

    return confirmed ? 'applied' : 'manual_required';
  },
};
