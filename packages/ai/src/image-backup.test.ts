import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1]);
let server: Server;
let primaryStatus = 200;
const asked: string[] = [];
let RodiumImageGenerator: typeof import("./rodium").RodiumImageGenerator;

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c)).on("end", () => {
      const { model } = JSON.parse(body) as { model: string };
      asked.push(model);
      const status = model === "main/model" ? primaryStatus : 200;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(status === 200 ? { data: [{ b64_json: JPEG.toString("base64") }] } : { error: { code: "provider_unavailable" } }));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  vi.stubEnv("RODIUM_BASE_URL", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  vi.stubEnv("RODIUM_API_KEY", "test");
  vi.stubEnv("RODIUM_IMAGE_MODEL", "main/model");
  vi.stubEnv("RODIUM_IMAGE_BACKUP_MODEL", "bytedance/seedream-5-0-pro");
  vi.resetModules();
  ({ RodiumImageGenerator } = await import("./rodium"));
});
afterAll(() => {
  vi.unstubAllEnvs();
  server.close();
});
beforeEach(() => void (asked.length = 0));

const draw = () => new RodiumImageGenerator().variant({ prompt: "p", refs: [], aspect: "portrait" });

describe("image model outage", () => {
  it("uses the backup model, at its own cost, and stores the real image type", async () => {
    primaryStatus = 502;
    const out = await draw();
    expect(asked).toEqual(["main/model", "bytedance/seedream-5-0-pro"]);
    expect(out).toMatchObject({ provider: "rodium:bytedance/seedream-5-0-pro", contentType: "image/jpeg" });
    expect(out.costUsd).toBeCloseTo(35.5 / 565);
  });
  it("does not call the backup when the main model works, or when the failure is not an outage", async () => {
    primaryStatus = 200;
    await draw();
    primaryStatus = 402;
    await expect(draw()).rejects.toThrow("402");
    expect(asked).toEqual(["main/model", "main/model"]);
  });
});
