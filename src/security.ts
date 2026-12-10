/** Constant-time string comparison, so the secret cannot be guessed byte by byte via timing. */
export function safeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  const len = Math.max(x.length, y.length);
  for (let i = 0; i < len; i++) {
    diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  }
  return diff === 0;
}

/** Checks Telegram's X-Telegram-Bot-Api-Secret-Token header against the configured secret. */
export function isValidWebhookRequest(request: Request, expectedSecret: string | undefined): boolean {
  if (!expectedSecret) return false;
  const received = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
  return received !== null && safeEqual(received, expectedSecret);
}

/** Checks `Authorization: Bearer <secret>` for the admin endpoints. */
export function isValidAdminRequest(request: Request, expectedSecret: string | undefined): boolean {
  if (!expectedSecret) return false;
  const header = request.headers.get("Authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match !== null && safeEqual(match[1]!.trim(), expectedSecret);
}
