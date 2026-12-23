import { isPrivateOfficerKey } from "./media-upload.js";

// Only active admin-page cards request a short-lived image link. Repeated
// assignments share the request; nothing is saved in local/session storage.
export function createStructurePhotos({
  preview,
  loadFile,
  makeUrl = (file) => URL.createObjectURL(file),
  revokeUrl = (url) => URL.revokeObjectURL(url),
  Observer = globalThis.IntersectionObserver,
  makeImage = () => new Image(),
  now = () => Date.now(),
} = {}) {
  const ttl = 45_000; // The media service signs downloads for 120 seconds.
  const links = new Map();
  let observer;
  let render = 0;

  function signedPhoto(key) {
    const time = now();
    for (const [savedKey, entry] of links) {
      if (entry.until < time) links.delete(savedKey);
    }
    const prior = links.get(key);
    if (prior) return prior.promise;
    const value = { until: time + ttl };
    value.promise = Promise.resolve().then(() => preview(key)).then((raw) => {
      const src = new URL(raw);
      if (src.protocol !== "https:" || src.username || src.password) {
        throw new Error("Unexpected officer photo URL");
      }
      return src.href;
    }).catch((error) => {
      if (links.get(key) === value) links.delete(key);
      throw error;
    });
    links.set(key, value);
    return value.promise;
  }

  function watch(tree) {
    const version = ++render;
    observer?.disconnect();
    observer = undefined;
    const cards = [...tree.querySelectorAll("[data-private-officer-photo]")];
    if (!cards.length || (!preview && !loadFile)) return;
    const mount = async (card) => {
      const key = card.dataset.privateOfficerPhoto;
      if (version !== render || !card.isConnected || !isPrivateOfficerKey(key)) return;
      let objectUrl;
      const release = () => {
        if (objectUrl) revokeUrl(objectUrl);
        objectUrl = undefined;
      };
      try {
        const payload = await (loadFile ? loadFile(key) : signedPhoto(key));
        const current = () => version === render && card.isConnected && card.dataset.privateOfficerPhoto === key;
        if (!current()) return;
        if (loadFile) objectUrl = makeUrl(payload);
        const photo = makeImage();
        photo.alt = ""; // The officer's name is already adjacent to the portrait.
        photo.referrerPolicy = "no-referrer";
        photo.decoding = "async";
        photo.onload = async () => {
          photo.onload = null;
          try {
            if (typeof photo.decode === "function") await photo.decode();
            if (current()) card.replaceChildren(photo);
          } catch {
            // An unavailable portrait leaves the initials in place.
          } finally {
            release();
          }
        };
        photo.onerror = release;
        photo.src = objectUrl || payload;
      } catch {
        release();
        // Keep the initials if the preview is unavailable or access has expired.
      }
    };
    if (!Observer) {
      cards.forEach(mount);
      return;
    }
    observer = new Observer((entries, instance) => {
      for (const {target, isIntersecting} of entries) {
        if (!isIntersecting) continue;
        instance.unobserve(target);
        mount(target);
      }
    }, {rootMargin: "260px 0px", threshold: 0.01});
    cards.forEach((card) => observer.observe(card));
  }

  return {watch};
}
