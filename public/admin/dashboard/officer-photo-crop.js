import { IMAGE_TYPES, isPrivateOfficerKey, OFFICER_PHOTO_MAX_BYTES } from "./media-upload.js";

// All crop operations run in the browser. The original never gets uploaded.
export const OFFICER_SOURCE_MAX_BYTES = 15 * 1024 * 1024;
export const CENTER_CROP = Object.freeze({ zoom: 1, horizontal: 50, vertical: 50 });

export function officerCropRect(width, height, settings = CENTER_CROP) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
      width < 1 || height < 1 || width * height > 36_000_000) {
    throw new Error("Choose a photo no larger than 36 megapixels.");
  }
  const clamp = (v, low, high, fallback) =>
    Number.isFinite(v) ? Math.min(high, Math.max(low, v)) : fallback;
  const zoom = clamp(settings.zoom, 1, 3, 1);
  const horizontal = clamp(settings.horizontal, 0, 100, 50) / 100;
  const vertical = clamp(settings.vertical, 0, 100, 50) / 100;
  const side = Math.min(width, height) / zoom;
  return { x: (width - side) * horizontal, y: (height - side) * vertical, side };
}

function cropSettingsFromOffset(width, height, zoom, side, x, y) {
  const percentage = (offset, travel) => travel > 0
    ? Math.max(0, Math.min(100, 100 * offset / travel)) : 50;
  return {
    zoom,
    horizontal: percentage(x, width - side),
    vertical: percentage(y, height - side),
  };
}

export function panOfficerCrop(width, height, settings, dx, dy, frameWidth) {
  const rect = officerCropRect(width, height, settings);
  if (!(frameWidth > 0)) return settings;
  const scale = rect.side / frameWidth;
  return cropSettingsFromOffset(width, height, settings.zoom, rect.side,
    rect.x - dx * scale, rect.y - dy * scale);
}

export function zoomOfficerCrop(width, height, settings, zoom) {
  const current = officerCropRect(width, height, settings);
  const clamped = Math.max(1, Math.min(3, zoom));
  const nextSide = Math.min(width, height) / clamped;
  return cropSettingsFromOffset(width, height, clamped, nextSide,
    current.x + (current.side - nextSide) / 2,
    current.y + (current.side - nextSide) / 2);
}

export function drawOfficerCrop(canvas, image, settings, previewPixels) {
  const rect = officerCropRect(image.naturalWidth, image.naturalHeight, settings);
  const pixels = previewPixels || Math.min(1024, Math.max(1, Math.round(rect.side)));
  if (canvas.width !== pixels) canvas.width = pixels;
  if (canvas.height !== pixels) canvas.height = pixels;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("This browser could not open the crop preview.");
  ctx.clearRect(0, 0, pixels, pixels);
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(image, rect.x, rect.y, rect.side, rect.side, 0, 0, pixels, pixels);
  return pixels;
}

export async function exportOfficerCrop(canvas, image, file, settings) {
  const pixels = drawOfficerCrop(canvas, image, settings);
  const preferred = file.type === "image/png" || file.type === "image/webp" ? file.type : "image/jpeg";
  const blob = await new Promise(resolve => canvas.toBlob(resolve, preferred, 0.94));
  if (!blob || !blob.size) throw new Error("Could not prepare the crop. Choose a different photo.");
  const ext = blob.type === "image/png" ? "png" : blob.type === "image/webp" ? "webp" : "jpg";
  const base = file.name.replace(/\.[^.]+$/, "") || "officer-photo";
  return { file: new File([blob], `${base}-square.${ext}`, { type: blob.type }), pixels };
}

// The admin API signs the download first. Never send that API's login token
// to S3, and do not cache the image or write the signed URL into the record.
export async function readStoredOfficerPhoto(key, { preview, send = fetch, signal } = {}) {
  if (!isPrivateOfficerKey(key) || !preview) throw new Error("This saved photo can't be edited directly.");
  const source = new URL(await preview(key));
  if (source.protocol !== "https:" || source.username || source.password) {
    throw new Error("Invalid private photo link.");
  }
  if (signal?.aborted) throw new DOMException("Download canceled", "AbortError");
  const response = await send(source.href, {
    method: "GET", credentials: "omit", cache: "no-store", redirect: "error",
    referrerPolicy: "no-referrer", signal,
  });
  if (!response.ok) throw new Error("Could not open the saved photo. Try Edit photo again.");
  if (Number(response.headers?.get("content-length")) > OFFICER_PHOTO_MAX_BYTES) {
    throw new Error("The saved photo is too large to edit here.");
  }
  const blob = await response.blob();
  if (!blob.size || blob.size > OFFICER_PHOTO_MAX_BYTES || !IMAGE_TYPES.has(blob.type)) {
    throw new Error("The saved photo isn't a supported JPG, PNG, or WebP.");
  }
  const ext = key.split(".").pop().toLowerCase();
  return new File([blob], `officer-photo.${ext}`, {type: blob.type});
}

// Shared, bounded cache for the signed-in admin's current tab only. The
// same immutable photo key is used by Structure, the form, and the cropper.
export function createOfficerPhotoStore({load, getSession, now = () => Date.now(), ttl = 90_000, maxEntries = 10}) {
  let identity = null;
  const entries = new Map();
  function clear() {
    for (const entry of entries.values()) if (entry.pending) entry.controller.abort();
    entries.clear();
    identity = null;
  }
  function get(key) {
    const active = getSession();
    if (identity !== active) {
      clear();
      identity = active;
    }
    if (!active || !isPrivateOfficerKey(key)) return Promise.reject(new Error("Sign in to see the private photo."));
    const time = now();
    for (const [id, entry] of entries) if (!entry.pending && entry.until <= time) entries.delete(id);
    const hit = entries.get(key);
    if (hit) {
      entries.delete(key);
      entries.set(key, hit);
      return hit.promise;
    }
    const entry = { controller:new AbortController(), pending:true, until:0 };
    const sameSession = () => identity === active && getSession() === active && !entry.controller.signal.aborted;
    entry.promise = Promise.resolve().then(() => {
      if (!sameSession()) throw new Error("Photo session changed.");
      return load(key, entry.controller.signal);
    }).then(file => {
      if (!sameSession()) throw new Error("Photo session changed.");
      entry.until = now() + ttl;
      entry.pending = false;
      while (entries.size > maxEntries) {
        const evict = [...entries].find(([,value]) => !value.pending);
        if (!evict) break;
        entries.delete(evict[0]);
      }
      return file;
    }).catch(error => {
      if (entries.get(key) === entry) entries.delete(key);
      throw error;
    });
    entries.set(key, entry);
    return entry.promise;
  }
  return { get, clear };
}
