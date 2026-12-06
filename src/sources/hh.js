import { humanDelay } from '../browser.js';

// Search strictly by keyword "бариста" in vacancy title (search_field=name) in Makhachkala (area=29), sorted by publication time.
const SEARCH_URL =
  'https://makhachkala.hh.ru/search/vacancy?text=%D0%B1%D0%B0%D1%80%D0%B8%D1%81%D1%82%D0%B0&search_field=name&area=29&order_by=publication_time';

/**
 * Hard title pre-filter: returns true ONLY if title explicitly contains "бариста" or "barista".
 * @param {string | undefined | null} title
 * @returns {boolean}
 */
export function isBaristaTitle(title) {
  const lower = String(title || '').toLowerCase();
  return lower.includes('бариста') || lower.includes('barista');
}

/**
 * Normalizes an hh.ru vacancy URL to its canonical form without query params.
 * @param {string} href
 * @returns {{ id: string, numId: string, url: string } | null}
 */
function canonicalizeHhUrl(href) {
  try {
    const parsed = new URL(href, 'https://makhachkala.hh.ru');
    const match = parsed.pathname.match(/\/vacancy\/(\d+)/);
    if (!match) return null;
    const numId = match[1];
    return {
      id: `hh:${numId}`,
      numId,
      url: `https://makhachkala.hh.ru/vacancy/${numId}`,
    };
  } catch {
    return null;
  }
}

export const hhSource = {
  name: 'hh',

  /**
   * Collects recent barista vacancies in Makhachkala strictly from the main search results container
   * ([data-qa="vacancy-serp__results"] -> [data-qa="serp-item__title"]) and applies hard JS title pre-filter.
   * @param {import('playwright').Page} page
   * @param {number} limit
   */
  async collectList(page, limit) {
    await page.goto(SEARCH_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await humanDelay(1500, 2800);

    const rawItems = await page.evaluate(() => {
      const resultsRoot = document.querySelector('[data-qa="vacancy-serp__results"]');
      if (!resultsRoot) return [];

      const results = [];
      const titleLinks = resultsRoot.querySelectorAll('a[data-qa="serp-item__title"]');

      for (const titleLink of titleLinks) {
        // Ignore any nested recommendation or "other vacancies" blocks if injected inside results
        if (
          titleLink.closest(
            '[data-qa*="recommended"], [data-qa*="similar"], [data-qa*="other-vacancies"]'
          )
        ) {
          continue;
        }

        const card = titleLink.closest('[data-qa="vacancy-serp__vacancy"]');
        const href = titleLink.getAttribute('href') || '';
        const title = (titleLink.textContent || '').trim();
        const companyEl = card?.querySelector('[data-qa="vacancy-serp__vacancy-employer"]');
        const salaryEl = card?.querySelector('[data-qa="vacancy-serp__vacancy-compensation"]');
        const addressEl = card?.querySelector('[data-qa="vacancy-serp__vacancy-address"]');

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
    let skippedByTitle = 0;

    for (const item of rawItems) {
      // Hard JS pre-filter BEFORE opening vacancy card or calling LLM
      if (!isBaristaTitle(item.title)) {
        skippedByTitle += 1;
        continue;
      }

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

    if (skippedByTitle > 0) {
      console.log(`[hh] Pre-filter skipped ${skippedByTitle} non-barista search cards.`);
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

      const title = textOf('h1[data-qa="vacancy-title"]');
      const company = textOf('[data-qa="vacancy-company-name"]');
      const salary = textOf('[data-qa="vacancy-salary"]');
      const location = textOf(
        '[data-qa="vacancy-view-raw-address"], [data-qa="vacancy-view-location"], [data-qa="vacancy-serp__vacancy-address"]'
      );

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

    const finalTitle = details.title || job.title;
    if (!isBaristaTitle(finalTitle)) {
      console.error('[hh] Blocked details extraction: h1[data-qa="vacancy-title"] is not a barista role.');
      return {
        ...job,
        title: finalTitle,
        description: '',
      };
    }

    return {
      ...job,
      title: finalTitle,
      company: details.company || job.company,
      salary: details.salary || job.salary,
      location: details.location || job.location,
      description: details.description || '',
    };
  },

  /**
   * Verifies live h1[data-qa="vacancy-title"] contains "бариста"/"barista" and clicks ONLY
   * the main card's [data-qa="vacancy-response-link-top"] button matching the current vacancy ID.
   * @param {import('playwright').Page} page
   * @param {string} coverLetter
   * @returns {Promise<'applied' | 'already_applied' | 'questionnaire_required' | 'manual_required' | 'aborted_title_mismatch' | 'failed'>}
   */
  async apply(page, coverLetter) {
    // Mandatory Guard 1: verify live h1[data-qa="vacancy-title"] on the open page before doing anything
    const h1Title = (
      await page
        .locator('h1[data-qa="vacancy-title"]')
        .first()
        .textContent()
        .catch(() => '')
    ).trim();

    if (!isBaristaTitle(h1Title)) {
      console.error(
        '[hh] ERROR: Aborting apply — h1[data-qa="vacancy-title"] does not contain "бариста"/"barista".'
      );
      return 'aborted_title_mismatch';
    }

    const urlIdMatch = page.url().match(/\/vacancy\/(\d+)/);
    const currentVacancyId = urlIdMatch ? urlIdMatch[1] : null;
    if (!currentVacancyId) {
      console.error('[hh] ERROR: Aborting apply — current URL is not a valid vacancy page.');
      return 'failed';
    }

    const confirmedLocator = page
      .locator('[data-qa="vacancy-response-link-view-topic"], [data-qa="vacancy-response-status"]')
      .or(page.getByText(/Резюме доставлено|Вы откликнулись|Отклик отправлен|Перейти к отклику/i));

    const attachLetterBtn = page
      .locator(
        '[data-qa="responded-success-attach-cover-letter-text"]:visible, [data-qa="vacancy-response-letter-toggle"]:visible'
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
          'button[data-qa="vacancy-response-letter-submit"]:visible, [data-qa="vacancy-response-submit-popup"]:visible'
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

    // Check if current vacancy was already responded to earlier
    if (await confirmedLocator.first().isVisible().catch(() => false)) {
      if (await submitPostApplyCoverLetter()) {
        console.log('[hh] Apply outcome: applied (cover letter attached to existing response)');
        return 'applied';
      }
      console.log('[hh] Apply outcome: already_applied');
      return 'already_applied';
    }

    // Mandatory Guard 2: select ONLY [data-qa="vacancy-response-link-top"] inside main vacancy header
    // and verify its href targets currentVacancyId (never similar/recommended vacancies at page bottom!).
    const topCandidates = page.locator('[data-qa="vacancy-response-link-top"]:visible');
    const candidateCount = await topCandidates.count().catch(() => 0);
    let applyBtn = null;

    for (let i = 0; i < candidateCount; i++) {
      const candidate = topCandidates.nth(i);
      const isValidHeaderBtn = await candidate
        .evaluate((el, expectedId) => {
          if (
            el.closest(
              '[data-qa="vacancy-serp__vacancy"], [data-qa*="similar"], [data-qa*="recommended"]'
            )
          ) {
            return false;
          }
          const href = el.getAttribute('href') || '';
          if (href && href.includes('vacancyId=') && !href.includes(`vacancyId=${expectedId}`)) {
            return false;
          }
          return true;
        }, currentVacancyId)
        .catch(() => false);

      if (isValidHeaderBtn) {
        applyBtn = candidate;
        break;
      }
    }

    if (!applyBtn) {
      console.log('[hh] Apply outcome: manual_required (verified header apply button not visible)');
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

    // If navigated to /applicant/vacancy_response, verify vacancyId in URL still matches currentVacancyId
    if (
      currentUrl.includes('vacancyId=') &&
      !currentUrl.includes(`vacancyId=${currentVacancyId}`)
    ) {
      console.error('[hh] ERROR: Aborting apply — response URL vacancyId mismatch.');
      return 'failed';
    }

    const questionsLocator = page.locator(
      '[data-qa="task-body"], [data-qa="employer-questions"], [data-qa*="task-question"] input, [data-qa*="task-question"] textarea, input[name^="task_"], textarea[name^="task_"]'
    );
    if (await questionsLocator.first().isVisible().catch(() => false)) {
      console.log('[hh] Apply outcome: questionnaire_required');
      return 'questionnaire_required';
    }

    // Flow 1: 1-click instant apply already succeeded — attach and send cover letter
    if (await confirmedLocator.first().isVisible().catch(() => false)) {
      const letterSent = await submitPostApplyCoverLetter();
      console.log(`[hh] Apply outcome: applied (instant=true, letterSent=${letterSent})`);
      return 'applied';
    }

    // Flow 2: Pre-apply modal or verified /applicant/vacancy_response page
    const modalVisible = await modalLocator.isVisible().catch(() => false);
    if (!modalVisible && !currentUrl.includes('/applicant/vacancy_response')) {
      console.log('[hh] Apply outcome: manual_required (no modal or response page opened)');
      return 'manual_required';
    }

    const scope = modalVisible ? modalLocator : page;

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

    const letterInput = scope
      .locator(
        'textarea[data-qa="vacancy-response-popup-form-letter-input"], textarea[name="letter"], textarea[name="text"], [data-qa="vacancy-response-letter-input"] textarea, textarea'
      )
      .first();

    if (!(await letterInput.isVisible().catch(() => false))) {
      const letterToggle = scope
        .locator(
          '[data-qa="vacancy-response-letter-toggle"]:visible, [data-qa="responded-success-attach-cover-letter-text"]:visible'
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

    // Scoped strictly to modal / response form — never generic page-wide "Откликнуться" links
    const submitBtn = scope
      .locator(
        '[data-qa="vacancy-response-submit-popup"]:visible, button[data-qa="vacancy-response-letter-submit"]:visible, button[type="submit"]:visible'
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
