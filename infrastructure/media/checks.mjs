import {test} from "node:test";
import assert from "node:assert/strict";
import {makeHandler, validateImage} from "./index.mjs";

const sub = "11111111-1111-4111-a111-111111111111";
const id = "22222222-2222-4222-a222-222222222222";
// Small header fixtures isolate geometry and format detection.
const png = (w, h) => {
  const data = Buffer.alloc(33);
  Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(data);
  data.writeUInt32BE(w, 16); data.writeUInt32BE(h, 20);
  data[24] = 8; data[25] = 2;
  return data;
};
const media = key => `https://media.example/${key}`;
const missing = () => Object.assign(new Error("missing"), {name: "NoSuchKey"});
const make = () => {
  const objects = new Map();
  const handler = makeHandler({
    bucket: "bucket", cdn: "https://media.example", newId: () => id,
    signPost: async (_s3, request) => ({url: "https://upload.example", fields: {key: request.Key, conditions: request.Conditions}}),
    signGet: async (_s3, request) => `signed:${request.input.Key}`,
    s3: {send: async command => {
      const {Key, Body} = command.input;
      if (command.constructor.name === "PutObjectCommand") {objects.set(Key, Buffer.from(Body)); return {};}
      if (!objects.has(Key)) throw missing();
      const bytes = objects.get(Key);
      return {ContentLength: bytes.length, Body: {transformToByteArray: async () => bytes}};
    }},
  });
  const call = async (path, data, claims = {sub, token_use: "id", "cognito:groups": "[Admins]"}) => {
    const r = await handler({routeKey: `POST ${path}`, body: JSON.stringify(data), requestContext: {authorizer: {jwt: {claims}}}});
    return {status: r.statusCode, ...JSON.parse(r.body)};
  };
  return {call, objects};
};

test("recognizes exact poster and portrait geometry and rejects type mismatches", () => {
  assert.equal(validateImage(png(1920, 1080), "image/png", "events"), true);
  assert.equal(validateImage(png(600, 600), "image/png", "officers"), true);
  assert.equal(validateImage(png(600, 601), "image/png", "officers"), false);
  assert.equal(validateImage(png(1920, 1080), "image/jpeg", "events"), false);
});
test("denies non-admins and does not accept access tokens for this client contract", async () => {
  const {call} = make();
  assert.equal((await call("/uploads", {}, {sub, token_use: "id", "cognito:groups": "Members"})).status, 403);
  assert.equal((await call("/uploads", {}, {sub, token_use: "access", "cognito:groups": "Admins"})).status, 403);
});
test("restricts signed upload size, type and staging key", async () => {
  const {call} = make();
  const signed = await call("/uploads", {kind:"event", size:33, contentType:"image/png"});
  assert.equal(signed.status, 200);
  assert.equal(signed.fields.key, `incoming/${sub}/events/${id}.png`);
  assert.deepEqual(signed.fields.conditions, [["eq", "$Content-Type", "image/png"], ["content-length-range", 33, 33]]);
  assert.equal((await call("/uploads", {kind:"event", size:10*1024*1024+1, contentType:"image/png"})).status, 400);
});
test("draft posters stay private until explicitly published; published URLs are stable", async () => {
  const {call, objects} = make();
  const key = `events/${id}.png`;
  objects.set(`incoming/${sub}/${key}`, png(1920, 1080));
  assert.deepEqual(await call("/uploads/complete", {key}), {status:200,key,url:media(key)});
  assert.equal(objects.has(key), false);
  assert.equal((await call("/downloads", {key})).url, `signed:drafts/${key}`);
  assert.equal((await call("/uploads/complete", {key,publish:true})).url, media(key));
  assert.equal(objects.has(key), true);
});
test("officer photos stay private even when publish is supplied; malformed keys and ratios fail", async () => {
  const {call, objects} = make();
  const key = `officers/${id}.png`;
  objects.set(`incoming/${sub}/${key}`, png(700, 650));
  assert.equal((await call("/uploads/complete", {key})).status, 422);
  objects.set(`incoming/${sub}/${key}`, png(600, 600));
  assert.deepEqual(await call("/uploads/complete", {key,publish:true}), {status:200,key});
  assert.equal((await call("/downloads", {key})).url, `signed:${key}`);
  assert.equal((await call("/downloads", {key:`incoming/${sub}/${key}`})).status, 400);
});
test("payment QR is public only under its own restricted media prefix", async () => {
  const {call, objects} = make();
  const key = 'membership-qr/'+id+'.png';
  const signed = await call('/uploads',{kind:'membershipQr',size:33,contentType:'image/png'});
  assert.equal(signed.fields.key,'incoming/'+sub+'/'+key);
  assert.equal((await call('/uploads',{kind:'membershipQr',size:2*1024*1024+1,contentType:'image/png'})).status,400);
  objects.set(signed.fields.key,png(700,650));
  assert.equal((await call('/uploads/complete',{key})).status,422);
  objects.set(signed.fields.key,png(750,750));
  assert.deepEqual(await call('/uploads/complete',{key}),{status:200,key,url:media(key)});
  assert.equal(objects.has(key),true);
});
