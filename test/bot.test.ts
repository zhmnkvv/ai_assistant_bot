import { beforeEach, describe, expect, it, vi } from "vitest";
import { AiService, AiUnavailableError } from "../src/ai";
import { handleUpdate, parseCommand } from "../src/bot";
import { MAX_INPUT_LENGTH, messages } from "../src/messages";
import { TelegramApiError } from "../src/telegram";
import type { TgUpdate } from "../src/types";

const MODEL = "@cf/test/model";

function makeDeps(reply: (text: string) => Promise<string> = async () => "AI answer") {
  const sent: { chatId: number; text: string }[] = [];
  const telegram = {
    sendText: vi.fn(async (chatId: number, text: string) => {
      sent.push({ chatId, text });
    }),
    sendTyping: vi.fn(async () => {}),
    sendAction: vi.fn(async () => {}),
    sendPhoto: vi.fn(async () => {}),
  };
  const ai = {
    model: MODEL,
    reply: vi.fn(reply),
    translateImagePrompt: vi.fn(async (text: string) => ({ prompt: text, translated: false })),
  };
  const image = { model: "@cf/test/image", generate: vi.fn(async () => new Uint8Array(200)) };
  return { deps: { telegram, ai, image }, sent, telegram, ai, image };
}

function update(message: Record<string, unknown>): TgUpdate {
  return {
    update_id: 1,
    message: {
      message_id: 10,
      date: 0,
      chat: { id: 42, type: "private" },
      from: { id: 7, is_bot: false, first_name: "Аня" },
      ...message,
    },
  } as TgUpdate;
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("parseCommand", () => {
  it("parses commands with and without bot mention", () => {
    expect(parseCommand("/start")).toBe("start");
    expect(parseCommand("/help@MyBot")).toBe("help");
    expect(parseCommand("/About extra args")).toBe("about");
    expect(parseCommand("hello /start")).toBeNull();
    expect(parseCommand("/")).toBeNull();
  });
});

describe("handleUpdate", () => {
  it("/start greets the user by name", async () => {
    const { deps, sent, ai } = makeDeps();
    await handleUpdate(update({ text: "/start" }), deps);
    expect(sent).toEqual([{ chatId: 42, text: messages.start("Аня") }]);
    expect(ai.reply).not.toHaveBeenCalled();
  });

  it("/help and /about reply with static texts", async () => {
    const { deps, sent } = makeDeps();
    await handleUpdate(update({ text: "/help" }), deps);
    await handleUpdate(update({ text: "/about" }), deps);
    expect(sent[0]!.text).toBe(messages.help);
    expect(sent[1]!.text).toBe(messages.about(MODEL));
    expect(sent[1]!.text).toContain(MODEL);
  });

  it("unknown command gets a hint", async () => {
    const { deps, sent } = makeDeps();
    await handleUpdate(update({ text: "/foo" }), deps);
    expect(sent[0]!.text).toBe(messages.unknownCommand);
  });

  it("plain text goes to AI and the answer is sent", async () => {
    const { deps, sent, ai, telegram } = makeDeps(async () => "42 — это ответ");
    await handleUpdate(update({ text: "  Сколько будет 6*7?  " }), deps);
    expect(ai.reply).toHaveBeenCalledWith("Сколько будет 6*7?");
    expect(telegram.sendTyping).toHaveBeenCalledWith(42);
    expect(sent).toEqual([{ chatId: 42, text: "42 — это ответ" }]);
  });

  it("empty / whitespace text is rejected without calling AI", async () => {
    const { deps, sent, ai } = makeDeps();
    await handleUpdate(update({ text: "   \n " }), deps);
    expect(sent[0]!.text).toBe(messages.emptyText);
    expect(ai.reply).not.toHaveBeenCalled();
  });

  it("non-text messages get the 'unsupported' reply", async () => {
    const { deps, sent, ai } = makeDeps();
    await handleUpdate(update({ photo: [{ file_id: "x" }] }), deps);
    await handleUpdate(update({ sticker: { file_id: "y" } }), deps);
    expect(sent.map((s) => s.text)).toEqual([messages.unsupported, messages.unsupported]);
    expect(ai.reply).not.toHaveBeenCalled();
  });

  it("service messages are ignored silently", async () => {
    const { deps, sent } = makeDeps();
    await handleUpdate(update({ new_chat_members: [] }), deps);
    expect(sent).toEqual([]);
  });

  it("too long messages are rejected", async () => {
    const { deps, sent, ai } = makeDeps();
    await handleUpdate(update({ text: "a".repeat(MAX_INPUT_LENGTH + 1) }), deps);
    expect(sent[0]!.text).toBe(messages.tooLong(MAX_INPUT_LENGTH + 1));
    expect(ai.reply).not.toHaveBeenCalled();
  });

  it("AI failure produces a friendly 'AI unavailable' message", async () => {
    const { deps, sent } = makeDeps(async () => {
      throw new AiUnavailableError("boom");
    });
    await handleUpdate(update({ text: "привет" }), deps);
    expect(sent).toEqual([{ chatId: 42, text: messages.aiUnavailable }]);
  });

  it("a failing typing indicator does not block the answer", async () => {
    const { deps, sent, telegram } = makeDeps();
    telegram.sendTyping.mockRejectedValueOnce(new TelegramApiError("sendChatAction", 400, "bad"));
    await handleUpdate(update({ text: "привет" }), deps);
    expect(sent).toEqual([{ chatId: 42, text: "AI answer" }]);
  });

  it("Telegram send errors are caught and logged, never thrown", async () => {
    const { deps, telegram } = makeDeps();
    telegram.sendText.mockRejectedValue(new TelegramApiError("sendMessage", 403, "Forbidden: bot was blocked by the user"));
    await expect(handleUpdate(update({ text: "/start" }), deps)).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalled();
  });

  it("ignores updates without message and messages from bots", async () => {
    const { deps, sent } = makeDeps();
    await handleUpdate({ update_id: 2, edited_message: update({ text: "x" }).message }, deps);
    await handleUpdate(update({ text: "hi", from: { id: 1, is_bot: true, first_name: "Bot" } }), deps);
    expect(sent).toEqual([]);
  });
});

describe("AiService", () => {
  it("sends system prompt + user message and returns the response", async () => {
    const run = vi.fn(async () => ({ response: "  hello  " }));
    const service = new AiService({ run }, { model: MODEL, maxTokens: 100, systemPrompt: "SYS" });
    await expect(service.reply("hi")).resolves.toBe("hello");
    expect(run).toHaveBeenCalledWith(MODEL, {
      messages: [
        { role: "system", content: "SYS" },
        { role: "user", content: "hi" },
      ],
      max_tokens: 100,
    });
  });

  it("wraps binding errors and empty answers in AiUnavailableError", async () => {
    const failing = new AiService({ run: async () => Promise.reject(new Error("quota")) }, { model: MODEL, maxTokens: 1 });
    await expect(failing.reply("hi")).rejects.toBeInstanceOf(AiUnavailableError);
    const empty = new AiService({ run: async () => ({ response: "" }) }, { model: MODEL, maxTokens: 1 });
    await expect(empty.reply("hi")).rejects.toBeInstanceOf(AiUnavailableError);
  });
});
