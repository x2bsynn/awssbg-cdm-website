export const OFFICER_PHOTO_MAX_BYTES = 5 * 1024 * 1024;
export const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

export function isSquareImage(width, height) {
  return Number.isSafeInteger(width) && width > 0 && width === height;
}

export function managedEventKey(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return null;
    return /^\/(events\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:jpe?g|png|webp))$/i.exec(url.pathname)?.[1] ?? null;
  } catch {
    return null;
  }
}

export function isPrivateOfficerKey(value) {
  return typeof value === "string" &&
    /^officers\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:jpe?g|png|webp)$/i.test(value);
}

function requireSecureUrl(value, message) {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password) return url.href;
  } catch {
    // Bad URLs from a missing setup or malformed API response.
  }
  throw new Error(message);
}

async function mediaDeadline(run, { parent, ms, label }) {
  const controller = new AbortController();
  const message = (reason) => new Error(reason);
  const cancelled = () => message("Upload canceled. Your selection is still here.");
  if (parent?.aborted) throw cancelled();
  let expiry, onAbort;
  const stopped = new Promise((_, reject) => {
    const stop = (error) => {
      reject(error);
      controller.abort(error);
    };
    expiry = setTimeout(() => stop(message(`${label} timed out. Check your connection and try again.`)), ms);
    onAbort = () => stop(cancelled());
    parent?.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([stopped, Promise.resolve().then(() => {
      if (controller.signal.aborted) throw controller.signal.reason;
      return run(controller.signal);
    })]);
  } catch (error) {
    if (error instanceof TypeError && !controller.signal.aborted) {
      throw new Error(`${label} failed (network or browser block). Try again or check the failed request in Network.`);
    }
    throw error;
  } finally {
    clearTimeout(expiry);
    parent?.removeEventListener("abort", onAbort);
  }
}

export function createMediaClient({
  endpoint, getToken, send = fetch, requestMs = 25_000, uploadMs = 60_000,
}) {
  function baseUrl() {
    if (!endpoint) throw new Error("Image storage isn't configured for this deployment. No changes were saved.");
    const candidate = new URL(requireSecureUrl(endpoint, "Image storage configuration is invalid."));
    if (candidate.search || candidate.hash) throw new Error("Image storage configuration is invalid.");
    return candidate.href.replace(/\/+$/, "");
  }

  const labels = {
    "/uploads": "Preparing the upload",
    "/uploads/complete": "Verifying the stored image",
    "/downloads": "Opening the private preview",
  };
  async function request(path, payload, parent) {
    const url = baseUrl() + path;
    const token = getToken();
    if (!token) throw new Error("Your session has expired. Sign in again.");

    return mediaDeadline(async (signal) => {
      const response = await send(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        signal,
      });
      const data = await response.json().catch(() => null);
      if (response.status === 401 || response.status === 403) {
        throw new Error("Image storage requires an authorized admin session. Sign in again or check access.");
      }
      if (!response.ok || !data) {
        throw new Error(data?.message || `${labels[path]} failed (${response.status}).`);
      }
      return data;
    }, {parent, ms:requestMs, label:labels[path]});
  }

  const complete = (key, publish = false, parent) => request("/uploads/complete", { key, publish }, parent);

  return {
    configured: Boolean(endpoint),
    async upload(kind, file, onStatus = () => {}, parent) {
      onStatus("Preparing upload…");
      const { key, uploadUrl, fields } = await request("/uploads", {
        kind,
        contentType: file.type,
        size: file.size,
      }, parent);
      if (!key || !fields || typeof fields !== "object" || Array.isArray(fields)) {
        throw new Error("Image storage did not return a valid upload.");
      }
      const form = new FormData();
      for (const [name, value] of Object.entries(fields)) {
        if (typeof value !== "string" || name === "file") {
          throw new Error("Image storage returned invalid upload fields.");
        }
        form.append(name, value);
      }
      form.append("file", file);
      onStatus("Sending image to storage…");
      const source = requireSecureUrl(uploadUrl, "Image storage returned an invalid upload URL.");
      const upload = await mediaDeadline((signal) => send(source, {
        method: "POST",
        body: form,
        credentials: "omit",
        redirect: "error",
        signal,
      }), {parent, ms:uploadMs, label:"Sending the image to S3"});
      if (!upload.ok) throw new Error(`Image upload failed (${upload.status}). No changes were saved.`);
      onStatus("Checking uploaded image…");
      const result = await complete(key, false, parent);
      if (result.key !== key) throw new Error("Image storage could not confirm this upload.");
      if (kind === "event" || kind === "membershipQr") {
        result.url = requireSecureUrl(result.url, "Image storage did not return a published image URL.");
      }
      return result;
    },
    async publishEvent(key) {
      const result = await complete(key, true);
      if (result.key !== key) throw new Error("Image storage could not confirm publication.");
      return result;
    },
    async preview(key) {
      const result = await request("/downloads", { key });
      return requireSecureUrl(result.url, "Image storage did not return a preview URL.");
    },
  };
}

export function eventImageReference(event) {
  for (const field of ["coverImageUrl", "imageUrl", "coverImage", "image"]) {
    if (typeof event?.[field] === "string" && event[field].trim()) return event[field];
  }
  return "";
}
