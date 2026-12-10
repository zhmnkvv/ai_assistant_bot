# AI Assistant Bot — Telegram + Cloudflare Workers

Универсальный AI-ассистент для Telegram. Работает в облаке на **Cloudflare Workers**,
ответы генерирует **Cloudflare Workers AI** (без внешних платных API и сторонних ключей).

- Бот: [@zetsssAi_bot](https://t.me/zetsssAi_bot)
- Worker: `https://ai-assistant-bot.ai-assistant-bot.workers.dev`
- Проверка состояния: `GET /health`

## Возможности

| Что написать | Что сделает бот |
|---|---|
| `/start` | приветствие и краткое описание возможностей |
| `/help` | инструкция по использованию |
| `/about` | информация о боте и модели |
| любой текстовый вопрос | ответ текстовой модели (Llama 3.3 70B) |
| `/image космический кот` / `/image a cosmic cat` | изображение по описанию (FLUX.1 [schnell]) |
| «Создай изображение космического кота», «Нарисуй закат над горами», «Draw a cosmic cat», «Generate an image of a castle» | тоже изображение |
| «Как нарисовать кота?» | обычный текстовый ответ — вопросы *об* изображениях не запускают генерацию |
| фото, стикер, голосовое, файл | вежливое сообщение, что поддерживается только текст |

Генерация изображений запускается только если сообщение **начинается** с просьбы
(«нарисуй…», «создай/сгенерируй/сделай изображение|картинку|рисунок…», «draw…», «generate/create an image…»)
или с команды `/image`. Русское описание перед генерацией переводится на английский той же
текстовой моделью (FLUX лучше понимает английский); если перевод не удался — используется исходное описание.
В подписи к картинке остаётся исходный текст пользователя.

### Обработка ошибок

- AI недоступен / превышен дневной лимит → «AI сейчас временно недоступен…».
- Генерация изображения дольше 20 с → сообщение о тайм-ауте; ошибка модели → «Генерация изображений временно недоступна…».
- Telegram не принял фото → короткое извинение текстом.
- Пустое сообщение, `/image` без описания, слишком длинный текст (>4000 символов, описание картинки >2048) → подсказка.
- Ошибки ветки изображений изолированы: обычные текстовые ответы продолжают работать.

## Архитектура

```
Telegram ──POST /webhook──▶ Cloudflare Worker (src/index.ts)
   ▲        X-Telegram-Bot-Api-Secret-Token    │ проверка секрета → 200 OK сразу
   │                                           │ ctx.waitUntil(обработка)
   │                                           ▼
   │                                    src/bot.ts — маршрутизация
   │                     ┌───────────────┬───────┴─────────┬───────────────┐
   │              команды         запрос картинки     обычный текст    не текст
   │           /start /help /about  (image-intent.ts)    │
   │                              перевод (ai.ts) ─┐     ▼
   │                              image.ts ── Workers AI (env.AI) ── ai.ts
   │                                    │                     │
   └──── sendPhoto / sendMessage ◀── src/telegram.ts ◀────────┘
```

| Файл | Назначение |
|---|---|
| `src/index.ts` | HTTP-роутер: `/health`, `/webhook`, `/admin/*` |
| `src/bot.ts` | обработчик апдейтов: команды, текст, изображения, ошибки |
| `src/ai.ts` | сервис текстового AI (ответы, перевод описаний) |
| `src/image.ts` | сервис генерации изображений (Workers AI text-to-image) |
| `src/image-intent.ts` | распознавание запросов на изображение |
| `src/telegram.ts` | клиент Telegram Bot API (`sendMessage`, `sendPhoto`, `sendChatAction`) |
| `src/prompts/system-prompt.ts` | **system prompt ассистента** — редактируется без изменения логики |
| `src/prompts/image-translate-prompt.ts` | промпт перевода описаний для модели изображений |
| `src/messages.ts` | все тексты для пользователя |
| `src/security.ts` | проверка секрета webhook и admin-доступа (constant-time) |
| `src/logger.ts` | JSON-логи без секретов и текстов пользователей |
| `wrangler.jsonc` | конфигурация Worker, AI binding, переменные |

### HTTP endpoints

| Метод и путь | Доступ | Назначение |
|---|---|---|
| `GET /health` | публичный | статус, модели, какие секреты заданы (без значений) |
| `POST /webhook` | только Telegram (заголовок `X-Telegram-Bot-Api-Secret-Token`) | приём апдейтов |
| `POST /admin/set-webhook` | `Authorization: Bearer <TELEGRAM_WEBHOOK_SECRET>` | регистрирует webhook и список команд |
| `GET /admin/webhook-info` | то же | `getMe` + `getWebhookInfo` |

Admin-endpoints позволяют настроить Telegram, не вынося токен бота из Cloudflare.

## Модели и стоимость

| Назначение | Модель | Переменная |
|---|---|---|
| Текст и перевод | `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | `AI_MODEL` |
| Изображения | `@cf/black-forest-labs/flux-1-schnell` (4 шага) | `IMAGE_MODEL`, `IMAGE_STEPS` |

Workers AI даёт **10 000 нейронов в день бесплатно** (сброс в 00:00 UTC). FLUX.1 [schnell]:
4,8 нейрона за плитку 512×512 + 9,6 нейрона за шаг — примерно 58 нейронов за картинку 1024×1024.
На бесплатном тарифе Workers при исчерпании лимита запросы к AI возвращают ошибку (бот сообщит об этом),
списаний нет. На Workers Paid сверх лимита — $0.011 за 1000 нейронов.

## Безопасность и приватность

- Токен бота хранится **только** как Cloudflare Secret `TELEGRAM_BOT_TOKEN`; в коде, README и Git его нет.
- Каждый webhook-запрос проверяется по секрету `TELEGRAM_WEBHOOK_SECRET` (иначе `401`).
- История переписки, описания и изображения **не сохраняются**: всё живёт только в памяти на время запроса.
- В логи пишутся только события, модель, длительность и размеры — без текстов сообщений, описаний, изображений, токенов.
- `.dev.vars`, `.env`, `node_modules`, `.wrangler` исключены через `.gitignore`.

## Локальная разработка

Требуется Node.js 20+.

```bash
npm install
npm run typecheck   # TypeScript
npm test            # Vitest (unit + интеграционные тесты Worker)
npm run build       # production-сборка (wrangler deploy --dry-run)
```

Локальный запуск (`npm run dev`) требует `.dev.vars` — скопируйте `.dev.vars.example` и подставьте значения.
Обратите внимание: вызовы Workers AI из `wrangler dev` тоже расходуют дневной лимит аккаунта.
Telegram не может достучаться до `localhost`, поэтому для реальных сообщений используйте развёрнутый Worker.

После изменения `wrangler.jsonc` обновите типы: `npm run types`.

## Развёртывание в Cloudflare

```bash
npx wrangler login                                  # вход в аккаунт Cloudflare (в браузере)
npx wrangler deploy                                 # развернуть Worker
npx wrangler secret put TELEGRAM_BOT_TOKEN          # вставить токен от @BotFather в интерактивный запрос
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET     # случайная строка A-Z a-z 0-9 _ - (до 256 символов)
```

Регистрация webhook (Worker сам вызовет `setWebhook` и `setMyCommands`):

```bash
curl -X POST -H "Authorization: Bearer <TELEGRAM_WEBHOOK_SECRET>" \
  https://ai-assistant-bot.ai-assistant-bot.workers.dev/admin/set-webhook
```

Проверка:

```bash
curl https://ai-assistant-bot.ai-assistant-bot.workers.dev/health
curl -H "Authorization: Bearer <TELEGRAM_WEBHOOK_SECRET>" \
  https://ai-assistant-bot.ai-assistant-bot.workers.dev/admin/webhook-info
npx wrangler tail ai-assistant-bot                  # живые логи
```

Workers AI отдельно подключать не нужно: binding `AI` объявлен в `wrangler.jsonc` и доступен на бесплатном тарифе.
