import { AiService, AiUnavailableError } from "./ai";
import { IMAGE_PROMPT_MAX_LENGTH, ImageService } from "./image";
import { detectImageIntent, hasCyrillic, type ImageIntent } from "./image-intent";
import { log } from "./logger";
import { MAX_INPUT_LENGTH, messages } from "./messages";
import { TelegramApiError, TelegramClient } from "./telegram";
import { TimeoutError } from "./timeout";
import type { TgMessage, TgUpdate } from "./types";

export interface BotDeps {
  telegram: Pick<TelegramClient, "sendText" | "sendTyping" | "sendAction" | "sendPhoto">;
  ai: Pick<AiService, "reply" | "model" | "translateImagePrompt">;
  image: Pick<ImageService, "generate" | "model">;
}

/** Time budget for translating a Russian description before image generation. */
export const TRANSLATE_TIMEOUT_MS = 8_000;

/** Message fields that mean "the user sent something that is not text". */
const NON_TEXT_CONTENT = [
  "photo",
  "video",
  "video_note",
  "voice",
  "audio",
  "document",
  "sticker",
  "animation",
  "location",
  "venue",
  "contact",
  "poll",
  "dice",
  "story",
] as const;

export const BOT_COMMANDS = [
  { command: "start", description: "Приветствие и возможности бота" },
  { command: "help", description: "Как пользоваться ботом" },
  { command: "about", description: "Информация о боте" },
  { command: "image", description: "Создать изображение по описанию" },
];

/** Parses "/cmd@BotName args" → "cmd". Returns null for non-commands. */
export function parseCommand(text: string): string | null {
  const match = /^\/([a-zA-Z0-9_]+)(?:@\w+)?(?:\s|$)/.exec(text.trim());
  return match ? match[1]!.toLowerCase() : null;
}

/** Handles one Telegram update. Never throws: all errors are logged and, if possible, reported to the user. */
export async function handleUpdate(update: TgUpdate, deps: BotDeps): Promise<void> {
  const message = update.message;
  if (!message) {
    // edited messages, channel posts, callbacks etc. are not used by this bot
    log("info", "update_ignored", { update_id: update.update_id });
    return;
  }
  if (message.from?.is_bot) return;

  const chatId = message.chat.id;
  try {
    await handleMessage(message, deps);
  } catch (err) {
    log("error", "update_failed", { update_id: update.update_id, error: describeError(err) });
    if (!(err instanceof TelegramApiError)) {
      await safeSend(deps, chatId, messages.internalError);
    }
  }
}

async function handleMessage(message: TgMessage, deps: BotDeps): Promise<void> {
  const chatId = message.chat.id;
  const text = message.text;

  if (text === undefined) {
    const kind = NON_TEXT_CONTENT.find((key) => key in message);
    if (kind) {
      log("info", "unsupported_message", { kind });
      await deps.telegram.sendText(chatId, messages.unsupported, message.message_id);
    }
    // service messages (user joined, pinned message, ...) are ignored silently
    return;
  }

  const trimmed = text.trim();
  if (trimmed.length === 0) {
    await deps.telegram.sendText(chatId, messages.emptyText, message.message_id);
    return;
  }

  // Explicit image requests ("/image …", "Нарисуй …", "Draw …") go to the image model.
  // Everything else — including questions about images — goes to the text AI below.
  const imageIntent = detectImageIntent(trimmed);
  if (imageIntent) {
    await handleImageRequest(message, imageIntent, deps);
    return;
  }

  const command = parseCommand(trimmed);
  if (command !== null) {
    log("info", "command", { command });
    await deps.telegram.sendText(chatId, commandReply(command, message, deps));
    return;
  }

  if (trimmed.length > MAX_INPUT_LENGTH) {
    await deps.telegram.sendText(chatId, messages.tooLong(trimmed.length), message.message_id);
    return;
  }

  // "typing…" indicator is cosmetic: a failure here must not block the answer
  await deps.telegram.sendTyping(chatId).catch((err: unknown) => {
    log("warn", "typing_failed", { error: describeError(err) });
  });

  let answer: string;
  const started = Date.now();
  try {
    answer = await deps.ai.reply(trimmed);
    log("info", "ai_reply", { model: deps.ai.model, ms: Date.now() - started, chars: answer.length });
  } catch (err) {
    log("error", "ai_failed", { model: deps.ai.model, ms: Date.now() - started, error: describeError(err) });
    await deps.telegram.sendText(chatId, messages.aiUnavailable, message.message_id);
    return;
  }

  await deps.telegram.sendText(chatId, answer, message.message_id);
}

/**
 * Image branch. Fully isolated from the text answers: every failure here ends with a
 * message to the user and never affects how ordinary text messages are processed.
 * Neither the description nor the image is stored or logged (only lengths/sizes).
 */
async function handleImageRequest(message: TgMessage, intent: ImageIntent, deps: BotDeps): Promise<void> {
  const chatId = message.chat.id;
  const replyTo = message.message_id;

  if (intent.kind === "image_empty") {
    await deps.telegram.sendText(chatId, messages.imageEmpty, replyTo);
    return;
  }

  const description = intent.prompt;
  if (description.length > IMAGE_PROMPT_MAX_LENGTH) {
    await deps.telegram.sendText(chatId, messages.imagePromptTooLong(description.length, IMAGE_PROMPT_MAX_LENGTH), replyTo);
    return;
  }

  await deps.telegram.sendAction(chatId, "upload_photo").catch((err: unknown) => {
    log("warn", "upload_action_failed", { error: describeError(err) });
  });

  const started = Date.now();
  const { prompt, translated } = hasCyrillic(description)
    ? await deps.ai.translateImagePrompt(description, TRANSLATE_TIMEOUT_MS)
    : { prompt: description, translated: false };

  let image: Uint8Array;
  try {
    image = await deps.image.generate(prompt);
  } catch (err) {
    const timedOut = err instanceof TimeoutError;
    log("error", timedOut ? "image_timeout" : "image_failed", {
      model: deps.image.model,
      ms: Date.now() - started,
      prompt_chars: prompt.length,
      error: describeError(err),
    });
    await deps.telegram.sendText(chatId, timedOut ? messages.imageTimeout : messages.imageUnavailable, replyTo);
    return;
  }

  try {
    await deps.telegram.sendPhoto(chatId, image, messages.imageCaption(description), replyTo);
  } catch (err) {
    log("error", "image_send_failed", { error: describeError(err), bytes: image.length });
    await safeSend(deps, chatId, messages.imageSendFailed);
    return;
  }

  log("info", "image_sent", {
    model: deps.image.model,
    ms: Date.now() - started,
    prompt_chars: description.length,
    translated,
    bytes: image.length,
  });
}

function commandReply(command: string, message: TgMessage, deps: BotDeps): string {
  switch (command) {
    case "start":
      return messages.start(message.from?.first_name);
    case "help":
      return messages.help;
    case "about":
      return messages.about(deps.ai.model);
    default:
      return messages.unknownCommand;
  }
}

async function safeSend(deps: BotDeps, chatId: number, text: string): Promise<void> {
  try {
    await deps.telegram.sendText(chatId, text);
  } catch (err) {
    log("error", "fallback_send_failed", { error: describeError(err) });
  }
}

export function describeError(err: unknown): string {
  if (err instanceof TelegramApiError) return `${err.name}: ${err.method} ${err.status} ${err.description}`;
  if (err instanceof AiUnavailableError) return `${err.name}: ${err.message}`;
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return String(err);
}
