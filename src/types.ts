/** Bindings, vars and secrets available to the Worker. */
export interface AppEnv {
  /** Workers AI binding (wrangler.jsonc → "ai"). */
  AI: Ai;
  /** Workers AI model id (wrangler.jsonc → vars). */
  AI_MODEL: string;
  /** Max tokens for one AI answer, as a string (wrangler.jsonc → vars). */
  AI_MAX_TOKENS: string;
  /** Workers AI text-to-image model id (wrangler.jsonc → vars). */
  IMAGE_MODEL: string;
  /** Diffusion steps for the image model, as a string (wrangler.jsonc → vars). */
  IMAGE_STEPS: string;
  /** Secret: bot token from @BotFather. Never log it. */
  TELEGRAM_BOT_TOKEN: string;
  /** Secret: value Telegram sends in X-Telegram-Bot-Api-Secret-Token. */
  TELEGRAM_WEBHOOK_SECRET: string;
}

/* Minimal subset of the Telegram Bot API types this bot uses. */

export interface TgUser {
  id: number;
  is_bot: boolean;
  first_name: string;
  username?: string;
}

export interface TgChat {
  id: number;
  type: "private" | "group" | "supergroup" | "channel";
}

export interface TgMessage {
  message_id: number;
  from?: TgUser;
  chat: TgChat;
  date: number;
  text?: string;
  // Any other content (photo, sticker, voice, document, ...) is treated as unsupported.
  [key: string]: unknown;
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  edited_message?: TgMessage;
  [key: string]: unknown;
}
