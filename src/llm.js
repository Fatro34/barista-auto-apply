import { redactSecrets } from './config.js';

const SYSTEM_PROMPT = `Ты — помощник соискателя на позицию бариста.
Твоя задача: оценить описание вакансии строго по критериям из criteria.md и вернуть ТОЛЬКО валидный JSON-объект без markdown-обёрток и пояснений вне JSON.

Формат ответа (строго):
{"match": boolean, "schedules": "конкретное перечисление всех графиков и часов работы из описания или 'Не указаны в описании'", "reason": "кратко почему на русском (до 150 символов)", "cover_letter": "короткое сопроводительное письмо от первого лица на русском (2-3 предложения, без выдуманных ФИО/телефонов/ссылок; пустая строка если match=false)"}`;

/**
 * Extracts and validates the strict JSON response from LLM output.
 * @param {string} rawText
 * @returns {{ match: boolean, schedules: string, reason: string, cover_letter: string }}
 */
function parseLlmJson(rawText) {
  const cleaned = String(rawText || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  const candidate = firstBrace !== -1 && lastBrace > firstBrace ? cleaned.slice(firstBrace, lastBrace + 1) : cleaned;

  const data = JSON.parse(candidate);
  if (typeof data.match !== 'boolean') {
    throw new Error('LLM JSON missing boolean "match" field');
  }

  const schedules =
    typeof data.schedules === 'string' && data.schedules.trim()
      ? data.schedules.trim().slice(0, 300)
      : 'Не указаны в описании';

  return {
    match: data.match,
    schedules,
    reason: typeof data.reason === 'string' ? data.reason.trim().slice(0, 300) : '',
    cover_letter: data.match && typeof data.cover_letter === 'string' ? data.cover_letter.trim().slice(0, 800) : '',
  };
}

/**
 * Calls OpenAI-compatible chat completions endpoint.
 */
async function callOpenAiCompatible(llmConfig, userPrompt, useJsonMode = true) {
  const base = llmConfig.baseUrl.replace(/\/+$/, '');
  const endpoint = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;

  const body = {
    model: llmConfig.model,
    temperature: 0.2,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: userPrompt },
    ],
  };

  if (useJsonMode) {
    body.response_format = { type: 'json_object' };
  }

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${llmConfig.apiKey}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(45000),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    if (useJsonMode && res.status === 400) {
      return callOpenAiCompatible(llmConfig, userPrompt, false);
    }
    throw new Error(`LLM HTTP ${res.status}: ${redactSecrets(errBody).slice(0, 200)}`);
  }

  const json = await res.json();
  const content = json?.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error('LLM returned empty message content');
  }
  return content;
}

/**
 * Calls native Google Gemini generateContent endpoint.
 */
async function callNativeGemini(llmConfig, userPrompt) {
  const base = llmConfig.baseUrl.replace(/\/+$/, '');
  const modelPath = llmConfig.model.startsWith('models/') ? llmConfig.model : `models/${llmConfig.model}`;
  const endpoint = base.includes(':generateContent')
    ? base
    : `${base}/${modelPath}:generateContent`;

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': llmConfig.apiKey,
    },
    body: JSON.stringify({
      systemInstruction: {
        parts: [{ text: SYSTEM_PROMPT }],
      },
      contents: [
        {
          role: 'user',
          parts: [{ text: userPrompt }],
        },
      ],
      generationConfig: {
        temperature: 0.2,
        responseMimeType: 'application/json',
      },
    }),
    signal: AbortSignal.timeout(45000),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    throw new Error(`Gemini HTTP ${res.status}: ${redactSecrets(errBody).slice(0, 200)}`);
  }

  const json = await res.json();
  const content = json?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
  if (!content) {
    throw new Error('Gemini returned empty candidate content');
  }
  return content;
}

/**
 * Evaluates a barista vacancy against criteria.md using the configured LLM API.
 * @param {object} job
 * @param {string} criteria
 * @param {{ baseUrl: string, apiKey: string, model: string }} llmConfig
 * @returns {Promise<{ match: boolean, schedules: string, reason: string, cover_letter: string }>}
 */
export async function evaluateJobWithLlm(job, criteria, llmConfig) {
  if (!llmConfig.baseUrl || !llmConfig.apiKey || !llmConfig.model) {
    throw new Error('LLM_BASE_URL, LLM_API_KEY, and LLM_MODEL are required.');
  }

  const userPrompt = [
    '=== КРИТЕРИИ ОТБОРА (criteria.md) ===',
    criteria,
    '',
    '=== ВАКАНСИЯ ===',
    `Источник: ${job.source}`,
    `Название: ${job.title || 'Не указано'}`,
    `Компания: ${job.company || 'Не указана'}`,
    `Зарплата: ${job.salary || 'Не указана'}`,
    `Локация: ${job.location || 'Не указана'}`,
    'Описание:',
    String(job.description || '').slice(0, 6500),
  ].join('\n');

  const isNativeGemini =
    llmConfig.baseUrl.includes('generativelanguage.googleapis.com') &&
    !llmConfig.baseUrl.includes('/openai');

  const rawContent = isNativeGemini
    ? await callNativeGemini(llmConfig, userPrompt)
    : await callOpenAiCompatible(llmConfig, userPrompt, true);

  return parseLlmJson(rawContent);
}
