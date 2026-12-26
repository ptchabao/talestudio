import type { Script } from "@talestudio/core";
import { describe, expect, it } from "vitest";
import { ClaudeScriptWriter, extractJson, type ClaudeRoute } from "./anthropic";
import type { ScriptRequest } from "./types";

const req: ScriptRequest = {
  title: "Pilot",
  premise: "A lighthouse keeper finds a map",
  style: "cinematic",
  durationSec: 1200,
  language: "fr",
  number: 1,
  format: "episode",
  project: { title: "Series", description: "Bible", characters: [], previously: [] },
};

/** Fake Claude: answers with the number of shots asked for, always numbered from 0, re-describing the cast each time. */
function fakeRoute(prompts: string[], missing = 0): ClaudeRoute {
  const create = async (body: { messages: { content: string }[] }) => {
    const prompt = body.messages[0]!.content;
    const n = Number(/Write exactly (\d+) shots/.exec(prompt)![1]) - missing;
    const part = prompts.push(prompt);
    const cast = [{ id: "awa", name: "Awa", appearance: `look ${part}`, voice: "woman", bio: "" }, ...(part === 3 ? [{ id: "kofi", name: "Kofi", appearance: "tall", voice: "man", bio: "" }] : [])];
    const parsed: Script = {
      logline: `logline ${part}`,
      characters: cast,
      shots: Array.from({ length: n }, (_, index) => ({ index, durationSec: 5, camera: "static", visual: "v", characterIds: ["awa"], speakerId: "awa", line: `line ${part}.${index}`, caption: `caption ${part}.${index}` })),
    };
    return { stop_reason: "end_turn", content: [{ type: "text", text: "```json\n" + JSON.stringify(parsed, null, 2) + "\n```" }], usage: { input_tokens: 1000, output_tokens: 1000 } };
  };
  return { client: { beta: { messages: { create } } } as never, model: "m", provider: "p", serverFallback: false, prices: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } };
}

describe("long scripts", () => {
  it("writes 20 minutes in parts, numbered continuously, with a stable cast", async () => {
    const prompts: string[] = [];
    const { script, costUsd } = await new ClaudeScriptWriter(fakeRoute(prompts)).write(req);
    expect(prompts).toHaveLength(7);
    expect(script.shots.map((s) => s.index)).toEqual(Array.from({ length: 240 }, (_, i) => i));
    expect(script.characters.map((c) => [c.id, c.appearance])).toEqual([["awa", "look 1"], ["kofi", "tall"]]);
    expect(prompts[1]).toContain("caption 1.35");
    expect(prompts[1]).toContain("Do not conclude");
    expect(prompts[6]).toContain("clear ending");
    expect(costUsd).toBeCloseTo(7 * 0.002);
  });

  it("keeps a single call and the same prompt up to 3 minutes", async () => {
    const prompts: string[] = [];
    await new ClaudeScriptWriter(fakeRoute(prompts)).write({ ...req, durationSec: 180 });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).not.toContain("<long_production>");
  });

  it("fails rather than leaving a gap when a part comes back short", async () => {
    await expect(new ClaudeScriptWriter(fakeRoute([], 5)).write(req)).rejects.toThrow("31 shots instead of 36");
  });
});

describe("answers from a gateway that does not enforce the output format", () => {
  it("reads the JSON alone, in a Markdown block, or after a sentence", () => {
    const json = '{"line":"Il dit : ```{ok}```","n":1}';
    for (const text of [json, "```json\n" + json + "\n```", "Here is the script:\n```\n" + json + "\n```\n"]) expect(extractJson(text)).toEqual(JSON.parse(json));
  });
  it("refuses an answer without JSON or cut in the middle", () => {
    expect(() => extractJson("Sorry")).toThrow("No JSON");
    expect(() => extractJson('```json\n{"a": {"b": 1}, "c": "')).toThrow();
  });
});
