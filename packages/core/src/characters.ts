import { z } from "zod";
import { STYLES } from "./schemas";

/**
 * TaleStudio Characters: persistent characters owned by the workspace and reused by every production.
 *   story   → a narrative character: can age, change clothes, evolve with the story.
 *   persona → a permanent virtual identity (influencer, ambassador, presenter): once locked, the face,
 *             the voice and the personality never change; only outfits, sets and poses do.
 * Fictional characters only: references are generated, or imported by a user who confirms the character is fictional
 * and that they hold the rights to its images. Never photos of real people.
 */
export const CHARACTER_KINDS = ["story", "persona"] as const;
export type CharacterKind = (typeof CHARACTER_KINDS)[number];

export const CHARACTER_STATUSES = ["draft", "locked"] as const;
export type CharacterStatus = (typeof CHARACTER_STATUSES)[number];

/** Voice archetypes every TTS provider maps to a fixed voice of its own. */
export const VOICE_KINDS = ["narrator", "womanAdult", "womanYoung", "manAdult", "manOld", "child"] as const;
export type VoiceKindId = (typeof VOICE_KINDS)[number];

/** candidate: one of the 4 face proposals · master: the approved main portrait · angle/expression/outfit: identity pack. */
export const REFERENCE_KINDS = ["candidate", "master", "angle", "expression", "outfit"] as const;
export type ReferenceKind = (typeof REFERENCE_KINDS)[number];

/** The identity pack: 6 angles + 4 expressions, each generated from the master portrait. */
export const IDENTITY_PACK = {
  angles: ["front close-up portrait", "three-quarter view facing left", "three-quarter view facing right", "side profile", "full body, standing, front view", "full body, three-quarter view, natural pose"],
  expressions: ["joyful, wide genuine smile", "angry, frowning", "sad, downcast eyes", "surprised, eyebrows raised"],
} as const;

/** References sent with each keyframe per character (master first), within the image models' 14-image limit. */
export const MAX_REFS_PER_CHARACTER = 3;

export const characterInput = z.object({
  name: z.string().trim().min(1).max(60),
  kind: z.enum(CHARACTER_KINDS).default("story"),
  style: z.enum(STYLES).default("cinematic"),
  /** Visual DNA: everything that makes the face and body recognisable, reused verbatim in image prompts. */
  appearance: z.string().trim().min(10).max(1200),
  personality: z.string().trim().max(1200).default(""),
  backstory: z.string().trim().max(3000).default(""),
  voiceKind: z.enum(VOICE_KINDS).default("narrator"),
  /** How the voice is performed: tone, accent, pace. */
  voiceStyle: z.string().trim().max(300).default(""),
});
export type CharacterInput = z.infer<typeof characterInput>;

export const characterExtraInput = z.object({
  kind: z.enum(["outfit", "expression"]),
  description: z.string().trim().min(3).max(300),
});

export const characterNoteInput = z.object({ text: z.string().trim().min(3).max(1000) });

/** Images of an existing character: "face" is the main portrait (a proposal when one is already chosen). */
export const IMPORT_KINDS = ["face", "angle", "expression", "outfit"] as const;
export type ImportKind = (typeof IMPORT_KINDS)[number];
/** The browser resizes to IMPORT_MAX_SIDE first: references are sent inline to the image models, so they must stay light. */
export const IMPORT_MAX_SIDE = 1280;
export const IMPORT_MAX_BYTES = 3 * 1024 ** 2;
export const IMPORT_MAX_IMAGES = 10;
export const MAX_STORED_REFERENCES = 60;

export const characterImageInput = z.object({
  kind: z.enum(IMPORT_KINDS),
  label: z.string().trim().max(120).default(""),
  /** The user states the character is fictional and that they hold the rights to the image. */
  confirmed: z.literal("true"),
});

/** Real type of an image from its first bytes (the declared type and the file name prove nothing). */
export function sniffImage(b: Uint8Array): { contentType: string; ext: string } | null {
  const ascii = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to));
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { contentType: "image/jpeg", ext: "jpg" };
  if (b[0] === 0x89 && ascii(1, 8) === "PNG\r\n\x1a\n") return { contentType: "image/png", ext: "png" };
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return { contentType: "image/webp", ext: "webp" };
  return null;
}

export const characterMemoryInput = z.array(z.object({ text: z.string().trim().min(1).max(1000), createdAt: z.coerce.date() })).max(50);

export const CHARACTER_EXPORT_FORMAT = "talestudio.character@1";
const characterExport = characterInput.extend({ format: z.literal(CHARACTER_EXPORT_FORMAT), events: characterMemoryInput.default([]) });

/** Sheet and memory of a file made by "Export". Its image links expire, so images are imported separately. */
export function parseCharacterExport(text: string): { sheet: CharacterInput; memory: z.infer<typeof characterMemoryInput> } | null {
  try {
    const { format: _f, events, ...sheet } = characterExport.parse(JSON.parse(text));
    return { sheet, memory: events };
  } catch {
    return null;
  }
}

export type CharacterJobKind = "candidates" | "pack" | "extra";
