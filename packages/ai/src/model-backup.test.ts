import { PAYMENT_FEE, TOKEN_COSTS } from "@talestudio/core";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1]);
let server: Server;
let base: string;
let status: Record<string, number> = {};
/** Number of requests to refuse with a 429 first. */
let throttled = 0;
const asked: Record<string, unknown>[] = [];
let rodium: typeof import("./rodium");

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.method === "GET") return void res.writeHead(200, { "content-type": "image/jpeg" }).end(JPEG);
    let body = "";
    req.on("data", (c) => (body += c)).on("end", () => {
      const json = JSON.parse(body) as { model: string };
      asked.push(json);
      const code = throttled-- > 0 ? 429 : (status[json.model] ?? 200);
      res.writeHead(code, { "content-type": "application/json", ...(code === 429 ? { "retry-after": "0.05" } : {}) });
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
  throttled = 0;
});

const models = () => asked.map((a) => a.model);
const draw = () => new rodium.RodiumImageGenerator().variant({ prompt: "p", refs: [], aspect: "portrait" });
const animate = () => new rodium.RodiumVideoGenerator().animate({ imageUrl: `${base}/i.jpg`, prompt: "p", durationSec: 5, aspect: "16:9" });

describe("model outage", () => {
  it("goes through the image backups in order, at the cost and type of what was really made", async () => {
    status = { "main/image": 502, "google/gemini-3.1-flash-lite-image": 403 };
    const out = await draw();
    expect(models()).toEqual(["main/image", "google/gemini-3.1-flash-lite-image", "bytedance/seedream-5-0-pro"]);
    expect(out).toMatchObject({ provider: "rodium:bytedance/seedream-5-0-pro", contentType: "image/jpeg" });
    expect(out.costUsd).toBeCloseTo(35.5 / 565);
  });

  it("does not try backups when the main model works, or when the failure is not an outage", async () => {
    await draw();
    status = { "main/image": 402 };
    await expect(draw()).rejects.toThrow("402");
    expect(models()).toEqual(["main/image", "main/image"]);
  });

  it("fails with the last error when everything is down", async () => {
    status = { "main/image": 502, "google/gemini-3.1-flash-lite-image": 502, "bytedance/seedream-5-0-pro": 503 };
    await expect(draw()).rejects.toThrow("503");
  });

  it("waits for its turn when the only model left limits requests per minute", async () => {
    const google = "google/gemini-3.1-flash-lite-image";
    throttled = 4; // all three models once, then the first one again
    await expect(draw()).resolves.toMatchObject({ provider: `rodium:${google}` });
    expect(models()).toEqual(["main/image", google, "bytedance/seedream-5-0-pro", "main/image", google]);
  });

  it("does not wait for models that are down", async () => {
    status = { "main/image": 502, "google/gemini-3.1-flash-lite-image": 429, "bytedance/seedream-5-0-pro": 502 };
    setTimeout(() => delete status["google/gemini-3.1-flash-lite-image"], 200);
    await draw();
    expect(models().filter((m) => m !== "google/gemini-3.1-flash-lite-image")).toEqual(["main/image", "bytedance/seedream-5-0-pro"]);
  });

  it("sends the video backup its own settings and still sells the clip above cost", async () => {
    status = { "xai/grok-imagine-video-1-5-lite": 502 };
    const out = await animate();
    expect(asked[0]).toMatchObject({ duration_seconds: 5 });
    expect(asked[0]).not.toHaveProperty("generate_audio");
    expect(asked[1]).toMatchObject({ model: "google/veo-3.1-lite", duration_seconds: 6, generate_audio: false, resolution: "720p" });
    expect(out.costUsd).toBeLessThan(TOKEN_COSTS.videoClip * 0.01 * (1 - PAYMENT_FEE));
  });
});
