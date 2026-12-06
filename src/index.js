import { loadConfig, redactSecrets } from './config.js';
import { SeenJobsStore } from './storage.js';
import {
  launchProxyBrowser,
  launchFirefoxProxyBrowser,
  createStealthContext,
  createFirefoxStealthContext,
  humanDelay,
} from './browser.js';
import { evaluateJobWithLlm } from './llm.js';
import { sendTelegramNotification } from './telegram.js';
import { hhSource, isBaristaTitle } from './sources/hh.js';
import { avitoSource } from './sources/avito.js';
import { rabotaSource } from './sources/rabota.js';

const SOURCES = [hhSource, avitoSource, rabotaSource];

async function processSource(browser, sourceAdapter, cookies, store, config) {
  const stats = { checked: 0, matched: 0, applied: 0, skippedSeen: 0, errors: 0 };
  const proxyOverride =
    typeof sourceAdapter.selectProxy === 'function' ? sourceAdapter.selectProxy(config) : null;
  if (proxyOverride) {
    console.log(`[${sourceAdapter.name}] Routing traffic via dedicated source proxy.`);
  }

  let dedicatedBrowser = null;
  let context = null;

  try {
    if (sourceAdapter.engine === 'firefox') {
      dedicatedBrowser = await launchFirefoxProxyBrowser(proxyOverride || config.proxy);
      context = await createFirefoxStealthContext(dedicatedBrowser, cookies);
    } else {
      context = await createStealthContext(browser, cookies, proxyOverride);
    }

    const page = await context.newPage();
    page.setDefaultTimeout(30000);

    const list = await sourceAdapter.collectList(page, config.maxJobsPerSource);
    const freshJobs = [];
    for (const job of list) {
      if (store.has(job.id)) {
        stats.skippedSeen += 1;
      } else {
        freshJobs.push(job);
      }
    }

    console.log(
      `[${sourceAdapter.name}] Listed ${list.length} jobs (${freshJobs.length} new, ${stats.skippedSeen} already seen).`
    );

    for (const basicJob of freshJobs) {
      if (!isBaristaTitle(basicJob.title)) {
        store.mark(basicJob.id, { source: basicJob.source, matched: false, applied: 'non_barista_title' });
        continue;
      }

      try {
        const job = await sourceAdapter.extractDetails(page, basicJob);
        if (!isBaristaTitle(job.title)) {
          store.mark(job.id, { source: job.source, matched: false, applied: 'non_barista_title' });
          continue;
        }
        if (!job.description || job.description.length < 30) {
          store.mark(job.id, { source: job.source, matched: false, applied: 'empty_description' });
          continue;
        }

        const evaluation = await evaluateJobWithLlm(job, config.criteria, config.llm);
        stats.checked += 1;

        if (!evaluation.match) {
          store.mark(job.id, { source: job.source, matched: false, applied: 'rejected' });
          await humanDelay(600, 1200);
          continue;
        }

        stats.matched += 1;

        let applyStatus = 'dry_run';
        if (!config.dryRun) {
          if (cookies.length === 0) {
            applyStatus = 'manual_required';
          } else {
            applyStatus = await sourceAdapter.apply(page, evaluation.cover_letter);
          }
        }

        if (applyStatus === 'aborted_title_mismatch') {
          store.mark(job.id, { source: job.source, matched: false, applied: applyStatus });
          continue;
        }

        if (applyStatus === 'applied') {
          stats.applied += 1;
        }

        await sendTelegramNotification(config.telegram, job, evaluation, applyStatus);
        store.mark(job.id, { source: job.source, matched: true, applied: applyStatus });
        await humanDelay(1000, 2000);
      } catch (err) {
        stats.errors += 1;
        console.warn(`[${sourceAdapter.name}] Job processing error: ${redactSecrets(err.message)}`);
      }
    }
  } catch (err) {
    stats.errors += 1;
    console.warn(`[${sourceAdapter.name}] Source run error: ${redactSecrets(err.message)}`);
  } finally {
    if (context) {
      await context.close().catch(() => {});
    }
    if (dedicatedBrowser) {
      await dedicatedBrowser.close().catch(() => {});
    }
  }

  console.log(
    `[${sourceAdapter.name}] Checked ${stats.checked} jobs, matched ${stats.matched}, applied ${stats.applied}.`
  );
  return stats;
}

async function main() {
  const config = loadConfig();
  const store = new SeenJobsStore();
  let browser;

  const totals = { checked: 0, matched: 0, applied: 0, errors: 0 };

  try {
    console.log('[parser] Launching stealth browser via configured proxy...');
    browser = await launchProxyBrowser(config.proxy);

    for (const sourceAdapter of SOURCES) {
      const cookies = config.cookies[sourceAdapter.name] || [];
      if (cookies.length === 0) {
        console.log(`[${sourceAdapter.name}] No session cookies configured; auto-apply will fall back to Telegram alert.`);
      }
      const res = await processSource(browser, sourceAdapter, cookies, store, config);
      totals.checked += res.checked;
      totals.matched += res.matched;
      totals.applied += res.applied;
      totals.errors += res.errors;
    }
  } finally {
    store.save();
    if (browser) {
      await browser.close().catch(() => {});
    }
  }

  console.log(
    `[summary] Checked ${totals.checked} jobs, matched ${totals.matched}, applied ${totals.applied}, errors ${totals.errors}.`
  );
}

main().catch((err) => {
  console.error(`[fatal] ${redactSecrets(err.message)}`);
  process.exit(1);
});
