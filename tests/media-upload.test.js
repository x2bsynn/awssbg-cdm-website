const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const load = () => import("data:text/javascript;base64," + fs.readFileSync(
  path.join(__dirname, "../public/admin/dashboard/media-upload.js"),
).toString("base64"));
const key = "events/123e4567-e89b-12d3-a456-426614174000.png";
const photoKey = key.replace("events/", "officers/");
const cover = "https://cdn.example.test/" + key;
const api = "https://api.example.test/staging";

test("accepts square officer photos and recognizes only managed image paths", async () => {
  const { isSquareImage, managedEventKey, isPrivateOfficerKey } = await load();
  assert.equal(isSquareImage(600, 600), true);
  assert.equal(isSquareImage(0, 0), false);
  assert.equal(isSquareImage(100, 99), false);
  assert.equal(isSquareImage(1.5, 1.5), false);
  assert.equal(managedEventKey(cover), key);
  assert.equal(managedEventKey("https://cdn.example.test/else/" + key), null);
  assert.equal(managedEventKey("http://cdn.example.test/" + key), null);
  assert.equal(isPrivateOfficerKey(photoKey), true);
  assert.equal(isPrivateOfficerKey(cover), false);
});

test("stages the event, uploads multipart without the Cognito token, and publishes separately", async () => {
  const { createMediaClient } = await load();
  const requests = [];
  const replies = [
    Response.json({ key, uploadUrl: "https://s3.example.test/", fields: { key, "Content-Type": "image/png", policy: "sample" } }),
    new Response(null, { status: 204 }),
    Response.json({ key, url: cover }),
    Response.json({ key, url: cover }),
  ];
  const client = createMediaClient({ endpoint: api + "/", getToken: () => "test", send: async (...args) => {
    requests.push(args);
    return replies.shift();
  } });
  const file = new File(["img"], "cover.png", { type: "image/png" });
  assert.deepEqual(await client.upload("event", file), { key, url: cover });
  assert.equal(requests.length, 3);
  assert.equal(requests[0][0], api + "/uploads");
  assert.equal(requests[0][1].headers.Authorization, "Bearer test");
  assert.deepEqual(JSON.parse(requests[0][1].body), { kind: "event", contentType: "image/png", size: 3 });
  assert.equal(requests[1][0], "https://s3.example.test/");
  assert.equal(requests[1][1].headers, undefined);
  assert.equal(requests[1][1].credentials, "omit");
  assert.deepEqual([...requests[1][1].body.keys()], ["key", "Content-Type", "policy", "file"]);
  assert.deepEqual(JSON.parse(requests[2][1].body), { key, publish: false });
  await client.publishEvent(key);
  assert.deepEqual(JSON.parse(requests[3][1].body), { key, publish: true });
});

test("does not finalize an S3 upload that failed, or call a missing media endpoint", async () => {
  const { createMediaClient } = await load();
  const file = new File(["img"], "officer.png", { type: "image/png" });
  let requests = 0;
  const client = createMediaClient({ endpoint: api, getToken: () => "test", send: async () => {
    requests++;
    return requests === 1 ?
      Response.json({ key: photoKey, uploadUrl: "https://s3.example.test/", fields: { key: photoKey } }) :
      new Response(null, { status: 403 });
  } });
  await assert.rejects(client.upload("officer", file), /upload failed/);
  assert.equal(requests, 2);
  const unconfigured = createMediaClient({ getToken: () => "test", send: async () => { throw new Error("unexpected network"); } });
  await assert.rejects(unconfigured.upload("officer", file), /isn't configured/);
});
