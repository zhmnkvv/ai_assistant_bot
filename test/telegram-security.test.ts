import { describe, expect, it, vi } from "vitest";
import { log } from "../src/logger";
import { isValidAdminRequest, isValidWebhookRequest, safeEqual } from "../src/security";
import { splitMessage, TelegramApiError, TelegramClient } from "../src/telegram";

describe("splitMessage", () => {
  it("keeps short text as one chunk", () => {
    expect(splitMessage("hello")).toEqual(["hello"]);
  });

  it("splits long text into chunks within the limit, on word boundaries", () => {
    const text = Array.from({ length: 300 }, (_, i) => `word${i}`).join(" ");
    const chunks = splitMessage(text, 100);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(100);
    expect(chunks.join(" ")).toBe(text);
  });

  it("hard-splits text without spaces", () => {
    expect(splitMessage("x".repeat(250), 100).map((c) => c.length)).toEqual([100, 100, 50]);
  });
});

describe("TelegramClient", () => {
  it("returns result on success", async () => {
    const fetchMock = vi.fn(async () => Response.json({ ok: true, result: { id: 1 } }));
    const client = new TelegramClient("TOKEN", fetchMock as unknown as typeof fetch);
    await expect(client.call("getMe")).resolves.toEqual({ id: 1 });
  });

  it("throws TelegramApiError without leaking the token", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({ ok: false, error_code: 400, description: "Bad Request: chat not found" }, { status: 400 }),
    );
    const client = new TelegramClient("123456789:SECRET_TOKEN_VALUE", fetchMock as unknown as typeof fetch);
    const err = await client.call("sendMessage", { chat_id: 1 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TelegramApiError);
    expect((err as TelegramApiError).status).toBe(400);
    expect(String((err as Error).message)).not.toContain("SECRET_TOKEN_VALUE");
  });

  it("calls the global fetch unbound (Workers throws 'Illegal invocation' otherwise)", async () => {
    vi.stubGlobal(
      "fetch",
      function (this: unknown) {
        if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
        return Promise.resolve(Response.json({ ok: true, result: { id: 2 } }));
      },
    );
    try {
      await expect(new TelegramClient("T").call("getMe")).resolves.toEqual({ id: 2 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("wraps network errors", async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    const client = new TelegramClient("T", fetchMock as unknown as typeof fetch);
    await expect(client.call("getMe")).rejects.toMatchObject({ name: "TelegramApiError", status: 0 });
  });
});

describe("security", () => {
  it("safeEqual compares strings", () => {
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("abc", "abd")).toBe(false);
    expect(safeEqual("abc", "abcd")).toBe(false);
    expect(safeEqual("", "")).toBe(true);
  });

  it("validates the Telegram secret header", () => {
    const ok = new Request("https://x/webhook", { headers: { "X-Telegram-Bot-Api-Secret-Token": "s3cret" } });
    const bad = new Request("https://x/webhook", { headers: { "X-Telegram-Bot-Api-Secret-Token": "nope" } });
    const none = new Request("https://x/webhook");
    expect(isValidWebhookRequest(ok, "s3cret")).toBe(true);
    expect(isValidWebhookRequest(bad, "s3cret")).toBe(false);
    expect(isValidWebhookRequest(none, "s3cret")).toBe(false);
    expect(isValidWebhookRequest(ok, undefined)).toBe(false);
  });

  it("validates the admin bearer token", () => {
    const ok = new Request("https://x/admin", { headers: { Authorization: "Bearer s3cret" } });
    expect(isValidAdminRequest(ok, "s3cret")).toBe(true);
    expect(isValidAdminRequest(ok, "other")).toBe(false);
    expect(isValidAdminRequest(new Request("https://x/admin"), "s3cret")).toBe(false);
  });
});

describe("logger", () => {
  it("redacts anything that looks like a bot token", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    log("info", "test", { detail: "url https://api.telegram.org/bot123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw/getMe" });
    const line = String(spy.mock.calls[0]![0]);
    expect(line).not.toContain("AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw");
    expect(line).toContain("[REDACTED]");
    spy.mockRestore();
  });
});
