import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_PATH = path.resolve(process.cwd(), 'seen_jobs.json');
const MAX_ENTRIES = 3000;

/**
 * Persistent storage for seen vacancy IDs/URLs (cached between CI runs).
 */
export class SeenJobsStore {
  /**
   * @param {string} [filePath]
   */
  constructor(filePath = DEFAULT_PATH) {
    this.filePath = filePath;
    this.entries = new Map();
    this.load();
  }

  load() {
    if (!fs.existsSync(this.filePath)) {
      return;
    }

    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      const jobs = raw && typeof raw.jobs === 'object' && raw.jobs !== null ? raw.jobs : {};
      for (const [id, meta] of Object.entries(jobs)) {
        this.entries.set(id, meta);
      }
    } catch {
      console.warn('[storage] Could not parse existing seen_jobs.json; starting with empty state.');
      this.entries.clear();
    }
  }

  /**
   * @param {string} id
   * @returns {boolean}
   */
  has(id) {
    return this.entries.has(id);
  }

  /**
   * @param {string} id
   * @param {{ source: string, matched: boolean, applied: string }} meta
   */
  mark(id, meta) {
    this.entries.set(id, {
      source: meta.source,
      matched: Boolean(meta.matched),
      applied: meta.applied || 'none',
      ts: new Date().toISOString(),
    });
  }

  save() {
    // Keep only the most recent MAX_ENTRIES records so cache stays compact
    const all = Array.from(this.entries.entries());
    const trimmed = all.length > MAX_ENTRIES ? all.slice(all.length - MAX_ENTRIES) : all;

    const payload = {
      updatedAt: new Date().toISOString(),
      count: trimmed.length,
      jobs: Object.fromEntries(trimmed),
    };

    fs.writeFileSync(this.filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  }
}
