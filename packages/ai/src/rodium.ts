import Anthropic from "@anthropic-ai/sdk";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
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
 * Tried in order while the main model is unavailable (comma-separated, empty = none). What fails is usually the
 * company Rodium buys from, not the model: Runware serves nano-banana, Grok, MiniMax and Seedance, so the first
 * backups are served by Google directly. gemini-3.1-flash-lite-image is nano-banana-2-lite under its own name.
 */
const list = (value: string) => value.split(",").map((m) => m.trim()).filter(Boolean);
const BACKUPS = {
  image: list(process.env.RODIUM_IMAGE_BACKUP_MODELS ?? "google/gemini-3.1-flash-lite-image,bytedance/seedream-5-0-pro"),
  video: list(process.env.RODIUM_VIDEO_BACKUP_MODELS ?? "google/veo-3.1-lite"),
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
  "minimax/speech-2-8": 78.9,
};

/** Per image. Gemini 3.1 Flash Image is token-billed: ~1290 output tokens at 47 301 / MTok. */
const IMAGE_RODI: Record<string, number> = {
  "bytedance/seedream-5-0-lite": 27.6,
  "bytedance/seedream-5-0-pro": 35.5,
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
    client: new Anthropic({ apiKey: apiKey(), baseURL: BASE_URL, maxRetries: 1 }),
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
  return withBackups("image", [MODELS.image, ...BACKUPS.image], async (model) => {
    const out = await postJson<MediaOut>("/images/generations", { model, prompt, size, n: 1, ...(images.length ? { images } : {}) }, 3 * 60_000);
    return media(out, "image/png", usd(imageRodi(model)), `rodium:${model}`);
  });
}

/** How long one image or clip may wait for its turn when the providers limit the number of requests per minute. */
const MAX_THROTTLED_MS = 20 * 60_000;

/**
 * Next model when one is down, busy, or not allowed for this key. When only busy ones are left, wait the delay the
 * gateway asks for and try them again. Anything else (bad request, empty wallet) would fail the same way, and after
 * our own timeout the first model may still finish and be billed.
 */
async function withBackups<T>(step: string, models: string[], run: (model: string) => Promise<T>): Promise<T> {
  const deadline = Date.now() + MAX_THROTTLED_MS;
  let candidates = [...new Set(models)];
  for (;;) {
    const busy: string[] = [];
    let wait = 0;
    let last: unknown;
    for (const model of candidates) {
      try {
        return await run(model);
      } catch (err) {
        const throttled = err instanceof RodiumError && err.status === 429;
        const unavailable = err instanceof RodiumError && err.code !== "timeout" && (err.status >= 500 || err.status === 403 || err.status === 404);
        if (!throttled && !unavailable) throw err;
        if (throttled) {
          busy.push(model);
          const asked = Math.min(err.retryAfter ?? 20, 120) * 1000;
          wait = wait ? Math.min(wait, asked) : asked;
        }
        console.warn(`[ai:${step}] ${model} ${throttled ? "busy" : "unavailable"}: ${err.message.slice(0, 200)}`);
        last = err;
      }
    }
    // Jitter: several images wait at the same time and must not all come back at once.
    wait *= 1 + Math.random();
    if (!busy.length || Date.now() + wait > deadline) throw last;
    await new Promise((done) => setTimeout(done, wait));
    candidates = busy;
  }
}

export class RodiumVideoGenerator implements VideoGenerator {
  async animate(input: { imageUrl: string; prompt: string; durationSec: number; aspect: Format }): Promise<GeneratedAsset> {
    const image = dataUrl(await download(input.imageUrl));
    return withBackups("video", [MODELS.video, ...BACKUPS.video], async (model) => {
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

export class RodiumSpeechSynthesizer implements SpeechSynthesizer {
  async speak(input: { text: string; voice: string; language: string; preset?: VoiceKind }): Promise<GeneratedAsset> {
    const instructions = MODELS.speech.startsWith("openai/") ? { instructions: `Speak in language "${input.language}". Voice: ${input.voice}.` } : {};
    // One model only (another one would change the voice), but it may ask to wait for its turn.
    const res = await withBackups("speech", [MODELS.speech], async (model) => {
      const out = await post(
        "/audio/speech",
        Buffer.from(JSON.stringify({ model, input: input.text, voice: VOICES[input.preset ?? voiceKind(input.voice)], response_format: "mp3", ...instructions })),
        "application/json",
        2 * 60_000,
      );
      if (out.status >= 400) throw toError(out.status, out.body, out.retryAfter);
      return out;
    });
    if (!res.body.byteLength) throw new Error(`rodium:${MODELS.speech} returned no audio`);
    return { bytes: new Uint8Array(res.body), contentType: "audio/mpeg", costUsd: usd((input.text.length / 1000) * (SPEECH_RODI[MODELS.speech] ?? 80)), provider: `rodium:${MODELS.speech}` };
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
