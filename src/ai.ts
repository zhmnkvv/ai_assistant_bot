import { IMAGE_TRANSLATE_PROMPT } from "./prompts/image-translate-prompt";
import { SYSTEM_PROMPT } from "./prompts/system-prompt";
import { withTimeout } from "./timeout";

export class AiUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "AiUnavailableError";
  }
}

/** Minimal shape of the Workers AI binding this service needs (makes testing easy). */
export interface AiRunner {
  run(model: string, inputs: Record<string, unknown>): Promise<unknown>;
}

export interface AiServiceOptions {
  model: string;
  maxTokens: number;
  systemPrompt?: string;
}

/** Generates answers with Cloudflare Workers AI. Stateless: no chat history is stored. */
export class AiService {
  private readonly systemPrompt: string;

  constructor(
    private readonly ai: AiRunner,
    private readonly options: AiServiceOptions,
  ) {
    this.systemPrompt = options.systemPrompt ?? SYSTEM_PROMPT;
  }

  get model(): string {
    return this.options.model;
  }

  async reply(userText: string): Promise<string> {
    let result: unknown;
    try {
      result = await this.ai.run(this.options.model, {
        messages: [
          { role: "system", content: this.systemPrompt },
          { role: "user", content: userText },
        ],
        max_tokens: this.options.maxTokens,
      });
    } catch (err) {
      throw new AiUnavailableError(`Workers AI call failed: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      });
    }

    const text = extractText(result);
    if (!text) {
      throw new AiUnavailableError("Workers AI returned an empty response");
    }
    return text;
  }

  /**
   * Translates an image description into English for the image model.
   * Never throws: on any failure or timeout the original text is returned.
   */
  async translateImagePrompt(text: string, timeoutMs: number): Promise<{ prompt: string; translated: boolean }> {
    try {
      const result = await withTimeout(
        this.ai.run(this.options.model, {
          messages: [
            { role: "system", content: IMAGE_TRANSLATE_PROMPT },
            { role: "user", content: text },
          ],
          max_tokens: 256,
        }),
        timeoutMs,
        "prompt translation",
      );
      const translated = extractText(result)
        .replace(/^["'«“]+|["'»”]+$/g, "")
        .trim();
      if (translated) return { prompt: translated, translated: true };
    } catch {
      // fall through: use the original description
    }
    return { prompt: text, translated: false };
  }
}

function extractText(result: unknown): string {
  if (typeof result === "string") return result.trim();
  if (result && typeof result === "object" && "response" in result) {
    const response = (result as { response?: unknown }).response;
    if (typeof response === "string") return response.trim();
  }
  return "";
}
