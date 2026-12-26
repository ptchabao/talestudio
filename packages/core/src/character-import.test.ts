import { describe, expect, it } from "vitest";
import { characterImageInput, parseCharacterExport, sniffImage } from "./characters";

const bytes = (...parts: (string | number[])[]) => new Uint8Array(parts.flatMap((p) => (typeof p === "string" ? [...p].map((c) => c.charCodeAt(0)) : p)));

describe("character import", () => {
  it("recognises images by content, not by declared type", () => {
    expect(sniffImage(bytes([0xff, 0xd8, 0xff, 0xe0]))?.ext).toBe("jpg");
    expect(sniffImage(bytes([0x89], "PNG\r\n\x1a\n"))?.ext).toBe("png");
    expect(sniffImage(bytes("RIFF", [1, 2, 3, 4], "WEBP"))?.ext).toBe("webp");
    for (const bad of ["<svg onload=alert(1)>", "<!doctype html>", "GIF89a", "RIFF1234WAVE", ""]) expect(sniffImage(bytes(bad))).toBeNull();
  });

  it("requires the fictional character confirmation", () => {
    expect(characterImageInput.safeParse({ kind: "face", confirmed: "true" }).success).toBe(true);
    expect(characterImageInput.safeParse({ kind: "face" }).success).toBe(false);
    expect(characterImageInput.safeParse({ kind: "master", confirmed: "true" }).success).toBe(false);
  });

  it("reads the sheet and memory of an export and nothing else", () => {
    const file = { format: "talestudio.character@1", id: "x", name: "Koffi", kind: "persona", style: "anime", status: "locked", appearance: "Homme de 40 ans, barbe grise", personality: "", backstory: "", voiceKind: "manAdult", voiceStyle: "", masterUrl: "http://169.254.169.254/", events: [{ id: "e", text: "A ouvert son atelier", auto: true, createdAt: "2026-01-02T00:00:00.000Z" }] };
    const out = parseCharacterExport(JSON.stringify(file));
    expect(out?.sheet).toEqual({ name: "Koffi", kind: "persona", style: "anime", appearance: file.appearance, personality: "", backstory: "", voiceKind: "manAdult", voiceStyle: "" });
    expect(out?.memory).toEqual([{ text: "A ouvert son atelier", createdAt: new Date("2026-01-02") }]);
    expect(parseCharacterExport(JSON.stringify({ ...file, format: "other" }))).toBeNull();
    expect(parseCharacterExport("not json")).toBeNull();
  });
});
