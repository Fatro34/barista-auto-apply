import { humanDelay } from '../browser.js';

// Search strictly by keyword "бариста" in Makhachkala, sorted by date (s=104), without schedule/experience/salary filters.
const SEARCH_URL = 'https://www.avito.ru/mahachkala/vakansii?q=%D0%B1%D0%B0%D1%80%D0%B8%D1%81%D1%82%D0%B0&s=104';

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
    return {
      id: `avito:${idMatch[1]}`,
      url: `https://www.avito.ru${cleanPath}`,
    };
  } catch {
    return null;
  }
}

/**
 * Checks whether Avito returned an anti-bot or firewall block page.
 * @param {import('playwright').Page} page
 */
async function isBlocked(page) {
  const title = (await page.title().catch(() => '')).toLowerCase();
  const bodySnippet = await page
    .evaluate(() => (document.body?.innerText || '').slice(0, 600).toLowerCase())
    .catch(() => '');

  return (
    title.includes('доступ ограничен') ||
    title.includes('проблема с ip') ||
    bodySnippet.includes('доступ ограничен') ||
    bodySnippet.includes('пройдите проверку') ||
    bodySnippet.includes('captcha')
  );
}

export const avitoSource = {
  name: 'avito',

  /**
   * Collects recent barista vacancies in Makhachkala from avito.ru.
   * @param {import('playwright').Page} page
   * @param {number} limit
   */
  async collectList(page, limit) {
    await page.goto(SEARCH_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await humanDelay(2000, 3500);

    if (await isBlocked(page)) {
      console.warn('[avito] Anti-bot challenge detected on search page; skipping source for this run.');
      return [];
    }

    const rawItems = await page.evaluate(() => {
      const results = [];
      const cards = document.querySelectorAll('[data-marker="item"]');
      for (const card of cards) {
        const titleLink = card.querySelector('a[data-marker="item-title"]');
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
      return results;
    });

    const seenInPage = new Set();
    const jobs = [];
    for (const item of rawItems) {
      const canon = canonicalizeAvitoUrl(item.href);
      if (!canon || seenInPage.has(canon.id)) continue;
      seenInPage.add(canon.id);
      jobs.push({
        id: canon.id,
        source: 'avito.ru',
        url: canon.url,
        title: item.title,
        company: '',
        salary: item.salary,
        location: item.location,
      });
      if (jobs.length >= limit) break;
    }

    return jobs;
  },

  /**
   * Loads an Avito vacancy page and extracts full details including parameters, address, and description.
   * @param {import('playwright').Page} page
   * @param {object} job
   */
  async extractDetails(page, job) {
    await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await humanDelay(1800, 3200);

    if (await isBlocked(page)) {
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

    return {
      ...job,
      title: details.title || job.title,
      company: details.company || job.company,
      salary: details.salary || job.salary,
      location: details.location || job.location,
      description: details.description || '',
    };
  },

  /**
   * Attempts to click "Откликнуться" and send cover letter on avito.ru.
   * @param {import('playwright').Page} page
   * @param {string} coverLetter
   * @returns {Promise<'applied' | 'already_applied' | 'manual_required' | 'failed'>}
   */
  async apply(page, coverLetter) {
    const alreadyApplied = await page
      .locator('text=Вы откликнулись, text=Отклик отправлен')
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
      .locator('[data-marker="login-form"], input[name="login"], text=Вход и регистрация')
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
      .locator('text=Отклик отправлен, text=Вы откликнулись, text=Сообщение отправлено')
      .first()
      .isVisible()
      .catch(() => false);

    return confirmed ? 'applied' : 'manual_required';
  },
};
