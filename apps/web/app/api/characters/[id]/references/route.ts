import { problem, respond } from "@/lib/api";
import { importReference } from "@/lib/characters";
import { apiWorkspace } from "@/lib/workspace";
import { IMPORT_MAX_BYTES } from "@talestudio/core";

/** Import an image of the character: the raw image as body, `?kind=&label=&confirmed=true`. */
export async function POST(req: Request, ctx: RouteContext<"/api/characters/[id]/references">) {
  const { ws, error } = await apiWorkspace("character:edit");
  if (error) return error;
  // An image body type is never sent cross-site without a preflight, unlike a form.
  if (!req.headers.get("content-type")?.startsWith("image/")) return problem(415, "unsupported_image", "Send the image as the request body");
  const size = Number(req.headers.get("content-length"));
  if (!size) return problem(411, "unsupported_image", "Content-Length required");
  if (size > IMPORT_MAX_BYTES) return problem(413, "file_too_large", "Image too large", { max: "3 MB" });
  const bytes = new Uint8Array(await req.arrayBuffer());
  return respond(await importReference(ws, (await ctx.params).id, Object.fromEntries(new URL(req.url).searchParams), bytes), 201);
}
