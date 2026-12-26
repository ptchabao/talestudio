import type { Providers, RenderClip } from "@talestudio/ai";
import { describe, expect, it, vi } from "vitest";

const rendered = vi.hoisted(() => ({ clips: [] as RenderClip[] }));

const ASSETS: Record<string, { storageKey: string; contentType: string; provider: string }> = {
  "clip:0": { storageKey: "clip0", contentType: "video/mp4", provider: "rodium" },
  "audio:0": { storageKey: "voice0", contentType: "audio/mpeg", provider: "rodium" },
  "lipsync:0": { storageKey: "synced0", contentType: "video/mp4", provider: "fal" },
  "clip:1": { storageKey: "clip1", contentType: "video/mp4", provider: "rodium" },
  "audio:1": { storageKey: "voice1", contentType: "audio/mpeg", provider: "rodium" },
};

vi.mock("@talestudio/db", () => {
  const schema = { episode: { id: "id" }, asset: { episodeId: "episodeId", kind: "kind", ref: "ref" }, blockRun: { episodeId: "episodeId", nodeId: "nodeId" } };
  const episode = {
    id: "e1",
    organizationId: "o1",
    organization: { plan: "studio" },
    formats: ["16:9"],
    renders: {},
    script: {
      shots: [
        { index: 0, durationSec: 5, speakerId: "awa", line: "Bonjour" },
        { index: 1, durationSec: 5, speakerId: null, line: "Narration" },
      ],
    },
  };
  return {
    schema,
    eq: (col: string, value: string) => ({ [col]: value }),
    and: (...parts: object[]) => Object.assign({}, ...parts),
    sql: () => "",
    db: {
      query: {
        episode: { findFirst: async () => episode },
        asset: { findFirst: async ({ where }: { where: { kind: string; ref: string } }) => ASSETS[`${where.kind}:${where.ref}`] },
      },
      update: () => ({ set: () => ({ where: async () => undefined }) }),
    },
  };
});
vi.mock("@talestudio/storage", () => ({
  keys: { final: (...p: string[]) => p.join("/") },
  putFile: async ({ key }: { key: string }) => key,
  putObject: async ({ key }: { key: string }) => key,
  getObjectBytes: async (key: string) => new TextEncoder().encode(key),
}));
vi.mock("@talestudio/ai", () => ({
  buildSrt: () => "",
  ffmpegAvailable: async () => true,
  renderEpisode: async ({ clips }: { clips: RenderClip[] }, save: (out: object) => unknown) => {
    rendered.clips = clips;
    return save({ videoPath: "final.mp4", thumbnail: new Uint8Array() });
  },
}));
vi.mock("@talestudio/core", async (original) => ({ ...(await original<object>()), PLANS: { studio: { watermark: false } } }));

describe("renderFinal", () => {
  it("mixes the voice of every spoken shot, on camera (lip-synced) or narrated", async () => {
    const { createActivities } = await import("./activities");
    await createActivities({} as Providers).runBlockItem("e1", "render", "renderFinal", 0);
    const text = async (load?: () => Promise<Uint8Array>) => (load ? new TextDecoder().decode(await load()) : null);
    expect(await Promise.all(rendered.clips.map(async (c) => [await text(c.load), await text(c.loadAudio)]))).toEqual([
      ["synced0", "voice0"],
      ["clip1", "voice1"],
    ]);
  });
});
