/**
 * Decides whether a text message asks the bot to generate an image.
 *
 * Only explicit requests trigger generation:
 *  - the /image command: "/image космический кот", "/image a cosmic cat";
 *  - a request verb at the very START of the message: "Нарисуй кота", "Создай изображение кота",
 *    "Draw a cat", "Generate an image of a cat".
 * Questions *about* images ("Как нарисовать кота?", "What is an image?") are not matched
 * and go to the text AI as usual.
 */

export type ImageIntent = { kind: "image"; prompt: string } | { kind: "image_empty" };

// JavaScript's \b does not work with Cyrillic, so word ends are checked with a lookahead.
const END = String.raw`(?=$|[\s,.:;!?—–-])`;

const RU_NOUN = String.raw`(?:изображени[еяю]|картинк[уи]|рисун(?:ок|ки)|фото(?:графию)?|иллюстраци[юи]|арт|постер|аватарк[уи]|логотип)`;
const EN_NOUN = String.raw`(?:images?|pictures?|drawings?|illustrations?|photos?|art(?:work)?|posters?|avatars?|logos?)`;

const PATTERNS: RegExp[] = [
  // "нарисуй …" — the verb alone is enough
  new RegExp(String.raw`^(?:пожалуйста[,\s]+)?(?:на|за)?рисуй(?:те)?(?:\s+(?:мне|нам))?${END}(?:\s+${RU_NOUN}${END})?`, "iu"),
  // "создай / сгенерируй / сделай / покажи … изображение/картинку …" — needs an image noun
  new RegExp(
    String.raw`^(?:пожалуйста[,\s]+)?(?:создай(?:те)?|сгенерируй(?:те)?|сделай(?:те)?)(?:\s+(?:мне|нам))?\s+${RU_NOUN}${END}`,
    "iu",
  ),
  // "draw / paint / sketch …"
  new RegExp(String.raw`^(?:please[,\s]+)?(?:draw|paint|sketch)(?:\s+me)?\b(?:\s+(?:an?\s+)?${EN_NOUN}\b)?`, "i"),
  // "generate / create / make … image/picture …"
  new RegExp(
    String.raw`^(?:please[,\s]+)?(?:generate|create|make|render)(?:\s+me)?\s+(?:an?\s+|the\s+)?${EN_NOUN}\b`,
    "i",
  ),
];

const IMAGE_COMMAND = /^\/image(?:@\w+)?(?=\s|$)([\s\S]*)$/i;

/** Removes connector words left after the trigger: "of", "с", "на тему", ":" … */
function cleanPrompt(rest: string): string {
  return rest
    .replace(/^[\s:,.;!—–-]+/u, "")
    .replace(/^(?:of|about|with|showing)\s+/i, "")
    .replace(/^(?:на тему|про|о|с|со)\s+/iu, "")
    .trim();
}

export function detectImageIntent(text: string): ImageIntent | null {
  const trimmed = text.trim();

  const command = IMAGE_COMMAND.exec(trimmed);
  if (command) {
    const prompt = command[1]!.trim();
    return prompt ? { kind: "image", prompt } : { kind: "image_empty" };
  }

  for (const pattern of PATTERNS) {
    const match = pattern.exec(trimmed);
    if (match) {
      const prompt = cleanPrompt(trimmed.slice(match[0].length));
      return prompt ? { kind: "image", prompt } : { kind: "image_empty" };
    }
  }
  return null;
}

/** True when the text contains Cyrillic letters (then it is translated before generation). */
export function hasCyrillic(text: string): boolean {
  return /[Ѐ-ӿ]/u.test(text);
}
