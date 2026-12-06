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
   * Attempts to click "Откликнуться", select resume if needed, attach cover letter, and submit on hh.ru.
   * Supports both 1-click instant apply (+ post-apply cover letter modal) and pre-apply resume/letter modal.
   * @param {import('playwright').Page} page
   * @param {string} coverLetter
   * @returns {Promise<'applied' | 'already_applied' | 'questionnaire_required' | 'manual_required' | 'failed'>}
   */
  async apply(page, coverLetter) {
    const confirmedLocator = page
      .locator('[data-qa="vacancy-response-link-view-topic"], [data-qa="vacancy-response-status"]')
      .or(page.getByText(/Резюме доставлено|Вы откликнулись|Отклик отправлен|Перейти к отклику/i));

    const attachLetterBtn = page
      .locator(
        '[data-qa="responded-success-attach-cover-letter-text"]:visible, [data-qa="vacancy-response-letter-toggle"]:visible, button:has-text("Приложить сопроводительное"):visible, button:has-text("Добавить сопроводительное"):visible'
      )
      .first();

    const submitPostApplyCoverLetter = async () => {
      if (!coverLetter) return false;
      if (!(await attachLetterBtn.isVisible().catch(() => false))) return false;

      await attachLetterBtn.click();
      const letterTextarea = page
        .locator(
          'textarea[data-qa="vacancy-response-popup-form-letter-input"], textarea[name="text"], textarea[name="letter"], [role="dialog"] textarea'
        )
        .first();
      await letterTextarea.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});

      if (!(await letterTextarea.isVisible().catch(() => false))) {
        return false;
      }

      await letterTextarea.fill(coverLetter);
      await humanDelay(400, 900);

      const sendLetterBtn = page
        .locator(
          'button[data-qa="vacancy-response-letter-submit"]:visible, [data-qa="vacancy-response-submit-popup"]:visible, [role="dialog"] button[type="submit"]:visible, [role="dialog"] button:has-text("Отправить"):visible'
        )
        .first();

      if (await sendLetterBtn.isVisible().catch(() => false)) {
        await sendLetterBtn.click();
        await page
          .locator('[data-qa="modal-overlay"], [role="dialog"]')
          .first()
          .waitFor({ state: 'hidden', timeout: 6000 })
          .catch(() => {});
        await humanDelay(600, 1200);
        return true;
      }
      return false;
    };

    // Check if vacancy was already responded to earlier
    if (await confirmedLocator.first().isVisible().catch(() => false)) {
      if (await submitPostApplyCoverLetter()) {
        console.log('[hh] Apply outcome: applied (cover letter attached to existing response)');
        return 'applied';
      }
      console.log('[hh] Apply outcome: already_applied');
      return 'already_applied';
    }

    const applyBtn = page
      .locator(
        '[data-qa="vacancy-response-link-top"]:visible, [data-qa="vacancy-response-link-bottom"]:visible, a:has-text("Откликнуться"):visible, button:has-text("Откликнуться"):visible'
      )
      .first();

    if (!(await applyBtn.isVisible().catch(() => false))) {
      console.log('[hh] Apply outcome: manual_required (apply button not visible)');
      return 'manual_required';
    }

    await applyBtn.click();

    const modalLocator = page
      .locator(
        '[data-qa="vacancy-response-popup-form-wrapper"], [data-qa="vacancy-response-popup-wrapper"], [data-qa="modal-overlay"], [role="dialog"]'
      )
      .first();

    const relocationConfirm = page
      .locator('[data-qa="relocation-warning-confirm"]:visible, button:has-text("Все равно откликнуться"):visible')
      .first();

    await Promise.race([
      confirmedLocator.first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => {}),
      modalLocator.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {}),
      relocationConfirm.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {}),
      page.waitForURL(/\/(applicant\/vacancy_response|account\/login)/, { timeout: 8000 }).catch(() => {}),
    ]);
    await humanDelay(600, 1200);

    // Handle relocation / other-city warning dialog if shown
    if (await relocationConfirm.isVisible().catch(() => false)) {
      await relocationConfirm.click();
      await Promise.race([
        confirmedLocator.first().waitFor({ state: 'visible', timeout: 6000 }).catch(() => {}),
        modalLocator.waitFor({ state: 'visible', timeout: 6000 }).catch(() => {}),
      ]);
      await humanDelay(600, 1200);
    }

    const currentUrl = page.url();
    if (currentUrl.includes('/account/login') || !currentUrl.includes('hh.ru')) {
      console.log('[hh] Apply outcome: manual_required (auth or external redirect)');
      return 'manual_required';
    }

    // Detect mandatory employer questionnaire / screening test
    const questionsLocator = page.locator(
      '[data-qa="task-body"], [data-qa="employer-questions"], [data-qa*="task-question"] input, [data-qa*="task-question"] textarea, input[name^="task_"], textarea[name^="task_"]'
    );
    if (await questionsLocator.first().isVisible().catch(() => false)) {
      console.log('[hh] Apply outcome: questionnaire_required');
      return 'questionnaire_required';
    }

    // Flow 1: 1-click instant apply already succeeded — now attach and send cover letter
    if (await confirmedLocator.first().isVisible().catch(() => false)) {
      const letterSent = await submitPostApplyCoverLetter();
      console.log(`[hh] Apply outcome: applied (instant=true, letterSent=${letterSent})`);
      return 'applied';
    }

    // Flow 2: Pre-apply modal or /applicant/vacancy_response page
    const modalVisible = await modalLocator.isVisible().catch(() => false);
    const scope = modalVisible ? modalLocator : page;

    // Select resume if resume list is displayed (prefer "бариста")
    const resumeTitles = scope.locator('[data-qa="resume-title"]:visible');
    const resumeCount = await resumeTitles.count().catch(() => 0);
    if (resumeCount > 0) {
      const baristaResume = scope.locator('[data-qa="resume-title"]:visible', { hasText: /бариста/i }).first();
      if (await baristaResume.isVisible().catch(() => false)) {
        await baristaResume.click().catch(() => {});
      } else {
        const checkedRadio = scope.locator('input[type="radio"]:checked').first();
        if (!(await checkedRadio.isVisible().catch(() => false))) {
          await resumeTitles.first().click().catch(() => {});
        }
      }
      await humanDelay(300, 700);
    }

    // Open cover letter textarea if hidden behind toggle, then fill coverLetter
    const letterInput = scope
      .locator(
        'textarea[data-qa="vacancy-response-popup-form-letter-input"], textarea[name="letter"], textarea[name="text"], [data-qa="vacancy-response-letter-input"] textarea, textarea'
      )
      .first();

    if (!(await letterInput.isVisible().catch(() => false))) {
      const letterToggle = scope
        .locator(
          '[data-qa="vacancy-response-letter-toggle"]:visible, [data-qa="responded-success-attach-cover-letter-text"]:visible, button:has-text("Добавить сопроводительное"):visible, button:has-text("Приложить сопроводительное"):visible, button:has-text("Сопроводительное письмо"):visible'
        )
        .first();
      if (await letterToggle.isVisible().catch(() => false)) {
        await letterToggle.click();
        await letterInput.waitFor({ state: 'visible', timeout: 3000 }).catch(() => {});
      }
    }

    if (coverLetter && (await letterInput.isVisible().catch(() => false))) {
      await letterInput.fill(coverLetter);
      await humanDelay(400, 900);
    }

    // Click final submit button inside modal / form
    const submitBtn = scope
      .locator(
        '[data-qa="vacancy-response-submit-popup"]:visible, button[data-qa="vacancy-response-letter-submit"]:visible, button[type="submit"]:visible, button:has-text("Откликнуться"):visible, button:has-text("Отправить"):visible'
      )
      .first();

    let clickedSubmit = false;
    if (await submitBtn.isVisible().catch(() => false)) {
      await submitBtn.click();
      clickedSubmit = true;
      await Promise.race([
        confirmedLocator.first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => {}),
        modalLocator.waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {}),
      ]);
      await humanDelay(800, 1500);
    }

    if (await questionsLocator.first().isVisible().catch(() => false)) {
      console.log('[hh] Apply outcome: questionnaire_required (after submit)');
      return 'questionnaire_required';
    }

    if (await confirmedLocator.first().isVisible().catch(() => false)) {
      console.log('[hh] Apply outcome: applied (confirmed after modal submit)');
      return 'applied';
    }

    if (clickedSubmit && modalVisible) {
      const stillOpen = await modalLocator.isVisible().catch(() => false);
      const topBtnGone = !(await page
        .locator('[data-qa="vacancy-response-link-top"]:visible')
        .first()
        .isVisible()
        .catch(() => false));
      if (!stillOpen && topBtnGone) {
        console.log('[hh] Apply outcome: applied (modal closed)');
        return 'applied';
      }
    }

    console.log(`[hh] Apply outcome: manual_required (modal=${modalVisible}, submitted=${clickedSubmit})`);
    return 'manual_required';
  },
};
