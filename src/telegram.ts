/**
 * Thin client for the Telegram Bot API.
 * The bot token is part of the request URL, so URLs are never logged:
 * errors carry only the method name, HTTP status and Telegram's description.
 */

export const TELEGRAM_MAX_MESSAGE_LENGTH = 4096;

export class TelegramApiError extends Error {
  constructor(
    readonly method: string,
    readonly status: number,
    readonly description: string,
  ) {
    super(`Telegram API ${method} failed: ${status} ${description}`);
    this.name = "TelegramApiError";
  }
}

interface TgResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
}

export class TelegramClient {
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly token: string,
    fetchImpl?: typeof fetch,
  ) {
    // In Workers, calling the global fetch as a method of another object
    // (this.fetchImpl(...)) throws "Illegal invocation", so wrap it.
    this.fetchImpl = fetchImpl ?? ((input, init) => fetch(input, init));
  }

  async call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    return this.request<T>(method, {
      headers: { "content-type": "application/json" },
      body: JSON.stringify(params),
    });
  }

  private async request<T>(method: string, init: { headers?: Record<string, string>; body: BodyInit }): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`https://api.telegram.org/bot${this.token}/${method}`, {
        method: "POST",
        ...init,
      });
    } catch (err) {
      throw new TelegramApiError(method, 0, err instanceof Error ? err.message : "network error");
    }

    let data: TgResponse<T>;
    try {
      data = (await res.json()) as TgResponse<T>;
    } catch {
      throw new TelegramApiError(method, res.status, "invalid JSON in response");
    }

    if (!res.ok || !data.ok) {
      throw new TelegramApiError(method, data.error_code ?? res.status, data.description ?? "unknown error");
    }
    return data.result as T;
  }

  /** Sends text as plain text (no parse_mode), split into Telegram-sized chunks. */
  async sendText(chatId: number, text: string, replyTo?: number): Promise<void> {
    const chunks = splitMessage(text);
    for (const [i, chunk] of chunks.entries()) {
      await this.call("sendMessage", {
        chat_id: chatId,
        text: chunk,
        link_preview_options: { is_disabled: true },
        ...(i === 0 && replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
      });
    }
  }

  /** Uploads an image (bytes in memory, nothing stored) via multipart/form-data. */
  async sendPhoto(chatId: number, photo: Uint8Array, caption?: string, replyTo?: number): Promise<void> {
    const form = new FormData();
    form.append("chat_id", String(chatId));
    form.append("photo", new Blob([photo], { type: "image/jpeg" }), "image.jpg");
    if (caption) form.append("caption", truncate(caption, TELEGRAM_MAX_CAPTION_LENGTH));
    if (replyTo) {
      form.append("reply_parameters", JSON.stringify({ message_id: replyTo, allow_sending_without_reply: true }));
    }
    // no content-type header: fetch sets multipart boundary itself
    await this.request("sendPhoto", { body: form });
  }

  async sendTyping(chatId: number): Promise<void> {
    await this.sendAction(chatId, "typing");
  }

  async sendAction(chatId: number, action: "typing" | "upload_photo"): Promise<void> {
    await this.call("sendChatAction", { chat_id: chatId, action });
  }
}

export const TELEGRAM_MAX_CAPTION_LENGTH = 1024;

export function truncate(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

/** Splits text into chunks ≤ limit, preferring paragraph, line and word boundaries. */
export function splitMessage(text: string, limit = TELEGRAM_MAX_MESSAGE_LENGTH): string[] {
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    let cut = window.lastIndexOf("\n\n");
    if (cut < limit / 2) cut = window.lastIndexOf("\n");
    if (cut < limit / 2) cut = window.lastIndexOf(" ");
    if (cut < limit / 2) cut = limit;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks;
}
