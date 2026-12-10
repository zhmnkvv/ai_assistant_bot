import { AiService } from "./ai";
import { BOT_COMMANDS, describeError, handleUpdate } from "./bot";
import { ImageService } from "./image";
import { log } from "./logger";
import { isValidAdminRequest, isValidWebhookRequest } from "./security";
import { TelegramClient } from "./telegram";
import type { AppEnv, TgUpdate } from "./types";

export const WEBHOOK_PATH = "/webhook";
const SERVICE_NAME = "ai-assistant-bot";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function createAi(env: AppEnv): AiService {
  const maxTokens = Number.parseInt(env.AI_MAX_TOKENS, 10);
  return new AiService(env.AI, {
    model: env.AI_MODEL,
    maxTokens: Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : 1024,
  });
}

/** Image generation must finish well inside the ~30 s that waitUntil allows after the response. */
export const IMAGE_TIMEOUT_MS = 20_000;
export const DEFAULT_IMAGE_MODEL = "@cf/black-forest-labs/flux-1-schnell";

function createImage(env: AppEnv): ImageService {
  const steps = Number.parseInt(env.IMAGE_STEPS, 10);
  return new ImageService(env.AI, {
    model: env.IMAGE_MODEL || DEFAULT_IMAGE_MODEL,
    steps: Number.isFinite(steps) && steps >= 1 && steps <= 8 ? steps : 4,
    timeoutMs: IMAGE_TIMEOUT_MS,
  });
}

export default {
  async fetch(request: Request, env: AppEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    try {
      // ---- Health check -------------------------------------------------
      if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
        return json({
          status: "ok",
          service: SERVICE_NAME,
          model: env.AI_MODEL,
          image_model: env.IMAGE_MODEL || DEFAULT_IMAGE_MODEL,
          webhook_path: WEBHOOK_PATH,
          configured: {
            ai_binding: Boolean(env.AI),
            telegram_bot_token: Boolean(env.TELEGRAM_BOT_TOKEN),
            webhook_secret: Boolean(env.TELEGRAM_WEBHOOK_SECRET),
          },
          time: new Date().toISOString(),
        });
      }

      // ---- Telegram webhook ---------------------------------------------
      if (url.pathname === WEBHOOK_PATH) {
        if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
        if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET) {
          log("error", "webhook_not_configured");
          return json({ error: "not_configured" }, 503);
        }
        if (!isValidWebhookRequest(request, env.TELEGRAM_WEBHOOK_SECRET)) {
          log("warn", "webhook_unauthorized");
          return json({ error: "unauthorized" }, 401);
        }

        let update: TgUpdate;
        try {
          update = (await request.json()) as TgUpdate;
        } catch {
          return json({ error: "invalid_json" }, 400);
        }
        if (typeof update?.update_id !== "number") return json({ error: "invalid_update" }, 400);

        // Answer Telegram right away; generate the reply in the background
        // so slow AI answers don't cause Telegram to retry the update.
        const deps = {
          telegram: new TelegramClient(env.TELEGRAM_BOT_TOKEN),
          ai: createAi(env),
          image: createImage(env),
        };
        ctx.waitUntil(handleUpdate(update, deps));
        return json({ ok: true });
      }

      // ---- Admin: register / inspect the webhook ------------------------
      // Protected by `Authorization: Bearer <TELEGRAM_WEBHOOK_SECRET>`, so the bot token
      // never has to leave Cloudflare to configure Telegram.
      if (url.pathname === "/admin/set-webhook" || url.pathname === "/admin/webhook-info") {
        if (!isValidAdminRequest(request, env.TELEGRAM_WEBHOOK_SECRET) || !env.TELEGRAM_BOT_TOKEN) {
          return json({ error: "unauthorized" }, 401);
        }
        const telegram = new TelegramClient(env.TELEGRAM_BOT_TOKEN);

        if (url.pathname === "/admin/set-webhook") {
          if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
          const webhookUrl = `${url.origin}${WEBHOOK_PATH}`;
          await telegram.call("setWebhook", {
            url: webhookUrl,
            secret_token: env.TELEGRAM_WEBHOOK_SECRET,
            allowed_updates: ["message"],
            drop_pending_updates: true,
          });
          await telegram.call("setMyCommands", { commands: BOT_COMMANDS });
          log("info", "webhook_registered", { url: webhookUrl });
        }

        const [me, info] = await Promise.all([
          telegram.call<{ username?: string; first_name: string }>("getMe"),
          telegram.call<Record<string, unknown>>("getWebhookInfo"),
        ]);
        return json({
          bot: { username: me.username, name: me.first_name, link: me.username ? `https://t.me/${me.username}` : null },
          webhook: info,
        });
      }

      return json({ error: "not_found" }, 404);
    } catch (err) {
      log("error", "request_failed", { path: url.pathname, error: describeError(err) });
      return json({ error: "internal_error" }, 500);
    }
  },
} satisfies ExportedHandler<AppEnv>;
