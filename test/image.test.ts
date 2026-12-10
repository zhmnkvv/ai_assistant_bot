import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AiService } from "../src/ai";
import { handleUpdate } from "../src/bot";
import { decodeBase64, IMAGE_PROMPT_MAX_LENGTH, ImageGenerationError, ImageService } from "../src/image";
import { detectImageIntent, hasCyrillic } from "../src/image-intent";
import { messages } from "../src/messages";
import { TelegramApiError, TelegramClient } from "../src/telegram";
import { TimeoutError } from "../src/timeout";
import type { TgUpdate } from "../src/types";

const JPEG_BYTES = new Uint8Array(300).map((_, i) => (i * 7) % 256);
const JPEG_BASE64 = btoa(String.fromCharCode(...JPEG_BYTES));

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
describe("detectImageIntent", () => {
  it.each([
    ["/image космический кот", "космический кот"],
    ["/image a cosmic cat", "a cosmic cat"],
    ["/image@zetsssAi_bot закат", "закат"],
    ["Нарисуй космического кота", "космического кота"],
    ["нарисуй мне картинку: кот в скафандре", "кот в скафандре"],
    ["Пожалуйста, нарисуй дракона", "дракона"],
    ["Создай изображение космического кота", "космического кота"],
    ["Сгенерируй картинку с закатом над морем", "закатом над морем"],
    ["Сделай рисунок леса", "леса"],
    ["Draw a cosmic cat", "a cosmic cat"],
    ["draw me a picture of a castle", "a castle"],
    ["Generate an image of a cosmic cat", "a cosmic cat"],
    ["Create a picture of mountains at dawn", "mountains at dawn"],
  ])("%s → image: %s", (text, prompt) => {
    expect(detectImageIntent(text)).toEqual({ kind: "image", prompt });
  });

  it.each(["/image", "/image   ", "Нарисуй", "нарисуй мне картинку", "Draw", "Generate an image"])(
    "%s → image_empty",
    (text) => {
      expect(detectImageIntent(text)).toEqual({ kind: "image_empty" });
    },
  );

  it.each([
    "Как нарисовать кота?",
    "Что такое изображение в формате JPEG?",
    "Объясни, как работает генерация изображений",
    "Создай план на неделю",
    "Сгенерируй пароль",
    "Сделай перевод текста",
    "How do I draw a cat?",
    "What is an image?",
    "Create a todo list",
    "Рисунок Пикассо — расскажи о нём",
    "/images",
    "/start",
  ])("%s → not an image request", (text) => {
    expect(detectImageIntent(text)).toBeNull();
  });

  it("detects Cyrillic", () => {
    expect(hasCyrillic("космический кот")).toBe(true);
    expect(hasCyrillic("a cosmic cat")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
describe("ImageService", () => {
  it("calls the model with prompt + steps and decodes base64", async () => {
    const run = vi.fn(async () => ({ image: JPEG_BASE64 }));
    const service = new ImageService({ run }, { model: "@cf/test/flux", steps: 4, timeoutMs: 1000 });
    const bytes = await service.generate("  a cosmic cat  ");
    expect(run).toHaveBeenCalledWith("@cf/test/flux", { prompt: "a cosmic cat", steps: 4 });
    expect(Array.from(bytes)).toEqual(Array.from(JPEG_BYTES));
  });

  it("truncates prompts to the model limit", async () => {
    const run = vi.fn(async () => ({ image: JPEG_BASE64 }));
    const service = new ImageService({ run }, { model: "m", steps: 4, timeoutMs: 1000 });
    await service.generate("x".repeat(IMAGE_PROMPT_MAX_LENGTH + 50));
    const calls = run.mock.calls as unknown as [string, { prompt: string }][];
    expect(calls[0]![1].prompt).toHaveLength(IMAGE_PROMPT_MAX_LENGTH);
  });

  it("throws TimeoutError when the model is too slow", async () => {
    vi.useFakeTimers();
    const service = new ImageService({ run: () => new Promise(() => {}) }, { model: "m", steps: 4, timeoutMs: 20_000 });
    const result = service.generate("cat").catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(20_001);
    expect(await result).toBeInstanceOf(TimeoutError);
  });

  it("wraps model errors, empty and broken results in ImageGenerationError", async () => {
    const opts = { model: "m", steps: 4, timeoutMs: 1000 };
    await expect(new ImageService({ run: async () => Promise.reject(new Error("3036: daily limit")) }, opts).generate("cat"))
      .rejects.toBeInstanceOf(ImageGenerationError);
    await expect(new ImageService({ run: async () => ({}) }, opts).generate("cat")).rejects.toBeInstanceOf(ImageGenerationError);
    await expect(new ImageService({ run: async () => ({ image: "%%%" }) }, opts).generate("cat")).rejects.toBeInstanceOf(
      ImageGenerationError,
    );
    await expect(new ImageService({ run: async () => ({ image: "AAAA" }) }, opts).generate("cat")).rejects.toBeInstanceOf(
      ImageGenerationError,
    );
  });

  it("decodeBase64 accepts data URLs", () => {
    expect(Array.from(decodeBase64(`data:image/jpeg;base64,${btoa("abc")}`))).toEqual([97, 98, 99]);
  });
});

// ---------------------------------------------------------------------------
describe("AiService.translateImagePrompt", () => {
  it("returns the model's English translation", async () => {
    const run = vi.fn(async () => ({ response: '"A cosmic cat in a spacesuit"' }));
    const ai = new AiService({ run }, { model: "llama", maxTokens: 100 });
    await expect(ai.translateImagePrompt("космический кот в скафандре", 1000)).resolves.toEqual({
      prompt: "A cosmic cat in a spacesuit",
      translated: true,
    });
  });

  it("falls back to the original text on error, empty answer or timeout", async () => {
    const failing = new AiService({ run: async () => Promise.reject(new Error("down")) }, { model: "l", maxTokens: 1 });
    await expect(failing.translateImagePrompt("кот", 1000)).resolves.toEqual({ prompt: "кот", translated: false });

    const empty = new AiService({ run: async () => ({ response: "" }) }, { model: "l", maxTokens: 1 });
    await expect(empty.translateImagePrompt("кот", 1000)).resolves.toEqual({ prompt: "кот", translated: false });

    vi.useFakeTimers();
    const slow = new AiService({ run: () => new Promise(() => {}) }, { model: "l", maxTokens: 1 });
    const result = slow.translateImagePrompt("кот", 5000);
    await vi.advanceTimersByTimeAsync(5001);
    await expect(result).resolves.toEqual({ prompt: "кот", translated: false });
  });
});

// ---------------------------------------------------------------------------
describe("TelegramClient.sendPhoto", () => {
  it("uploads the image as multipart/form-data with caption and reply", async () => {
    const fetchMock = vi.fn(async () => Response.json({ ok: true, result: {} }));
    const client = new TelegramClient("T", fetchMock as unknown as typeof fetch);
    await client.sendPhoto(42, JPEG_BYTES, "🎨 кот", 10);

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/\/sendPhoto$/);
    expect(init.headers).toBeUndefined(); // boundary is set by fetch
    const form = init.body as FormData;
    expect(form.get("chat_id")).toBe("42");
    expect(form.get("caption")).toBe("🎨 кот");
    expect(JSON.parse(String(form.get("reply_parameters")))).toMatchObject({ message_id: 10 });
    const photo = form.get("photo") as File;
    expect(photo.name).toBe("image.jpg");
    expect(photo.type).toBe("image/jpeg");
    expect(new Uint8Array(await photo.arrayBuffer())).toEqual(JPEG_BYTES);
  });

  it("truncates long captions to Telegram's 1024 limit", async () => {
    const fetchMock = vi.fn(async () => Response.json({ ok: true, result: {} }));
    await new TelegramClient("T", fetchMock as unknown as typeof fetch).sendPhoto(1, JPEG_BYTES, "x".repeat(2000));
    const form = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as FormData;
    expect(String(form.get("caption"))).toHaveLength(1024);
  });

  it("throws TelegramApiError when Telegram rejects the photo", async () => {
    const fetchMock = vi.fn(async () => Response.json({ ok: false, error_code: 400, description: "Bad Request: IMAGE_PROCESS_FAILED" }));
    const client = new TelegramClient("T", fetchMock as unknown as typeof fetch);
    await expect(client.sendPhoto(1, JPEG_BYTES)).rejects.toBeInstanceOf(TelegramApiError);
  });
});

// ---------------------------------------------------------------------------
describe("handleUpdate — image requests", () => {
  function makeDeps() {
    const telegram = {
      sendText: vi.fn(async (_chatId: number, _text: string, _replyTo?: number) => {}),
      sendTyping: vi.fn(async () => {}),
      sendAction: vi.fn(async () => {}),
      sendPhoto: vi.fn(async (_chatId: number, _photo: Uint8Array, _caption?: string, _replyTo?: number) => {}),
    };
    const ai = {
      model: "llama",
      reply: vi.fn(async () => "text answer"),
      translateImagePrompt: vi.fn(async () => ({ prompt: "a cosmic cat", translated: true })),
    };
    const image = { model: "flux", generate: vi.fn(async () => JPEG_BYTES) };
    return { deps: { telegram, ai, image }, telegram, ai, image };
  }

  const msg = (text: string): TgUpdate =>
    ({
      update_id: 1,
      message: { message_id: 5, date: 0, chat: { id: 42, type: "private" }, from: { id: 7, is_bot: false, first_name: "A" }, text },
    }) as TgUpdate;

  it("Russian request: translates, generates and sends the photo with the original caption", async () => {
    const { deps, telegram, ai, image } = makeDeps();
    await handleUpdate(msg("Создай изображение космического кота"), deps);

    expect(telegram.sendAction).toHaveBeenCalledWith(42, "upload_photo");
    expect(ai.translateImagePrompt).toHaveBeenCalledWith("космического кота", expect.any(Number));
    expect(image.generate).toHaveBeenCalledWith("a cosmic cat");
    expect(telegram.sendPhoto).toHaveBeenCalledWith(42, JPEG_BYTES, "🎨 космического кота", 5);
    expect(ai.reply).not.toHaveBeenCalled();
    expect(telegram.sendText).not.toHaveBeenCalled();
  });

  it("English /image request is not translated", async () => {
    const { deps, ai, image, telegram } = makeDeps();
    await handleUpdate(msg("/image a cosmic cat"), deps);
    expect(ai.translateImagePrompt).not.toHaveBeenCalled();
    expect(image.generate).toHaveBeenCalledWith("a cosmic cat");
    expect(telegram.sendPhoto).toHaveBeenCalledOnce();
  });

  it("uses the original description when translation fails", async () => {
    const { deps, ai, image } = makeDeps();
    ai.translateImagePrompt.mockResolvedValueOnce({ prompt: "космический кот", translated: false });
    await handleUpdate(msg("/image космический кот"), deps);
    expect(image.generate).toHaveBeenCalledWith("космический кот");
  });

  it("questions about images go to the text AI, not to the image model", async () => {
    const { deps, ai, image, telegram } = makeDeps();
    await handleUpdate(msg("Как нарисовать кота?"), deps);
    expect(image.generate).not.toHaveBeenCalled();
    expect(ai.reply).toHaveBeenCalledWith("Как нарисовать кота?");
    expect(telegram.sendText).toHaveBeenCalledWith(42, "text answer", 5);
  });

  it("empty /image asks for a description", async () => {
    const { deps, image, telegram } = makeDeps();
    await handleUpdate(msg("/image"), deps);
    expect(image.generate).not.toHaveBeenCalled();
    expect(telegram.sendText).toHaveBeenCalledWith(42, messages.imageEmpty, 5);
  });

  it("too long descriptions are rejected before calling the model", async () => {
    const { deps, image, telegram } = makeDeps();
    await handleUpdate(msg(`/image ${"x".repeat(IMAGE_PROMPT_MAX_LENGTH + 1)}`), deps);
    expect(image.generate).not.toHaveBeenCalled();
    expect(telegram.sendText.mock.calls[0]![1]).toBe(messages.imagePromptTooLong(IMAGE_PROMPT_MAX_LENGTH + 1, IMAGE_PROMPT_MAX_LENGTH));
  });

  it("timeout → friendly timeout message", async () => {
    const { deps, image, telegram } = makeDeps();
    image.generate.mockRejectedValueOnce(new TimeoutError("image generation", 20000));
    await handleUpdate(msg("/image cat"), deps);
    expect(telegram.sendText).toHaveBeenCalledWith(42, messages.imageTimeout, 5);
    expect(telegram.sendPhoto).not.toHaveBeenCalled();
  });

  it("model error → 'image unavailable' message, and text answers keep working afterwards", async () => {
    const { deps, image, telegram, ai } = makeDeps();
    image.generate.mockRejectedValueOnce(new ImageGenerationError("daily limit"));
    await handleUpdate(msg("/image cat"), deps);
    expect(telegram.sendText).toHaveBeenCalledWith(42, messages.imageUnavailable, 5);

    await handleUpdate(msg("Привет, как дела?"), deps);
    expect(ai.reply).toHaveBeenCalledWith("Привет, как дела?");
    expect(telegram.sendText).toHaveBeenLastCalledWith(42, "text answer", 5);
  });

  it("sendPhoto failure → apology text, no exception", async () => {
    const { deps, telegram } = makeDeps();
    telegram.sendPhoto.mockRejectedValueOnce(new TelegramApiError("sendPhoto", 400, "IMAGE_PROCESS_FAILED"));
    await expect(handleUpdate(msg("/image cat"), deps)).resolves.toBeUndefined();
    expect(telegram.sendText).toHaveBeenCalledWith(42, messages.imageSendFailed);
  });

  it("never logs the description or the image", async () => {
    const { deps, image } = makeDeps();
    await handleUpdate(msg("/image секретное описание кота"), deps);
    image.generate.mockRejectedValueOnce(new ImageGenerationError("boom"));
    await handleUpdate(msg("/image секретное описание кота"), deps);

    const logged = [console.log, console.warn, console.error]
      .flatMap((fn) => (fn as unknown as { mock: { calls: unknown[][] } }).mock.calls)
      .map((args) => args.join(" "))
      .join("\n");
    expect(logged).toContain("image_sent");
    expect(logged).toContain("image_failed");
    expect(logged).not.toContain("секретное");
    expect(logged).not.toContain("a cosmic cat");
  });
});
