import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import type { AppEnv } from "../src/types";

const SECRET = "test_webhook_secret";

function makeEnv(overrides: Partial<AppEnv> = {}): AppEnv {
  return {
    AI: { run: vi.fn(async () => ({ response: "AI answer" })) } as unknown as Ai,
    AI_MODEL: "@cf/test/model",
    AI_MAX_TOKENS: "256",
    IMAGE_MODEL: "@cf/test/flux",
    IMAGE_STEPS: "4",
    TELEGRAM_BOT_TOKEN: "123456789:TEST_TOKEN",
    TELEGRAM_WEBHOOK_SECRET: SECRET,
    ...overrides,
  };
}

function makeCtx() {
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {} };
  return { ctx: ctx as unknown as ExecutionContext, pending };
}

const startUpdate = {
  update_id: 100,
  message: { message_id: 1, date: 0, chat: { id: 42, type: "private" }, from: { id: 7, is_bot: false, first_name: "A" }, text: "/start" },
};

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  fetchMock = vi.fn(async () => Response.json({ ok: true, result: {} }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("worker fetch", () => {
  it("GET /health reports status without exposing secrets", async () => {
    const { ctx } = makeCtx();
    const res = await worker.fetch(new Request("https://bot.example/health"), makeEnv(), ctx);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(JSON.parse(body)).toMatchObject({ status: "ok", configured: { telegram_bot_token: true, webhook_secret: true } });
    expect(body).not.toContain("TEST_TOKEN");
    expect(body).not.toContain(SECRET);
  });

  it("rejects webhook calls without the secret header", async () => {
    const { ctx, pending } = makeCtx();
    const res = await worker.fetch(
      new Request("https://bot.example/webhook", { method: "POST", body: JSON.stringify(startUpdate) }),
      makeEnv(),
      ctx,
    );
    expect(res.status).toBe(401);
    expect(pending).toHaveLength(0);
  });

  it("rejects webhook calls with a wrong secret", async () => {
    const { ctx } = makeCtx();
    const res = await worker.fetch(
      new Request("https://bot.example/webhook", {
        method: "POST",
        headers: { "X-Telegram-Bot-Api-Secret-Token": "wrong" },
        body: JSON.stringify(startUpdate),
      }),
      makeEnv(),
      ctx,
    );
    expect(res.status).toBe(401);
  });

  it("returns 503 when secrets are not configured", async () => {
    const { ctx } = makeCtx();
    const res = await worker.fetch(
      new Request("https://bot.example/webhook", { method: "POST", body: "{}" }),
      makeEnv({ TELEGRAM_BOT_TOKEN: "" }),
      ctx,
    );
    expect(res.status).toBe(503);
  });

  it("accepts a valid update, answers 200 and replies via Telegram in the background", async () => {
    const { ctx, pending } = makeCtx();
    const res = await worker.fetch(
      new Request("https://bot.example/webhook", {
        method: "POST",
        headers: { "X-Telegram-Bot-Api-Secret-Token": SECRET, "content-type": "application/json" },
        body: JSON.stringify(startUpdate),
      }),
      makeEnv(),
      ctx,
    );
    expect(res.status).toBe(200);
    await Promise.all(pending);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toMatch(/\/sendMessage$/);
    expect(JSON.parse(String(init.body))).toMatchObject({ chat_id: 42 });
  });

  it("end-to-end: /image update → Workers AI image model → Telegram sendPhoto", async () => {
    const imageBytes = new Uint8Array(256).fill(0xff);
    const run = vi.fn(async (model: string) =>
      model === "@cf/test/flux" ? { image: btoa(String.fromCharCode(...imageBytes)) } : { response: "unused" },
    );
    const { ctx, pending } = makeCtx();
    const update = { ...startUpdate, message: { ...startUpdate.message, text: "/image a cosmic cat" } };
    const res = await worker.fetch(
      new Request("https://bot.example/webhook", {
        method: "POST",
        headers: { "X-Telegram-Bot-Api-Secret-Token": SECRET },
        body: JSON.stringify(update),
      }),
      makeEnv({ AI: { run } as unknown as Ai }),
      ctx,
    );
    expect(res.status).toBe(200);
    await Promise.all(pending);

    expect(run).toHaveBeenCalledWith("@cf/test/flux", { prompt: "a cosmic cat", steps: 4 });
    const urls = fetchMock.mock.calls.map(([u]) => String(u));
    expect(urls.some((u) => u.endsWith("/sendChatAction"))).toBe(true);
    const photoCall = fetchMock.mock.calls.find(([u]) => String(u).endsWith("/sendPhoto"))!;
    const form = photoCall[1].body as FormData;
    expect(form.get("chat_id")).toBe("42");
    expect(new Uint8Array(await (form.get("photo") as File).arrayBuffer())).toEqual(imageBytes);
  });

  it("returns 400 for invalid JSON", async () => {
    const { ctx } = makeCtx();
    const res = await worker.fetch(
      new Request("https://bot.example/webhook", {
        method: "POST",
        headers: { "X-Telegram-Bot-Api-Secret-Token": SECRET },
        body: "not json",
      }),
      makeEnv(),
      ctx,
    );
    expect(res.status).toBe(400);
  });

  it("protects admin endpoints", async () => {
    const { ctx } = makeCtx();
    const res = await worker.fetch(new Request("https://bot.example/admin/webhook-info"), makeEnv(), ctx);
    expect(res.status).toBe(401);
  });

  it("set-webhook registers the worker URL with the secret", async () => {
    fetchMock.mockImplementation(async (url: string) =>
      Response.json({ ok: true, result: String(url).endsWith("/getMe") ? { username: "test_bot", first_name: "Test" } : true }),
    );
    const { ctx } = makeCtx();
    const res = await worker.fetch(
      new Request("https://bot.example/admin/set-webhook", { method: "POST", headers: { Authorization: `Bearer ${SECRET}` } }),
      makeEnv(),
      ctx,
    );
    expect(res.status).toBe(200);
    const setCall = fetchMock.mock.calls.find(([u]) => String(u).endsWith("/setWebhook"))!;
    expect(JSON.parse(String(setCall[1].body))).toMatchObject({
      url: "https://bot.example/webhook",
      secret_token: SECRET,
      allowed_updates: ["message"],
    });
    const body = (await res.json()) as { bot: { link: string } };
    expect(body.bot.link).toBe("https://t.me/test_bot");
  });

  it("unknown paths return 404", async () => {
    const { ctx } = makeCtx();
    const res = await worker.fetch(new Request("https://bot.example/nope"), makeEnv(), ctx);
    expect(res.status).toBe(404);
  });
});
