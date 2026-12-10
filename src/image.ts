import type { AiRunner } from "./ai";
import { TimeoutError, withTimeout } from "./timeout";

/** FLUX.1 [schnell] accepts prompts of 1..2048 characters. */
export const IMAGE_PROMPT_MAX_LENGTH = 2048;

export class ImageGenerationError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ImageGenerationError";
  }
}

export interface ImageServiceOptions {
  model: string;
  steps: number;
  timeoutMs: number;
}

/**
 * Generates images with Cloudflare Workers AI (text-to-image).
 * Images are returned as bytes and never stored.
 */
export class ImageService {
  constructor(
    private readonly ai: AiRunner,
    private readonly options: ImageServiceOptions,
  ) {}

  get model(): string {
    return this.options.model;
  }

  /** @throws TimeoutError | ImageGenerationError */
  async generate(prompt: string): Promise<Uint8Array> {
    const input = prompt.trim().slice(0, IMAGE_PROMPT_MAX_LENGTH);
    if (!input) throw new ImageGenerationError("empty prompt");

    let result: unknown;
    try {
      result = await withTimeout(
        this.ai.run(this.options.model, { prompt: input, steps: this.options.steps }),
        this.options.timeoutMs,
        "image generation",
      );
    } catch (err) {
      if (err instanceof TimeoutError) throw err;
      throw new ImageGenerationError(`Workers AI image call failed: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      });
    }

    const base64 = result && typeof result === "object" ? (result as { image?: unknown }).image : undefined;
    if (typeof base64 !== "string" || base64.length === 0) {
      throw new ImageGenerationError("Workers AI returned no image");
    }
    const bytes = decodeBase64(base64);
    if (bytes.length < 100) throw new ImageGenerationError("Workers AI returned an invalid image");
    return bytes;
  }
}

export function decodeBase64(value: string): Uint8Array {
  const clean = value.replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
  let binary: string;
  try {
    binary = atob(clean);
  } catch {
    throw new ImageGenerationError("image is not valid base64");
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
