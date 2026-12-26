"use client";

import { useI18n } from "@/i18n/client";
import { errorMessage, fmt, type Dictionary } from "@/i18n/config";
import { IMPORT_MAX_IMAGES, IMPORT_MAX_SIDE, type ImportKind } from "@talestudio/core";
import { Button } from "@talestudio/ui/button";
import { ImagePlus, Loader2, X } from "lucide-react";
import { useRef, useState } from "react";

export type ImportImage = { id: string; blob: Blob; preview: string; label: string; kind: ImportKind };

/** Resize in the browser: lighter upload, the photo's metadata (location…) is dropped, any format the browser can open works. */
async function prepare(file: File, kind: ImportKind): Promise<ImportImage | null> {
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, IMPORT_MAX_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#fff"; // transparent pictures: JPEG would turn the background black
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/jpeg", 0.9));
    return blob && { id: crypto.randomUUID(), blob, preview: URL.createObjectURL(blob), label: file.name.replace(/\.[^.]+$/, "").slice(0, 120), kind };
  } catch {
    return null;
  }
}

/** Returns the translated error, or null once the image is stored. */
export async function uploadImage(t: Dictionary, characterId: string, image: ImportImage): Promise<string | null> {
  const query = new URLSearchParams({ kind: image.kind, label: image.label, confirmed: "true" });
  const res = await fetch(`/api/characters/${characterId}/references?${query}`, { method: "POST", headers: { "content-type": image.blob.type }, body: image.blob }).catch(() => null);
  return res?.ok ? null : errorMessage(t, await res?.json().catch(() => null));
}

/** Pictures of the character: exactly one is the main portrait, the others are extra references. */
export function ImagePicker({ images, onChange, disabled }: { images: ImportImage[]; onChange: (images: ImportImage[]) => void; disabled: boolean }) {
  const { t } = useI18n();
  const c = t.characters.import;
  const [error, setError] = useState<string | null>(null);
  const [reading, setReading] = useState(false);

  async function add(files: File[]) {
    setReading(true);
    const room = files.slice(0, IMPORT_MAX_IMAGES - images.length);
    const next = [...images];
    let failed = false;
    for (const file of room) {
      const image = await prepare(file, next.some((i) => i.kind === "face") ? "angle" : "face");
      if (image) next.push(image);
      else failed = true;
    }
    setReading(false);
    setError(failed ? t.errors.unsupported_image : files.length > room.length ? fmt(c.maxImages, { n: IMPORT_MAX_IMAGES }) : null);
    onChange(next);
  }

  function setKind(id: string, kind: ImportKind) {
    onChange(images.map((i) => (i.id === id ? { ...i, kind } : kind === "face" && i.kind === "face" ? { ...i, kind: "angle" } : i)));
  }

  function remove(image: ImportImage) {
    URL.revokeObjectURL(image.preview);
    const rest = images.filter((i) => i.id !== image.id);
    onChange(image.kind === "face" ? rest.map((i, n) => (n === 0 ? { ...i, kind: "face" } : i)) : rest);
  }

  return (
    <div className="grid gap-3">
      <div>
        <p className="text-sm font-medium">{c.images}</p>
        <p className="mt-0.5 text-xs text-pewter">{c.imagesHint}</p>
      </div>
      {images.length > 0 && (
        <ul className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {images.map((i) => (
            <li key={i.id} className="overflow-hidden rounded-lg border bg-card">
              <div className="relative aspect-[3/4] bg-muted">
                <img src={i.preview} alt={i.label} className="size-full object-cover" />
                <Button type="button" size="sm" variant="outline" className="absolute right-1.5 top-1.5" aria-label={fmt(c.remove, { name: i.label })} disabled={disabled} onClick={() => remove(i)}><X /></Button>
              </div>
              <select aria-label={fmt(c.kindOf, { name: i.label })} value={i.kind} disabled={disabled} onChange={(e) => setKind(i.id, e.target.value as ImportKind)} className="h-9 w-full border-t bg-background px-2 text-xs">
                {/* The main portrait changes by choosing another picture, so there is always one. */}
                {(i.kind === "face" ? (["face"] as const) : (["face", "angle", "expression", "outfit"] as const)).map((k) => <option key={k} value={k}>{c.kinds[k]}</option>)}
              </select>
            </li>
          ))}
        </ul>
      )}
      <FileButton label={c.addImages} accept="image/*" multiple busy={reading} disabled={disabled || images.length >= IMPORT_MAX_IMAGES} onFiles={add} />
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </div>
  );
}

/** One-click import on an existing character. */
export function ImportImageButton({ characterId, kind, disabled, onDone, onError }: { characterId: string; kind: ImportKind; disabled: boolean; onDone: () => void; onError: (message: string | null) => void }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  async function send(files: File[]) {
    if (!confirm(t.characters.import.confirm)) return;
    setBusy(true);
    onError(null);
    let failure: string | null = null;
    for (const file of files) {
      const image = await prepare(file, kind);
      failure = image ? await uploadImage(t, characterId, image) : t.errors.unsupported_image;
      if (image) URL.revokeObjectURL(image.preview);
      if (failure) break;
    }
    setBusy(false);
    onError(failure);
    onDone();
  }
  return <FileButton label={t.characters.import.addImages} accept="image/*" multiple size="sm" busy={busy} disabled={disabled} onFiles={send} />;
}

export function FileButton({ label, accept, multiple = false, busy = false, disabled, size, onFiles }: { label: string; accept: string; multiple?: boolean; busy?: boolean; disabled: boolean; size?: "sm"; onFiles: (files: File[]) => void }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={input}
        type="file"
        hidden
        accept={accept}
        multiple={multiple}
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          e.target.value = ""; // the same file can be chosen again
          if (files.length) onFiles(files);
        }}
      />
      <Button type="button" variant="outline" size={size} className="justify-self-start" disabled={disabled || busy} onClick={() => input.current?.click()}>{busy ? <Loader2 className="animate-spin" /> : <ImagePlus />} {label}</Button>
    </>
  );
}
