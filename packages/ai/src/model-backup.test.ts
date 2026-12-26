import { PAYMENT_FEE, TOKEN_COSTS } from "@talestudio/core";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1]);
let server: Server;
let base: string;
let status: Record<string, number> = {};
let transcript = "";
let retryAfter = "0.05";
const asked: Record<string, unknown>[] = [];
let rodium: typeof import("./rodium");

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.method === "GET") return void res.writeHead(200, { "content-type": "image/jpeg" }).end(JPEG);
    let body = "";
    req.on("data", (c) => (body += c)).on("end", () => {
      const json = JSON.parse(body) as { model: string };
      asked.push(json);
      const code = status[json.model] ?? 200;
      res.writeHead(code, { "content-type": "application/json", ...(code === 429 ? { "retry-after": retryAfter } : {}) });
      if (code === 200 && req.url!.includes("chat")) return void res.end(JSON.stringify({ choices: [{ message: { audio: { data: Buffer.from("mp3").toString("base64"), transcript } } }] }));
      if (code === 200 && req.url!.includes("speech")) return void res.end(json.model.startsWith("google/") ? "RIFF0000WAVE" : "mp3");
      const data = req.url!.includes("videos") ? { url: "https://x/v.mp4" } : { b64_json: JPEG.toString("base64") };
      res.end(JSON.stringify(code === 200 ? { data: [data] } : { error: { code: "provider_unavailable" } }));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.stubEnv("RODIUM_BASE_URL", base);
  vi.stubEnv("RODIUM_API_KEY", "test");
  vi.stubEnv("RODIUM_IMAGE_MODEL", "main/image");
  vi.stubEnv("RODIUM_VIDEO_MODEL", "xai/grok-imagine-video-1-5-lite");
  vi.stubEnv("RODIUM_IMAGE_BACKUP_MODELS", undefined);
  vi.stubEnv("RODIUM_VIDEO_BACKUP_MODELS", undefined);
  vi.stubEnv("RODIUM_SPEECH_BACKUP_MODELS", undefined);
  vi.stubEnv("RODIUM_SPEECH_MODEL", undefined);
  vi.resetModules();
  rodium = await import("./rodium");
});
afterAll(() => {
  vi.unstubAllEnvs();
  server.close();
});
beforeEach(() => {
  asked.length = 0;
  status = {};
  retryAfter = "0.05";
  rodium.resting.clear();
  Object.assign(rodium.TIMING, { maxWait: 5_000, down: 300, downMax: 300, busy: 100, check: 100, quota: 5 * 60_000 });
});

const LITE = "google/gemini-3.1-flash-lite-image";
const FLASH = "google/gemini-3.1-flash-image";
const SEEDREAM = "bytedance/seedream-5-0-pro";
const MINI = "openai/gpt-image-1-mini";
const models = () => asked.map((a) => a.model);
const draw = () => new rodium.RodiumImageGenerator().variant({ prompt: "p", refs: [], aspect: "portrait" });
const animate = () => new rodium.RodiumVideoGenerator().animate({ imageUrl: `${base}/i.jpg`, prompt: "p", durationSec: 5, aspect: "16:9" });
const net = (tokens: number) => tokens * 0.01 * (1 - PAYMENT_FEE);

describe("model outage", () => {
  it("goes through the image backups in order, at the cost and type of what was really made", async () => {
    status = { "main/image": 502, [LITE]: 403, [FLASH]: 502 };
    const out = await draw();
    expect(models()).toEqual(["main/image", LITE, FLASH, SEEDREAM]);
    expect(out).toMatchObject({ provider: `rodium:${SEEDREAM}`, contentType: "image/jpeg" });
    expect(out.costUsd).toBeCloseTo(35.5 / 565);
  });

  it("waits for the top-up when the wallet is empty, instead of failing the production", async () => {
    status = Object.fromEntries(["main/image", LITE, FLASH, SEEDREAM, MINI].map((m) => [m, 402]));
    setTimeout(() => (status = {}), 150);
    expect((await draw()).provider).toBe("rodium:main/image");
    expect(asked.length).toBeGreaterThan(5);
  });

  it("stops calling a model that is down, then returns to it once it works again", async () => {
    status = { "main/image": 502 };
    await draw();
    await draw();
    await draw();
    expect(models()).toEqual(["main/image", LITE, LITE, LITE]);
    status = {};
    await new Promise((done) => setTimeout(done, 350));
    await draw();
    await draw();
    expect(models().slice(4)).toEqual(["main/image", "main/image"]);
  });

  it("shares the work with the next model when one limits requests per minute", async () => {
    status = { "main/image": 502, [LITE]: 429 };
    const out = await draw();
    expect(out.provider).toBe(`rodium:${FLASH}`);
    expect(out.costUsd).toBeLessThan(net(TOKEN_COSTS.storyboardPerShot));
  });

  it("does not try backups when the main model works, or when the failure is not an outage", async () => {
    await draw();
    status = { "main/image": 400 };
    await expect(draw()).rejects.toThrow("400");
    expect(models()).toEqual(["main/image", "main/image"]);
  });

  it("survives a total outage: several images wait, and all succeed when a provider comes back", async () => {
    status = { "main/image": 502, [LITE]: 502, [FLASH]: 502, [SEEDREAM]: 503, [MINI]: 502 };
    setTimeout(() => (status = { "main/image": 502 }), 500);
    const out = await Promise.all([draw(), draw(), draw(), draw()]);
    expect(out).toHaveLength(4);
    expect(asked.length).toBeLessThan(40);
  });

  it("gives up with an error that is not retried when nothing comes back in time", async () => {
    status = { "main/image": 502, [LITE]: 502, [FLASH]: 502, [SEEDREAM]: 503, [MINI]: 502 };
    rodium.TIMING.maxWait = 400;
    await expect(draw()).rejects.toMatchObject({ name: "ProvidersDownError" });
  });

  it("waits past the usual limit for a daily quota to reset, and resumes earlier if another model is back", async () => {
    status = { "main/image": 502, [LITE]: 429, [FLASH]: 502, [SEEDREAM]: 502, [MINI]: 502 };
    Object.assign(rodium.TIMING, { maxWait: 200, quota: 400 });
    retryAfter = "0.9";
    setTimeout(() => (status = { ...status, [LITE]: 200 }), 700);
    expect((await draw()).provider).toBe(`rodium:${LITE}`);
    expect(models().filter((m) => m === LITE)).toHaveLength(2);

    rodium.resting.clear();
    asked.length = 0;
    status = { "main/image": 502, [LITE]: 429, [FLASH]: 502, [SEEDREAM]: 502, [MINI]: 502 };
    retryAfter = "30000";
    setTimeout(() => delete status["main/image"], 400);
    expect((await draw()).provider).toBe("rodium:main/image");
  });

  it("does not wait when the key may use none of the models", async () => {
    status = { "main/image": 403, [LITE]: 403, [FLASH]: 404, [SEEDREAM]: 403, [MINI]: 403 };
    await expect(draw()).rejects.toThrow("403");
    await expect(draw()).rejects.toThrow("may not use");
    expect(asked).toHaveLength(5);
  });

  it("sends the video backup its own settings and still sells the clip above cost", async () => {
    status = { "xai/grok-imagine-video-1-5-lite": 502 };
    const out = await animate();
    expect(asked[0]).toMatchObject({ duration_seconds: 5 });
    expect(asked[0]).not.toHaveProperty("generate_audio");
    expect(asked[1]).toMatchObject({ model: "google/veo-3.1-lite", duration_seconds: 6, generate_audio: false, resolution: "720p" });
    expect(out.costUsd).toBeLessThan(net(TOKEN_COSTS.videoClip));
  });

  it("keeps the same voice on the speech backup, and refuses a line it did not read", async () => {
    status = { "openai/gpt-4o-mini-tts": 502 };
    const speak = () => new rodium.RodiumSpeechSynthesizer().speak({ text: "Et nos ancêtres, comment ont-ils résisté ?", voice: "girl", language: "fr", preset: "child" });
    transcript = "Et nos ancêtres, comment ont-ils résisté?";
    await expect(speak()).resolves.toMatchObject({ provider: "rodium:openai/gpt-audio-mini", contentType: "audio/mpeg" });
    expect(asked[0]).toMatchObject({ voice: "shimmer" });
    expect(asked[1]).toMatchObject({ audio: { voice: "shimmer", format: "mp3" } });
    transcript = "Ils ont résisté avec courage, je vais vous raconter leur histoire.";
    await expect(speak()).rejects.toThrow("did not read the line");
  });

  it("waits for an equivalent that is only busy instead of changing the look with a last resort", async () => {
    status = { "main/image": 502, [LITE]: 429, [FLASH]: 429 };
    setTimeout(() => delete status[LITE], 60);
    expect((await draw()).provider).toBe(`rodium:${LITE}`);
    expect(models()).not.toContain(SEEDREAM);
  });

  it("uses a Gemini voice when OpenAI is down, and keeps it for the rest of the episode", async () => {
    const GEMINI = "google/gemini-2.5-flash-tts";
    status = { "openai/gpt-4o-mini-tts": 502, "openai/gpt-audio-mini": 502 };
    const speak = (keepProvider?: string) => new rodium.RodiumSpeechSynthesizer().speak({ text: "Bonjour", voice: "old man", language: "fr", preset: "manOld", keepProvider });
    const first = await speak();
    expect(first).toMatchObject({ provider: `rodium:${GEMINI}`, contentType: "audio/wav" });
    expect(asked.at(-1)).toMatchObject({ voice: "Algenib", response_format: "wav" });
    status = {};
    rodium.resting.clear();
    asked.length = 0;
    await speak(first.provider);
    expect(models()).toEqual([GEMINI]);
    await speak();
    expect(models()).toEqual([GEMINI, "openai/gpt-4o-mini-tts"]);
  });

  it("stops waiting as soon as the production is canceled, and generates nothing afterwards", async () => {
    status = { "main/image": 502, [LITE]: 502, [FLASH]: 502, [SEEDREAM]: 502, [MINI]: 502 };
    const abort = new AbortController();
    const pending = rodium.cancellation.run(abort.signal, draw);
    setTimeout(() => abort.abort(), 100);
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    status = {};
    const before = asked.length;
    await new Promise((done) => setTimeout(done, 400));
    expect(asked).toHaveLength(before);
  });

  it("never sells an image, clip or line below the cost of any backup", async () => {
    for (const m of ["google/veo-3.1-lite", "minimax/h3-max-turbo", "bytedance/seedance-1-0-pro-fast"]) {
      rodium.resting.clear();
      status = Object.fromEntries(["xai/grok-imagine-video-1-5-lite", "google/veo-3.1-lite", "minimax/h3-max-turbo", "bytedance/seedance-1-0-pro-fast"].filter((x) => x !== m).map((x) => [x, 502]));
      const out = await animate();
      expect(out.provider).toBe(`rodium:${m}`);
      expect(out.costUsd).toBeLessThan(net(TOKEN_COSTS.videoClip));
    }
  });
});
