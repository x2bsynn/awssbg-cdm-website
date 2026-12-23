import { eventImageReference, IMAGE_TYPES, managedEventKey } from "./media-upload.js";
export const PUBMAT_MAX_BYTES = 10 * 1024 * 1024;
export function isLandscape16x9(width, height) {
  return (
    Number.isSafeInteger(width) &&
    Number.isSafeInteger(height) &&
    width > 0 &&
    height > 0 &&
    width * 9 === height * 16
  );
}

export function createPubmatControl({ mediaClient } = {}) {
  const byId = (id) => document.getElementById(id);
  const input = byId("event-pubmat"),
    panel = byId("pubmat-upload");
  const preview = byId("pubmat-preview"),
    empty = byId("pubmat-empty");
  let image = byId("pubmat-image");
  const status = byId("pubmat-status"),
    remove = byId("pubmat-remove"),
    choose = byId("pubmat-choose");
  const chooseLabel = byId("pubmat-choose-label"),
    fileInfo = byId("pubmat-file-info");
  const filename = byId("pubmat-filename"),
    meta = byId("pubmat-meta"),
    validLabel = byId("pubmat-valid-label");
  let url = "",
    valid = false,
    existing = false,
    storedSource = "",
    storedRecord,
    revision = 0,
    dragDepth = 0;

  function message(text, error = false) {
    status.textContent = text;
    status.classList.toggle("pubmat-error", error);
    panel.classList.toggle("has-error", error);
    choose.setAttribute("aria-invalid", String(error));
  }
  function clearUrl() {
    if (url) URL.revokeObjectURL(url);
    url = "";
    image.removeAttribute("src");
    preview.hidden = true;
    delete preview.dataset.state;
    empty.hidden = false;
    fileInfo.hidden = true;
    remove.hidden = true;
    chooseLabel.textContent = "Choose image";
    panel.classList.remove("has-image");
  }
  function showImage(loaded, name, w, h, size = "", saved = false) {
    // Move the already-loaded element into the form instead of assigning its
    // URL to a second image, which can download a private no-store image twice.
    loaded.id = image.id;
    loaded.alt = image.alt;
    loaded.className = image.className;
    loaded.onload = null;
    loaded.onerror = null;
    image.replaceWith(loaded);
    image = loaded;
    preview.hidden = false;
    delete preview.dataset.state;
    empty.hidden = true;
    fileInfo.hidden = false;
    remove.hidden = saved;
    filename.textContent = name;
    filename.title = name;
    meta.textContent = `${w} × ${h} px · 16:9${size ? " · " + size : ""}`;
    validLabel.textContent = saved
      ? "Existing publication material"
      : "Image validated";
    chooseLabel.textContent = "Replace image";
    panel.classList.add("has-image");
    if (!saved || status.textContent === "Loading current image…") message("");
  }
  function reset(record) {
    revision++;
    clearUrl();
    input.value = "";
    valid = false;
    existing = false;
    storedRecord = record;
    storedSource = eventImageReference(record);
    panel.removeAttribute("aria-busy");
    panel.classList.remove("is-dragging");
    dragDepth = 0;
    message("");
    if (!storedSource) return;

    const token = revision;
    const key = managedEventKey(storedSource);
    panel.setAttribute("aria-busy", "true");
    // Use the final preview layout before the browser downloads anything.
    // Replacing the empty drop zone after the download shifts the whole form.
    panel.classList.add("has-image");
    preview.hidden = false;
    preview.dataset.state = "loading";
    empty.hidden = true;
    filename.textContent = "Current event image";
    filename.title = "";
    fileInfo.hidden = false;
    validLabel.textContent = "Existing publication material";
    meta.textContent = "Loading preview…";
    chooseLabel.textContent = "Replace image";
    if (key) {
      // These files already passed validation on upload. Editing event details
      // should not have to wait for the full-size preview to download again.
      existing = true;
    }
    message("Loading current image…");
    function checkImage(source, fallback) {
      let candidate;
      try {
        candidate = new URL(source, location.origin);
      } catch {
        return fallback();
      }
      if (candidate.protocol !== "https:" && !(
        candidate.protocol === "http:" && candidate.origin === location.origin
      )) return fallback();
      const check = new Image();
      check.referrerPolicy = "no-referrer";
      check.decoding = "async";
      check.onload = async () => {
        if (token !== revision || input.files.length) return;
        if (!isLandscape16x9(check.naturalWidth, check.naturalHeight)) return fallback();
        try {
          if (typeof check.decode === "function") await check.decode();
        } catch {
          return fallback();
        }
        if (token !== revision || input.files.length) return;
        panel.removeAttribute("aria-busy");
        existing = true;
        showImage(check, "Current event image", check.naturalWidth, check.naturalHeight, "", true);
      };
      check.onerror = fallback;
      check.src = candidate.href;
    }

    const failed = () => {
      if (token !== revision) return;
      panel.removeAttribute("aria-busy");
      preview.dataset.state = "unavailable";
      meta.textContent = "Preview unavailable";
      if (key) {
        existing = true;
        filename.textContent = "Current event image";
        fileInfo.hidden = false;
        validLabel.textContent = "Existing publication material";
        meta.textContent = "Preview unavailable";
        chooseLabel.textContent = "Replace image";
        if (status.textContent === "Loading current image…") {
          message("Preview unavailable. The existing image reference will be kept.");
        }
      } else {
        message("Unable to preview the current image. Choose a valid replacement.", true);
      }
    };
    const tryPrivate = () => {
      if (token !== revision) return;
      if (!key || !mediaClient?.configured) return failed();
      mediaClient.preview(key).then((src) => {
        if (token === revision) checkImage(src, failed);
      }).catch(failed);
    };
    // The stable URL resolves directly after publication; drafts use an admin-only preview.
    if (key && String(record?.status).toLowerCase() !== "published") tryPrivate();
    else checkImage(storedSource, tryPrivate);
  }
  function sizeLabel(bytes) {
    return bytes >= 1024 * 1024
      ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
      : `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  function validateSelection() {
    const token = ++revision;
    clearUrl();
    valid = false;
    existing = false;
    panel.removeAttribute("aria-busy");
    const file = input.files[0];
    if (!file) {
      message("Choose a 16:9 publication material.", true);
      return;
    }
    if (!IMAGE_TYPES.has(file.type) || file.size < 1 || file.size > PUBMAT_MAX_BYTES) {
      input.value = "";
      message("Choose a JPG, PNG or WebP image up to 10 MB.", true);
      return;
    }
    message("Checking image dimensions…");
    panel.setAttribute("aria-busy", "true");
    url = URL.createObjectURL(file);
    const check = new Image();
    check.decoding = "async";
    check.onload = () => {
      if (token !== revision) return;
      panel.removeAttribute("aria-busy");
      const w = check.naturalWidth,
        h = check.naturalHeight;
      if (!isLandscape16x9(w, h)) {
        clearUrl();
        input.value = "";
        message(
          `This image is ${w} × ${h}. Choose a 16:9 landscape image (e.g. 1920 × 1080).`,
          true,
        );
        return;
      }
      valid = true;
      showImage(check, file.name, w, h, sizeLabel(file.size));
    };
    check.onerror = () => {
      if (token !== revision) return;
      panel.removeAttribute("aria-busy");
      clearUrl();
      input.value = "";
      message("Unable to read this image. Choose a valid image file.", true);
    };
    check.src = url;
  }
  choose.addEventListener("click", () => input.click());
  input.addEventListener("change", validateSelection);
  remove.addEventListener("click", () => {
    reset(storedRecord);
    choose.focus();
  });
  // File dropping is optional; the keyboard-accessible Choose image button always works.
  panel.addEventListener("dragenter", (event) => {
    if (!Array.from(event.dataTransfer?.types || []).includes("Files")) return;
    event.preventDefault();
    dragDepth++;
    panel.classList.add("is-dragging");
  });
  panel.addEventListener("dragover", (event) => {
    if (!Array.from(event.dataTransfer?.types || []).includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  });
  panel.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) panel.classList.remove("is-dragging");
  });
  panel.addEventListener("drop", (event) => {
    if (!event.dataTransfer?.files.length) return;
    event.preventDefault();
    dragDepth = 0;
    panel.classList.remove("is-dragging");
    if (event.dataTransfer.files.length !== 1) {
      message(
        "Choose one publication material at a time.",
        !valid && !existing,
      );
      return;
    }
    try {
      input.files = event.dataTransfer.files;
    } catch {
      message(
        "Please use Choose image to select the file.",
        !valid && !existing,
      );
      return;
    }
    validateSelection();
  });
  return {
    reset,
    snapshot: () => ({ revision, file: input.files[0]?.name || "", source: storedSource }),
    existingSource: () => existing ? storedSource : "",
    selectedFile: () => valid ? input.files[0] : null,
    setStatus: message,
    validate() {
      if (existing || valid) return true;
      if (panel.getAttribute("aria-busy") === "true") {
        choose.focus();
        return false;
      }
      if (!status.classList.contains("pubmat-error"))
        message("A valid 16:9 publication material is required.", true);
      choose.focus();
      return false;
    },
  };
}
