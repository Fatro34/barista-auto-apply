import { humanDelay } from '../browser.js';
import { isBaristaTitle } from './hh.js';

// Search strictly by keyword "бариста" in Makhachkala, sorted by date, without schedule/experience/salary filters.
const SEARCH_URL = 'https://mahachkala.rabota.ru/vacancy/?query=%D0%B1%D0%B0%D1%80%D0%B8%D1%81%D1%82%D0%B0&sort=date';

/**
 * Normalizes a rabota.ru vacancy URL.
 * @param {string} href
 * @returns {{ id: string, url: string } | null}
 */
function canonicalizeRabotaUrl(href) {
  try {
    const parsed = new URL(href, 'https://mahachkala.rabota.ru');
    const match = parsed.pathname.match(/\/vacancy\/(\d+)/);
    if (!match) return null;
    const numId = match[1];
    return {
      id: `rabota:${numId}`,
      url: `https://mahachkala.rabota.ru/vacancy/${numId}/`,
    };
  } catch {
    return null;
  }
}

export const rabotaSource = {
  name: 'rabota',

  /**
   * Collects recent barista vacancies in Makhachkala from rabota.ru.
   * @param {import('playwright').Page} page
   * @param {number} limit
   */
  async collectList(page, limit) {
    await page.goto(SEARCH_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await humanDelay(1500, 2800);

    const rawItems = await page.evaluate(() => {
      const results = [];
      const cards = document.querySelectorAll(
        '.vacancy-preview-card, [class*="vacancy-preview-card"], article'
      );

      for (const card of cards) {
        const titleLink =
          card.querySelector('a.vacancy-preview-card__title, h3 a[href*="/vacancy/"], a[href*="/vacancy/"]');
        if (!titleLink) continue;

        const href = titleLink.getAttribute('href') || '';
        const title = (titleLink.textContent || '').trim();
        const companyEl = card.querySelector('.vacancy-preview-card__company-name, [class*="company-name"]');
        const salaryEl = card.querySelector('.vacancy-preview-card__salary, [class*="salary"]');
        const locationEl = card.querySelector('.vacancy-preview-location, [class*="location"], [class*="address"]');

        results.push({
          href,
          title,
          company: companyEl ? companyEl.textContent.trim() : '',
          salary: salaryEl ? salaryEl.textContent.trim() : '',
          location: locationEl ? locationEl.textContent.trim() : '',
        });
      }

      // Fallback if card classes changed
      if (results.length === 0) {
        for (const a of document.querySelectorAll('a[href*="/vacancy/"]')) {
          const href = a.getAttribute('href') || '';
          const title = (a.textContent || '').trim();
          if (title.length > 3) {
            results.push({ href, title, company: '', salary: '', location: '' });
          }
        }
      }

      return results;
    });

    const seenInPage = new Set();
    const jobs = [];
    for (const item of rawItems) {
      if (!isBaristaTitle(item.title)) continue;
      const canon = canonicalizeRabotaUrl(item.href);
      if (!canon || seenInPage.has(canon.id)) continue;
      seenInPage.add(canon.id);
      jobs.push({
        id: canon.id,
        source: 'rabota.ru',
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
   * Loads a rabota.ru vacancy page and extracts full details including address, schedule, and description.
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

      const title = textOf('h1.vacancy-card__title, h1');
      const company = textOf('.vacancy-company-stats__name, [itemprop="hiringOrganization"]');
      const salary = textOf('.vacancy-card__salary, [class*="vacancy-card__salary"]');
      const location = textOf(
        '.vacancy-locations, [itemprop="jobLocation"], [class*="vacancy-locations"], [class*="address"]'
      );
      const requirements = textOf('.vacancy-requirements, .vacancy-card__info, [class*="vacancy-card__params"]');
      const desc = textOf('.vacancy-card__description, [itemprop="description"]');

      const infoBlocks = [
        location ? `Адрес: ${location}` : '',
        requirements ? `Условия и график:\n${requirements}` : '',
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
   * Attempts to click "Откликнуться" and submit cover letter on rabota.ru.
   * @param {import('playwright').Page} page
   * @param {string} coverLetter
   * @returns {Promise<'applied' | 'already_applied' | 'manual_required' | 'failed'>}
   */
  async apply(page, coverLetter) {
    const alreadyApplied = await page
      .getByText(/Вы уже откликнулись|Отклик отправлен/i)
      .first()
      .isVisible()
      .catch(() => false);
    if (alreadyApplied) {
      return 'already_applied';
    }

    const applyBtn = page
      .locator('button:has-text("Откликнуться"), a:has-text("Откликнуться")')
      .first();

    if (!(await applyBtn.isVisible().catch(() => false))) {
      return 'manual_required';
    }

    await applyBtn.click();
    await humanDelay(1500, 2500);

    if (page.url().includes('/login') || page.url().includes('/auth')) {
      return 'manual_required';
    }

    const letterToggle = page.locator('button:has-text("сопроводительное"), label:has-text("сопроводительное")').first();
    if (await letterToggle.isVisible().catch(() => false)) {
      await letterToggle.click();
      await humanDelay(400, 800);
    }

    const letterInput = page
      .locator('textarea[name*="letter"], textarea[name*="comment"], [role="dialog"] textarea, textarea')
      .first();

    if (coverLetter && (await letterInput.isVisible().catch(() => false))) {
      await letterInput.fill(coverLetter);
      await humanDelay(500, 1000);
    }

    const submitBtn = page
      .locator('[role="dialog"] button[type="submit"], button:has-text("Отправить"), button:has-text("Откликнуться")')
      .first();

    if (await submitBtn.isVisible().catch(() => false)) {
      await submitBtn.click();
      await humanDelay(1500, 2500);
    }

    const confirmed = await page
      .getByText(/Отклик отправлен|Вы уже откликнулись|Резюме отправлено/i)
      .first()
      .isVisible()
      .catch(() => false);

    return confirmed ? 'applied' : 'manual_required';
  },
};
