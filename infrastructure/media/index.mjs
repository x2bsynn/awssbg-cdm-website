import { randomUUID } from "node:crypto";
import { GetObjectCommand, PutObjectCommand, HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { imageSize } from "image-size";

const LIMIT = 10 * 1024 * 1024;
const QR_LIMIT = 2 * 1024 * 1024;
const OFFICER_LIMIT = 5 * 1024 * 1024;
const EXTENSIONS = {"image/jpeg": "jpg", "image/png": "png", "image/webp": "webp"};
const TYPES = {jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp"};
const KEY = /^(events|officers|membership-qr)\/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.(jpg|jpeg|png|webp)$/i;
const SUBJECT = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const limitFor = kind => kind === "membership-qr" ? QR_LIMIT : kind === "officers" ? OFFICER_LIMIT : LIMIT;
const json = (statusCode, body) => ({statusCode, headers: {"content-type": "application/json", "cache-control": "no-store"}, body: JSON.stringify(body)});
const absent = error => ["NoSuchKey", "NotFound"].includes(error?.name) || error?.$metadata?.httpStatusCode === 404;
const groups = value => Array.isArray(value) ? value : String(value || "")
  .replace(/^\[|\]$/g, "").split(",").map(group => group.trim().replace(/^"|"$/g, ""));

export function validateImage(bytes, type, kind) {
  if (bytes.length < 1 || bytes.length > limitFor(kind)) return false;
  try {
    const {width, height, type: format, orientation} = imageSize(bytes);
    const actual = {jpg: "image/jpeg", png: "image/png", webp: "image/webp"}[format];
    const [w, h] = [5, 6, 7, 8].includes(orientation) ? [height, width] : [width, height];
    return actual === type && w > 0 && h > 0 && w <= 12000 && h <= 12000 &&
      (kind === "events" ? w * 9 === h * 16 : w === h) && (kind !== "membership-qr" || (w >= 128 && w <= 2048));
  } catch {
    return false;
  }
}

export function makeHandler({
  s3 = new S3Client({}), bucket = process.env.MEDIA_BUCKET, cdn = process.env.MEDIA_CDN,
  newId = randomUUID, signPost = createPresignedPost, signGet = getSignedUrl,
} = {}) {
  const find = async (key, head = false) => {
    try {
      const Command = head ? HeadObjectCommand : GetObjectCommand;
      return await s3.send(new Command({Bucket: bucket, Key: key}));
    } catch (error) {
      if (absent(error)) return null;
      throw error;
    }
  };
  const signedRead = key => signGet(s3, new GetObjectCommand({Bucket: bucket, Key: key}), {expiresIn: 120});

  return async event => {
    // API Gateway verifies issuer, audience and expiry. Never trust client-provided groups.
    const claims = event?.requestContext?.authorizer?.jwt?.claims;
    if (claims?.token_use !== "id" || !SUBJECT.test(claims?.sub || "") || !groups(claims?.["cognito:groups"]).includes("Admins"))
      return json(403, {message: "An administrator session is required."});
    if (!bucket || !cdn) return json(503, {message: "Media storage is not configured."});

    let data;
    try {
      data = JSON.parse(event.body || "{}");
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
    } catch {
      return json(400, {message: "Invalid request body."});
    }
    try {
      if (event.routeKey === "POST /uploads") {
        const folder = {event: "events", officer: "officers", membershipQr: "membership-qr"}[data.kind];
        const ext = typeof data.contentType === "string" && Object.hasOwn(EXTENSIONS, data.contentType)
          ? EXTENSIONS[data.contentType] : "";
        if (!["events", "officers", "membership-qr"].includes(folder) || !ext || !Number.isInteger(data.size) || data.size < 1 || data.size > limitFor(folder))
          return json(400, {message: "Select a JPEG, PNG, or WebP up to " + (folder === "membership-qr" ? "2 MB." : folder === "officers" ? "5 MB." : "10 MB.")});
        const key = `${folder}/${newId()}.${ext}`;
        const staging = `incoming/${claims.sub}/${key}`;
        const {url, fields} = await signPost(s3, {
          Bucket: bucket, Key: staging, Expires: 300,
          Fields: {"Content-Type": data.contentType},
          Conditions: [["eq", "$Content-Type", data.contentType], ["content-length-range", data.size, data.size]],
        });
        return json(200, {key, uploadUrl: url, fields});
      }

      if (typeof data.key !== "string" || !KEY.test(data.key)) return json(400, {message: "Invalid image reference."});
      const key = data.key;
      const folder = key.split("/")[0];
      const isEvent = folder === "events";
      const isQr = folder === "membership-qr";
      const draft = `drafts/${key}`;

      if (event.routeKey === "POST /downloads") {
        const paths = isEvent ? [key, draft] : [key];
        for (const path of paths) {
          if (await find(path, true)) return json(200, {url: await signedRead(path)});
        }
        return json(404, {message: "Image not found."});
      }
      if (event.routeKey !== "POST /uploads/complete") return json(404, {message: "Unknown media route."});

      const url = (isEvent || isQr) ? `${cdn.replace(/\/$/, "")}/${key}` : undefined;
      const publish = isEvent && data.publish === true;
      if (await find(key, true)) return json(200, {key, ...(url ? {url} : {})});
      if (isEvent && !publish && await find(draft, true)) return json(200, {key, url});

      const source = (publish ? await find(draft) : null) || await find(`incoming/${claims.sub}/${key}`);
      if (!source) return json(404, {message: "Upload not found. Select the image and retry."});
      if (!source.ContentLength || source.ContentLength > limitFor(folder)) return json(422, {message: "Image exceeds the upload limit."});
      const bytes = await source.Body.transformToByteArray();
      const mime = TYPES[key.split(".").pop().toLowerCase()];
      if (!validateImage(bytes, mime, folder))
        return json(422, {message: isEvent ? "That file is not a valid 16:9 image." : "That file is not a valid square photo."});

      // Write exactly the validated bytes. Never copy an untrusted staging object by key.
      await s3.send(new PutObjectCommand({
        Bucket: bucket, Key: isEvent && !publish ? draft : key, Body: bytes, ContentType: mime,
        CacheControl: (publish || isQr) ? "public, max-age=3600" : "private, no-store",
      }));
      return json(200, {key, ...(url ? {url} : {})});
    } catch (error) {
      console.error("Admin media request failed", error?.name || "Error");
      return json(502, {message: "Image storage is unavailable. Try again before saving."});
    }
  };
}

export const handler = makeHandler();
