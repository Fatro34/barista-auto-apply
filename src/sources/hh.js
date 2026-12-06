import { humanDelay } from '../browser.js';

// Search strictly by keyword "бариста" in Makhachkala (area=29), sorted by publication time, without schedule/experience/salary filters.
const SEARCH_URL =
  'https://makhachkala.hh.ru/search/vacancy?text=%D0%B1%D0%B0%D1%80%D0%B8%D1%81%D1%82%D0%B0&area=29&order_by=publication_time';

/**
 * Normalizes an hh.ru vacancy URL to its canonical form without query params.
 * @param {string} href
 * @returns {{ id: string, url: string } | null}
 */
function canonicalizeHhUrl(href) {
  try {
    const parsed = new URL(href, 'https://makhachkala.hh.ru');
    const match = parsed.pathname.match(/\/vacancy\/(\d+)/);
    if (!match) return null;
    const numId = match[1];
    return {
      id: `hh:${numId}`,
      url: `https://makhachkala.hh.ru/vacancy/${numId}`,
    };
  } catch {
    return null;
  }
}

export const hhSource = {
  name: 'hh',

  /**
   * Collects recent barista vacancies in Makhachkala from hh.ru search results.
   * @param {import('playwright').Page} page
   * @param {number} limit
   */
  async collectList(page, limit) {
    await page.goto(SEARCH_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await humanDelay(1500, 2800);

    const rawItems = await page.evaluate(() => {
      const results = [];
      const cards = document.querySelectorAll('[data-qa="vacancy-serp__vacancy"], .vacancy-card--H8LvOiogPll0jZvY');
      for (const card of cards) {
        const titleLink =
          card.querySelector('a[data-qa="serp-item__title"]') ||
          card.querySelector('a[href*="/vacancy/"]');
        if (!titleLink) continue;

        const href = titleLink.getAttribute('href') || '';
        const title = (titleLink.textContent || '').trim();
        const companyEl = card.querySelector('[data-qa="vacancy-serp__vacancy-employer"]');
        const salaryEl = card.querySelector('[data-qa="vacancy-serp__vacancy-compensation"]');
        const addressEl = card.querySelector('[data-qa="vacancy-serp__vacancy-address"]');

        results.push({
          href,
          title,
          company: companyEl ? companyEl.textContent.trim() : '',
          salary: salaryEl ? salaryEl.textContent.trim() : '',
          location: addressEl ? addressEl.textContent.trim() : '',
        });
      }
      return results;
    });

    const seenInPage = new Set();
    const jobs = [];
    for (const item of rawItems) {
      const canon = canonicalizeHhUrl(item.href);
      if (!canon || seenInPage.has(canon.id)) continue;
      seenInPage.add(canon.id);
      jobs.push({
        id: canon.id,
        source: 'hh.ru',
        url: canon.url,
        title: item.title,
        company: item.company,
        salary: item.salary,
        location: item.location,
      });
      if (jobs.length >= limit) break;
    }

    return jobs;
  },

  /**
   * Loads the vacancy page and extracts full card metadata, address, schedule, and description.
   * @param {import('playwright').Page} page
   * @param {object} job
   */
  async extractDetails(page, job) {
    await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await humanDelay(1200, 2500);

    const details = await page.evaluate(() => {
      const textOf = (sel) => {
        const el = document.querySelector(sel);
        return el ? el.innerText.trim() : '';
      };

      const title = textOf('[data-qa="vacancy-title"], h1');
      const company = textOf('[data-qa="vacancy-company-name"]');
      const salary = textOf('[data-qa="vacancy-salary"]');
      const location = textOf(
        '[data-qa="vacancy-view-raw-address"], [data-qa="vacancy-view-location"], [data-qa="vacancy-serp__vacancy-address"]'
      );

      // Collect schedule, working hours, employment format, and full description
      const infoBlocks = [
        textOf('[data-qa="vacancy-view-employment-mode"]'),
        textOf('[data-qa="vacancy-working-hours"]'),
        textOf('[data-qa="work-schedule-by-days-text"]'),
        textOf('[data-qa="working-hours-text"]'),
        textOf('[data-qa="vacancy-view-experience"]'),
        location ? `Адрес: ${location}` : '',
        textOf('[data-qa="vacancy-description"]'),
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
   * Attempts to click "Откликнуться" and submit cover letter on hh.ru.
   * @param {import('playwright').Page} page
   * @param {string} coverLetter
   * @returns {Promise<'applied' | 'already_applied' | 'manual_required' | 'failed'>}
   */
  async apply(page, coverLetter) {
    const alreadyApplied = await page
      .locator('[data-qa="vacancy-response-link-view-topic"], text=Вы откликнулись')
      .first()
      .isVisible()
      .catch(() => false);
    if (alreadyApplied) {
      return 'already_applied';
    }

    const applyBtn = page
      .locator('[data-qa="vacancy-response-link-top"], [data-qa="vacancy-response-link-bottom"], a:has-text("Откликнуться"), button:has-text("Откликнуться")')
      .first();

    if (!(await applyBtn.isVisible().catch(() => false))) {
      return 'manual_required';
    }

    await applyBtn.click();
    await humanDelay(1500, 2500);

    // If redirected to login or external site
    const currentUrl = page.url();
    if (currentUrl.includes('/account/login') || !currentUrl.includes('hh.ru')) {
      return 'manual_required';
    }

    // Check if employer requires custom test questions before applying
    const hasQuestions = await page
      .locator('[data-qa="task-body"]')
      .first()
      .isVisible()
      .catch(() => false);
    if (hasQuestions) {
      return 'manual_required';
    }

    // Expand cover letter toggle if present
    const letterToggle = page.locator('[data-qa="vacancy-response-letter-toggle"]').first();
    if (await letterToggle.isVisible().catch(() => false)) {
      await letterToggle.click();
      await humanDelay(400, 900);
    }

    // Fill cover letter textarea if available
    const letterInput = page
      .locator(
        'textarea[data-qa="vacancy-response-popup-form-letter-input"], textarea[name="letter"], [data-qa="vacancy-response-letter-input"] textarea, textarea'
      )
      .first();
    if (coverLetter && (await letterInput.isVisible().catch(() => false))) {
      await letterInput.fill(coverLetter);
      await humanDelay(500, 1000);
    }

    const submitBtn = page
      .locator(
        '[data-qa="vacancy-response-submit-popup"], button[data-qa="vacancy-response-letter-submit"], button[type="submit"]:has-text("Откликнуться"), button:has-text("Отправить")'
      )
      .first();

    if (await submitBtn.isVisible().catch(() => false)) {
      await submitBtn.click();
      await humanDelay(1500, 2500);
    }

    const confirmed = await page
      .locator('text=Резюме доставлено, text=Вы откликнулись, text=Отклик отправлен, [data-qa="vacancy-response-link-view-topic"]')
      .first()
      .isVisible()
      .catch(() => false);

    return confirmed ? 'applied' : 'manual_required';
  },
};
