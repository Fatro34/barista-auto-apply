import { redactSecrets } from './config.js';

/**
 * Escapes HTML special characters for Telegram HTML parse_mode.
 * @param {string} text
 * @returns {string}
 */
function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

const STATUS_LABELS = {
  applied: 'Отклик отправлен (с сопроводительным письмом)',
  questionnaire_required: 'Требуется ручной отклик (анкета работодателя)',
  manual_required: 'Требуется ручной отклик',
  dry_run: 'DRY RUN (подходит, отклик не отправлялся)',
  already_applied: 'Отклик уже был отправлен ранее',
  failed: 'Не удалось отправить автоматически',
};

/**
 * Sends a Telegram notification for a matched vacancy.
 * Never logs message content, cover letters, or tokens to CI stdout.
 * @param {{ botToken: string, chatId: string }} tgConfig
 * @param {object} job
 * @param {{ match: boolean, schedules?: string, reason: string, cover_letter: string }} evaluation
 * @param {string} applyStatus
 */
export async function sendTelegramNotification(tgConfig, job, evaluation, applyStatus) {
  if (!tgConfig.botToken || !tgConfig.chatId) {
    return { sent: false, reason: 'missing_config' };
  }

  const statusText = STATUS_LABELS[applyStatus] || applyStatus;
  const schedulesText = evaluation.schedules || 'Не указаны в описании';
  const lines = [
    `<b>Подходящая вакансия (${escapeHtml(job.source)})</b>`,
    `<b>Вакансия:</b> ${escapeHtml(job.title || 'Бариста')}`,
    job.company ? `<b>Компания:</b> ${escapeHtml(job.company)}` : null,
    job.salary ? `<b>Зарплата:</b> ${escapeHtml(job.salary)}` : null,
    job.location ? `<b>Локация:</b> ${escapeHtml(job.location)}` : null,
    `<b>Статус:</b> ${escapeHtml(statusText)}`,
    `<b>Графики в описании:</b> ${escapeHtml(schedulesText)}`,
    evaluation.reason ? `<b>Почему подходит:</b> ${escapeHtml(evaluation.reason)}` : null,
    `\n<a href="${escapeHtml(job.url)}">Открыть вакансию</a>`,
  ]
    .filter(Boolean)
    .join('\n');

  const endpoint = `https://api.telegram.org/bot${tgConfig.botToken}/sendMessage`;

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: tgConfig.chatId,
        text: lines,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(15000),
    });

    if (!res.ok) {
      console.warn(`[telegram] Failed to send notification (HTTP ${res.status}).`);
      return { sent: false, reason: `http_${res.status}` };
    }

    return { sent: true };
  } catch (err) {
    console.warn(`[telegram] Notification error: ${redactSecrets(err.message)}`);
    return { sent: false, reason: 'network_error' };
  }
}
