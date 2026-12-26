import Anthropic from "@anthropic-ai/sdk";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { setTimeout as sleep } from "node:timers/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import { sniffImage, type Character, type Format, type Shot, type Style } from "@talestudio/core";
import type { ClaudeRoute } from "./anthropic";
import { voiceKind, type VoiceKind } from "./elevenlabs";
import { characterPrompt, keyframePrompt } from "./prompts";
import { compressSpeech } from "./render";
import type { GeneratedAsset, ImageGenerator, SpeechSynthesizer, Transcriber, VideoGenerator } from "./types";

/**
 * RodiumAI: one key and one RODI wallet for every model (https://www.rodiumai.io/docs/api/overview).
 * It is the primary route; `withFallback` switches to the direct providers when it fails.
 * Lip-sync has no Rodium model and stays on fal.
 */
const BASE_URL = (process.env.RODIUM_BASE_URL ?? "https://api.rodiumai.io").replace(/\/$/, "");

const MODELS = {
  script: process.env.RODIUM_SCRIPT_MODEL ?? "anthropic/claude-opus-5-5",
  /** Identity checks compare two images: a smaller model is plenty. */
  check: process.env.RODIUM_CHECK_MODEL ?? "anthropic/claude-sonnet-5-5",
  image: process.env.RODIUM_IMAGE_MODEL ?? "bytedance/seedream-5-0-lite",
  video: process.env.RODIUM_VIDEO_MODEL ?? "bytedance/seedance-1-0-pro",
  speech: process.env.RODIUM_SPEECH_MODEL ?? "openai/gpt-4o-mini-tts",
  transcribe: process.env.RODIUM_TRANSCRIBE_MODEL ?? "openai/gpt-4o-transcribe-diarize",
};

/**
 * Backups, as "close,equivalents|last,resorts" (empty = none).
 *   - equivalents look or sound like the main model: they also share the work when it limits requests per minute;
 *   - last resorts change the look or the voice: used only when everything before them is down or out of daily quota.
 * What fails is usually the company Rodium buys from, not the model (see each model's page): Runware serves
 * nano-banana, Grok, MiniMax, Seedance and xAI TTS; Google serves Gemini and Veo; OpenAI its own. So every step has
 * backups from different ones. All are priced below what the step is sold for: veo-3.1-fast and veo-3.1 are not.
 */
const plan = (main: string, value: string): Plan => {
  const [equivalents = [], lastResorts = []] = value.split("|").map((part) => part.split(",").map((m) => m.trim()).filter(Boolean));
  const first = [...new Set([main, ...equivalents])];
  return { first, last: lastResorts.filter((m) => !first.includes(m)) };
};
interface Plan {
  first: string[];
  last: string[];
}
const PLANS = {
  /** gemini-3.1-flash-lite-image is nano-banana-2-lite under its own name. */
  image: plan(MODELS.image, process.env.RODIUM_IMAGE_BACKUP_MODELS ?? "google/gemini-3.1-flash-lite-image,google/gemini-3.1-flash-image|bytedance/seedream-5-0-pro,openai/gpt-image-1-mini"),
  video: plan(MODELS.video, process.env.RODIUM_VIDEO_BACKUP_MODELS ?? "google/veo-3.1-lite|minimax/h3-max-turbo,bytedance/seedance-1-0-pro-fast"),
  /** gpt-audio-mini has the same voices as gpt-4o-mini-tts. */
  speech: plan(MODELS.speech, process.env.RODIUM_SPEECH_BACKUP_MODELS ?? "openai/gpt-audio-mini|google/gemini-2.5-flash-tts,google/gemini-2.5-pro-tts,xai/tts"),
};

/** The episode already speaks with this model: keep it, so that a character does not change voice between two lines. */
const keeping = (p: Plan, provider?: string): Plan => {
  const model = provider?.replace(/^rodium:/, "");
  return model && p.last.includes(model) ? { first: [model], last: [...p.first, ...p.last.filter((m) => m !== model)] } : p;
};

/** 1 RODI = 1 XOF. XOF is pegged to the euro, so this only moves with EUR/USD. */
const RODI_PER_USD = Number(process.env.RODI_PER_USD ?? 565);
const usd = (rodi: number) => rodi / RODI_PER_USD;

/** Catalogue tariffs in RODI (GET /v1/models, Dec 2026). Keep in sync with STEP_COSTS in @talestudio/core. */
const RODI = {
  /** claude-opus-5-5, per MTok. */
  claude: { input: 3153.4, output: 15767, cacheRead: 157.7, cacheWrite: 3941.8 },
  /** claude-sonnet-5-5, per MTok. */
  claudeCheck: { input: 1734.4, output: 8671.9, cacheRead: 86.8, cacheWrite: 2168 },
  transcribePerMinute: 4.8,
};

/** Per 1,000 characters. gpt-4o-mini-tts is token-billed: ~10 RODI per minute of speech, ~900 characters. */
const SPEECH_RODI: Record<string, number> = {
  "xai/tts": 11.9,
  "openai/gpt-4o-mini-tts": 11.1,
  /** Token-billed: ~65 s of speech, 20 audio tokens per second at 15 767 / MTok, plus the text. */
  "openai/gpt-audio-mini": 25,
  /** Token-billed: ~65 s of speech, 25 audio tokens per second at 7 669 and 15 337 / MTok, plus the text. */
  "google/gemini-2.5-flash-tts": 13,
  "google/gemini-2.5-pro-tts": 26,
  "minimax/speech-2-8": 78.9,
};

/** Per image. Gemini 3.1 Flash Image is token-billed: ~1290 output tokens at 47 301 / MTok. */
const IMAGE_RODI: Record<string, number> = {
  "bytedance/seedream-5-0-lite": 27.6,
  "bytedance/seedream-5-0-pro": 35.5,
  /** Token-billed at medium quality: ~1600 output tokens at 6 307 / MTok, plus the prompt and references. */
  "openai/gpt-image-1-mini": 18,
  "google/nano-banana-2-lite": 26.5,
  "google/nano-banana-2": 54.4,
  "google/gemini-3.1-flash-image": 61,
  /** Token-billed: ~1290 output tokens at 23 650 / MTok, plus the prompt and references. */
  "google/gemini-3.1-flash-lite-image": 31,
};

/**
 * Per second at the resolution requested (the gateway's default when none is given), and the clip lengths each
 * family renders (rounded up to). Seedance 1.0 Pro has no 720p tier: 480p here, 1080p costs 76.5.
 */
const VIDEO: Record<string, { rodiPerSecond: number; durations: number[]; resolution?: string }> = {
  "bytedance/seedance-1-0-pro": { rodiPerSecond: 15.2, durations: [5, 10] },
  "bytedance/seedance-1-0-pro-fast": { rodiPerSecond: 11.6, durations: [5, 10], resolution: "720p" },
  "xai/grok-imagine-video-1-5-lite": { rodiPerSecond: 23.7, durations: [5, 10], resolution: "720p" },
  "minimax/h3-max-turbo": { rodiPerSecond: 31.6, durations: [5, 10] },
  "minimax/hailuo-02": { rodiPerSecond: 44.2, durations: [6, 10] },
  // Veo: rates without a soundtrack (generate_audio: false below).
  "google/veo-3.1-lite": { rodiPerSecond: 23.7, durations: [4, 6, 8], resolution: "720p" },
  "google/veo-3.1-fast": { rodiPerSecond: 63.1, durations: [4, 6, 8], resolution: "720p" },
};
const imageRodi = (model: string) => IMAGE_RODI[model] ?? 50;
const videoSpec = (model: string) => VIDEO[model] ?? { rodiPerSecond: 75, durations: [5, 10], resolution: undefined };

/** Every request body (base64 images included) must stay under 10 MiB, or the gateway returns 413. */
const MAX_BODY = 10 * 1024 * 1024;

export class RodiumError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
    /** Seconds to wait before trying again, when the gateway says so (429). */
    readonly retryAfter?: number,
  ) {
    super(message);
    this.name = "RodiumError";
  }
}

function apiKey(): string {
  const key = process.env.RODIUM_API_KEY;
  if (!key) throw new Error("RODIUM_API_KEY is not set");
  return key;
}

/**
 * POST with node:http(s) rather than fetch: video and long transcriptions answer after several minutes,
 * past undici's 5-minute headers timeout.
 */
function post(path: string, body: Buffer, contentType: string, timeoutMs: number): Promise<{ status: number; body: Buffer; retryAfter?: number }> {
  if (body.byteLength > MAX_BODY) return Promise.reject(new RodiumError(413, "payload_too_large", `Rodium request for ${path} is ${body.byteLength} bytes (limit 10 MiB)`));
  const url = new URL(`${BASE_URL}/v1${path}`);
  const send = url.protocol === "http:" ? httpRequest : httpsRequest;
  return new Promise((resolve, reject) => {
    const req = send(url, { method: "POST", timeout: timeoutMs, headers: { authorization: `Bearer ${apiKey()}`, "content-type": contentType, "content-length": body.byteLength } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks), retryAfter: Number(res.headers["retry-after"]) || undefined }));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new RodiumError(504, "timeout", `Rodium ${path} did not answer within ${timeoutMs / 1000}s`)));
    req.on("error", reject);
    req.end(body);
  });
}

async function postJson<T>(path: string, json: unknown, timeoutMs: number): Promise<T> {
  const res = await post(path, Buffer.from(JSON.stringify(json)), "application/json", timeoutMs);
  if (res.status >= 400) throw toError(res.status, res.body, res.retryAfter);
  return JSON.parse(res.body.toString("utf8")) as T;
}

/** Gateway errors use `{ error: { code } }`; maintenance uses a top-level `code`. 402 = insufficient_balance. */
function toError(status: number, body: Buffer, retryAfter?: number): RodiumError {
  const text = body.toString("utf8");
  let code: string | undefined;
  try {
    const j = JSON.parse(text) as { code?: string; error?: { code?: string; type?: string } };
    code = j.error?.code ?? j.error?.type ?? j.code;
  } catch {}
  return new RodiumError(status, code, `Rodium ${status}${code ? ` ${code}` : ""}: ${text.slice(0, 500)}`, retryAfter);
}

/** The gateway never fetches remote media: images and audio go inline as base64. */
async function download(url: string): Promise<{ bytes: Buffer; type: string }> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`fetch ${url} → ${res.status}`);
  return { bytes: Buffer.from(await res.arrayBuffer()), type: res.headers.get("content-type") ?? "image/png" };
}

const dataUrl = ({ bytes, type }: { bytes: Buffer; type: string }) => `data:${type};base64,${bytes.toString("base64")}`;

interface MediaOut {
  data?: { b64_json?: string; url?: string; mime_type?: string }[];
}

function media(out: MediaOut, fallbackType: string, costUsd: number, provider: string): GeneratedAsset {
  const first = out.data?.[0];
  if (first?.b64_json) {
    const bytes = new Uint8Array(Buffer.from(first.b64_json, "base64"));
    return { bytes, contentType: sniffImage(bytes)?.contentType ?? first.mime_type ?? fallbackType, costUsd, provider };
  }
  if (first?.url) return { url: first.url, contentType: first.mime_type ?? fallbackType, costUsd, provider };
  throw new Error(`${provider} returned no media`);
}

/** Claude through Rodium's Anthropic Messages drop-in: same SDK, different base URL and key. */
export function rodiumClaude(model: "script" | "check" = "script"): ClaudeRoute {
  const p = model === "check" ? RODI.claudeCheck : RODI.claude;
  const id = model === "check" ? MODELS.check : MODELS.script;
  return {
    // One SDK retry, then let withFallback move to the direct API instead of retrying here.
    client: new Anthropic({ apiKey: apiKey(), baseURL: BASE_URL, maxRetries: 5 }),
    model: id,
    provider: `rodium:${id}`,
    serverFallback: false,
    prices: { input: usd(p.input), output: usd(p.output), cacheRead: usd(p.cacheRead), cacheWrite: usd(p.cacheWrite) },
  };
}

export class RodiumImageGenerator implements ImageGenerator {
  async character(c: Character, style: Style): Promise<GeneratedAsset> {
    return generate(characterPrompt(c, style), "1024x1536", []);
  }

  async keyframe(shot: Shot, style: Style, refs: { character: Character; imageUrl: string; extraUrls?: string[] }[], aspect: Format): Promise<GeneratedAsset> {
    const prompt = keyframePrompt(
      shot,
      style,
      refs.map((r) => r.character),
    );
    // Unlike PuLID (one face), the model takes every cast portrait as a reference.
    const images = await references(refs.flatMap((r) => [r.imageUrl, ...(r.extraUrls ?? [])]));
    return generate(images.length ? `${prompt}\nThe reference images are the cast references, grouped per character in the order listed: keep each face, hairstyle and outfit identical.` : prompt, SIZES[aspect], images);
  }

  async variant(input: { prompt: string; refs: string[]; aspect: "portrait" | Format }): Promise<GeneratedAsset> {
    return generate(input.prompt, input.aspect === "portrait" ? "1024x1536" : SIZES[input.aspect], await references(input.refs));
  }
}

const SIZES: Record<Format, string> = { "16:9": "1536x1024", "9:16": "1024x1536", "1:1": "1024x1024" };

/** Up to 14 references, dropping the last ones if they would push the body past the size limit. */
async function references(urls: string[]): Promise<string[]> {
  const out: string[] = [];
  let size = 0;
  for (const url of urls.slice(0, 14)) {
    const encoded = dataUrl(await download(url));
    if (size + encoded.length > MAX_BODY - 512 * 1024) break;
    size += encoded.length;
    out.push(encoded);
  }
  return out;
}

async function generate(prompt: string, size: string, images: string[]): Promise<GeneratedAsset> {
  return withBackups("image", PLANS.image, async (model) => {
    const out = await postJson<MediaOut>("/images/generations", { model, prompt, size, n: 1, ...(model.startsWith("openai/gpt-image") ? { quality: "medium" } : {}), ...(images.length ? { images } : {}) }, 3 * 60_000);
    return media(out, "image/png", usd(imageRodi(model)), `rodium:${model}`);
  });
}

/** Every model of a step stayed down or busy for TIMING.maxWait. Retrying at once is pointless: the customer is refunded and can relaunch. */
export class ProvidersDownError extends Error {
  constructor(step: string, cause: unknown) {
    super(`No ${step} model answered for ${TIMING.maxWait / 60_000} minutes: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = "ProvidersDownError";
  }
}

/** Set by the worker around each activity, so that a canceled production stops waiting for its providers. */
export const cancellation = new AsyncLocalStorage<AbortSignal>();

/** In milliseconds. Exported so that tests can shorten them. */
export const TIMING = {
  /** How long one image, clip or voice waits for its providers to come back or to accept more requests. */
  maxWait: 12 * 60 * 60_000,
  /** A model that is down rests this long, doubled at each new failure up to downMax; then one request checks it. */
  down: 20_000,
  downMax: 5 * 60_000,
  /** Not allowed for this key or unknown: checked again from time to time, it may be switched back on. */
  refused: 15 * 60_000,
  busy: 20_000,
  /** Asked to wait longer than this: a daily quota, not a limit per minute. */
  quota: 5 * 60_000,
  /** While one request checks a model, the others leave it alone. */
  check: 15_000,
};

/** Models to leave alone for now. Shared by every image and clip of this process, forgotten at the first success. */
export const resting = new Map<string, { until: number; failures: number; refused: boolean; quota?: boolean }>();

/**
 * Runs on the first model that is not resting. One that is down, refused or busy (429: for the delay the gateway
 * asks) rests, and the next one takes over; when all of them rest, wait for the first to be ready again.
 * Any other failure (bad request, empty wallet) would be the same everywhere, and after our own timeout the model
 * may still finish and be billed: those are thrown at once.
 */
async function withBackups<T>(step: string, { first, last }: Plan, run: (model: string) => Promise<T>): Promise<T> {
  const all = [...first, ...last];
  const signal = cancellation.getStore();
  // With a direct provider behind (see createProviders), it takes over at once instead of waiting.
  const directKey = step === "speech" ? process.env.ELEVENLABS_API_KEY : process.env.FAL_KEY;
  let deadline = Date.now() + (directKey ? 0 : TIMING.maxWait);
  let error: unknown;
  /** Only limited for a moment: worth waiting for, rather than changing the look or the voice. */
  const busyNow = (model: string) => {
    const h = resting.get(model);
    return Boolean(h && h.until > Date.now() && !h.failures && !h.quota);
  };
  for (;;) {
    for (const model of all) {
      if (last.includes(model) && first.some(busyNow)) break;
      const health = resting.get(model);
      if (health && health.until > Date.now()) continue;
      if (health) health.until = Date.now() + TIMING.check;
      signal?.throwIfAborted();
      try {
        const out = await run(model);
        resting.delete(model);
        return out;
      } catch (err) {
        const status = err instanceof RodiumError && err.code !== "timeout" ? err.status : 0;
        const busy = status === 429;
        const refused = status === 403 || status === 404;
        // Empty wallet: a cheaper model may still fit, otherwise wait for the top-up like for an outage.
        const broke = status === 402;
        if (!busy && !refused && !broke && status < 500) {
          resting.delete(model);
          throw err;
        }
        const failures = busy ? 0 : (health?.failures ?? 0) + 1;
        const rest = busy ? ((err as RodiumError).retryAfter ?? TIMING.busy / 1000) * 1000 : refused ? TIMING.refused : Math.min(TIMING.down * 2 ** (failures - 1), TIMING.downMax);
        resting.set(model, { until: Date.now() + rest, failures, refused, quota: busy && rest > TIMING.quota });
        console.warn(`[ai:${step}] ${model} rests ${Math.round(rest / 1000)}s: ${(err as Error).message.slice(0, 160)}`);
        error = err;
      }
    }
    // This key may use none of them: waiting would not help.
    if (all.every((m) => resting.get(m)?.refused)) throw error ?? new RodiumError(403, "model_not_allowed", `This key may not use ${all.join(", ")}`);
    // Daily quota used up (it resets at 00:00 UTC): that date is known, so wait for it. The other models are still
    // checked in the meantime, and the work goes on with the first one that is back.
    const resets = all.map((m) => resting.get(m)).filter((h) => h?.quota).map((h) => h!.until);
    if (!directKey && resets.length) deadline = Math.max(deadline, Math.min(...resets) + TIMING.maxWait);
    const waitFor = first.some(busyNow) ? first : all;
    const delay = Math.max(0, Math.min(...waitFor.map((m) => resting.get(m)?.until ?? 0)) - Date.now());
    // Jitter: several images wait at the same time and must not all come back at once.
    const wait = delay + 10 + Math.random() * Math.min(5_000, delay);
    if (Date.now() + wait > deadline) throw directKey && error ? error : new ProvidersDownError(step, error ?? "all models are resting");
    // A canceled production stops waiting: nothing may be generated, and billed, hours later.
    await sleep(wait, undefined, { signal });
  }
}

export class RodiumVideoGenerator implements VideoGenerator {
  async animate(input: { imageUrl: string; prompt: string; durationSec: number; aspect: Format }): Promise<GeneratedAsset> {
    const image = dataUrl(await download(input.imageUrl));
    return withBackups("video", PLANS.video, async (model) => {
      // Round up to a length the model renders: the renderer trims every clip to the shot length and keeps only the voice track.
      const { rodiPerSecond, durations, resolution } = videoSpec(model);
      const seconds = durations.find((s) => s >= input.durationSec) ?? durations.at(-1)!;
      const veo = model.startsWith("google/veo");
      const out = await postJson<MediaOut>(
        "/videos/generations",
        { model, prompt: input.prompt, image, duration_seconds: seconds, aspect_ratio: input.aspect, ...(resolution ? { resolution } : {}), ...(veo ? { resize_mode: "crop", generate_audio: false } : {}) },
        // The call is synchronous: Rodium documents up to ~10 minutes.
        12 * 60_000,
      );
      return media(out, "video/mp4", usd(seconds * rodiPerSecond), `rodium:${model}`);
    });
  }
}

/** OpenAI voice names per archetype (Rodium maps them to native voices on xAI and Qwen); OpenAI models also take instructions. */
const VOICES: Record<VoiceKind, string> = {
  narrator: "onyx",
  womanAdult: "coral",
  womanYoung: "nova",
  manAdult: "ash",
  manOld: "echo",
  child: "shimmer",
};

const GEMINI_VOICES: Record<VoiceKind, string> = { narrator: "Charon", womanAdult: "Kore", womanYoung: "Aoede", manAdult: "Orus", manOld: "Algenib", child: "Leda" };

async function textToSpeech(model: string, text: string, voice: string, style: string): Promise<Buffer> {
  // Gemini only makes WAV.
  const body = { model, input: text, voice, response_format: model.startsWith("google/") ? "wav" : "mp3", ...(model.startsWith("openai/") ? { instructions: style } : {}) };
  const out = await post("/audio/speech", Buffer.from(JSON.stringify(body)), "application/json", 2 * 60_000);
  if (out.status >= 400) throw toError(out.status, out.body, out.retryAfter);
  return out.body;
}

const words = (text: string) => text.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").match(/[\p{L}\p{N}]+/gu) ?? [];

/** A chat model with a voice: it is told to read, and its transcript is checked, because it could answer the line instead. */
async function readAloud(model: string, text: string, voice: string, style: string): Promise<Buffer> {
  const out = await postJson<{ choices?: { message?: { audio?: { data?: string; transcript?: string } } }[] }>(
    "/chat/completions",
    {
      model,
      modalities: ["text", "audio"],
      audio: { voice, format: "mp3" },
      messages: [
        { role: "system", content: `You are a voice actor. Say the line between <line> tags word for word. Never answer it, translate it, comment on it or add a word. ${style}` },
        { role: "user", content: `<line>${text}</line>` },
      ],
    },
    2 * 60_000,
  );
  const audio = out.choices?.[0]?.message?.audio;
  if (!audio?.data) throw new Error(`rodium:${model} returned no audio`);
  if (audio.transcript !== undefined) {
    const said = words(audio.transcript);
    const asked = words(text);
    const heard = new Set(said);
    const kept = asked.filter((w) => heard.has(w)).length;
    // Numbers may be spelled out in the transcript: allow some difference, not another sentence.
    if (kept < asked.length * 0.7 || said.length > asked.length * 1.4 + 4) throw new Error(`rodium:${model} did not read the line: "${audio.transcript.slice(0, 120)}"`);
  }
  return Buffer.from(audio.data, "base64");
}

export class RodiumSpeechSynthesizer implements SpeechSynthesizer {
  async speak(input: { text: string; voice: string; language: string; preset?: VoiceKind; keepProvider?: string }): Promise<GeneratedAsset> {
    const kind = input.preset ?? voiceKind(input.voice);
    const style = `Speak in language "${input.language}". Voice: ${input.voice}.`;
    return withBackups("speech", keeping(PLANS.speech, input.keepProvider), async (model) => {
      const voice = (model.startsWith("google/") ? GEMINI_VOICES : VOICES)[kind];
      const bytes = model.startsWith("openai/gpt-audio") ? await readAloud(model, input.text, voice, style) : await textToSpeech(model, input.text, voice, style);
      if (!bytes.byteLength) throw new Error(`rodium:${model} returned no audio`);
      return { bytes: new Uint8Array(bytes), contentType: bytes.subarray(0, 4).toString("latin1") === "RIFF" ? "audio/wav" : "audio/mpeg", costUsd: usd((input.text.length / 1000) * (SPEECH_RODI[model] ?? 80)), provider: `rodium:${model}` };
    });
  }
}

export class RodiumTranscriber implements Transcriber {
  async transcribe(input: { audioUrl: string; language: string; durationSec: number }) {
    // Compressed to speech-grade Opus so recordings up to ~1h20 fit the 10 MiB limit.
    const audio = await compressSpeech(input.audioUrl);
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(audio)], { type: "audio/ogg" }), "audio.ogg");
    form.append("model", MODELS.transcribe);
    form.append("language", input.language);
    // Only the diarize model returns timestamped segments; the plain gpt-4o models return text only.
    form.append("response_format", "diarized_json");
    form.append("chunking_strategy", "auto");
    const encoded = new Request("http://localhost", { method: "POST", body: form });
    const res = await post("/audio/transcriptions", Buffer.from(await encoded.arrayBuffer()), encoded.headers.get("content-type")!, 20 * 60_000);
    if (res.status >= 400) throw toError(res.status, res.body, res.retryAfter);
    const out = JSON.parse(res.body.toString("utf8")) as { segments?: { start: number; end: number; text: string }[] };
    const segments = (out.segments ?? []).map((s) => ({ start: s.start, end: s.end, text: s.text.trim() })).filter((s) => s.text);
    if (!segments.length) throw new Error(`rodium:${MODELS.transcribe} returned no timestamped segments`);
    return { segments, costUsd: usd((input.durationSec / 60) * RODI.transcribePerMinute), provider: `rodium:${MODELS.transcribe}` };
  }
}
