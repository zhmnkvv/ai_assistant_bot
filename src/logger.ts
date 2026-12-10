type Level = "info" | "warn" | "error";

/** Matches Telegram bot tokens (123456789:AA...) so they can never reach the logs. */
const TOKEN_PATTERN = /\d{6,}:[A-Za-z0-9_-]{30,}/g;

/** Structured JSON logging (visible in Workers Logs / `wrangler tail`). Never pass message text or secrets. */
export function log(level: Level, event: string, data: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ level, event, ...data }).replace(TOKEN_PATTERN, "[REDACTED]");
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}
