# Barista Auto-Apply

Автономный парсер вакансий бариста (`hh.ru`, `avito.ru`, `rabota.ru`) с AI-фильтрацией, автооткликами и уведомлениями в Telegram, запускаемый через GitHub Actions каждые 30 минут через приватный прокси.

## Возможности
- Поиск свежих вакансий по запросу «бариста» на `hh.ru`, `avito.ru` и `rabota.ru`.
- Обход антибот-защиты через `playwright-extra` + `puppeteer-extra-plugin-stealth`.
- Весь браузерный трафик строго маршрутизируется через `PROXY_URL` (скрипт завершается с ошибкой, если `PROXY_URL` не задан).
- AI-оценка каждой новой вакансии по критериям из `criteria.md` через OpenAI-совместимый API или Gemini API со строгим JSON-ответом (`match`, `reason`, `cover_letter`).
- Автоматический отклик со вставкой сопроводительного письма и отправка уведомления в Telegram.
- Кэширование истории просмотренных вакансий (`seen_jobs.json`) между запусками через `actions/cache` без сохранения в git.

## Необходимые GitHub Secrets
Настройте секреты в репозитории (`Settings → Secrets and variables → Actions`):

- `PROXY_URL` — строка подключения к прокси (`http://user:pass@host:port`)
- `COOKIES_HH` — JSON-массив cookies для `hh.ru`
- `COOKIES_AVITO` — JSON-массив cookies для `avito.ru`
- `COOKIES_RABOTA` — JSON-массив cookies для `rabota.ru`
- `LLM_BASE_URL` — базовый URL LLM API (OpenAI-совместимый или Gemini API)
- `LLM_API_KEY` — API-ключ для LLM
- `LLM_MODEL` — название модели (например, `gpt-4o-mini` или `gemini-2.5-flash`)
- `TG_BOT_TOKEN` — токен Telegram-бота
- `TG_CHAT_ID` — ID чата для уведомлений

## Локальный запуск
1. Скопируйте `.env.example` в `.env` и заполните переменные.
2. Установите зависимости:
   ```bash
   npm install
   npx playwright install chromium
   ```
3. Запустите парсер:
   ```bash
   npm start
   ```
