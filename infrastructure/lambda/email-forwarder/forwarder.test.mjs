import test from "node:test";
import assert from "node:assert/strict";
import { createForwarder } from "./forwarder.mjs";

const env = { S3_BUCKET: "incoming-test", S3_PREFIX: "raw", FROM_EMAIL: "forward@example.test", FORWARD_TO: "admin@example.test" };
const event = { Records: [{ ses: { mail: { messageId: "mail-id", destination: ["original@example.test"] } } }] };

test("routes the original MIME body byte-for-byte with rewritten routing headers", async () => {
  const body = Buffer.concat([Buffer.from("--test\r\nContent-Type: application/octet-stream\r\n\r\n"), Buffer.from([0, 129, 255]), Buffer.from("\r\n--test--\r\n")]);
  const headers = Buffer.from("From: Example Sender <sender@example.test>\r\nTo: original@example.test\r\nSubject: Example\r\n continued\r\nDKIM-Signature: old signature\r\nBcc: removed@example.test\r\nContent-Type: multipart/mixed; boundary=test\r\n\r\n");
  const fixture = Buffer.concat([headers, body]);
  let sent;
  const handler = createForwarder({ env,
    getObject: async (input) => {
      assert.deepEqual(input, { Bucket: "incoming-test", Key: "raw/mail-id" });
      return { Body: { transformToByteArray: async () => new Uint8Array(fixture) } };
    },
    sendEmail: async (input) => { sent = input; },
  });
  assert.equal((await handler(event)).statusCode, 200);
  assert.deepEqual(sent.Destination.ToAddresses, [env.FORWARD_TO]);
  assert.equal(sent.FromEmailAddress, env.FROM_EMAIL);
  const bytes = sent.Content.Raw.Data;
  const split = bytes.indexOf("\r\n\r\n");
  const rewritten = bytes.subarray(0, split).toString("latin1");
  assert.match(rewritten, /Subject: Fwd: Example continued/);
  assert.match(rewritten, /Reply-To: Example Sender <sender@example\.test>/);
  assert.match(rewritten, /X-Original-To: original@example\.test/);
  assert.match(rewritten, /Content-Type: multipart\/mixed; boundary=test/);
  assert.doesNotMatch(rewritten, /^(DKIM-Signature|Bcc):/im);
  assert.deepEqual(bytes.subarray(split + 4), body);
});

test("rejects missing SES ID before storage and invalid stored mail before forwarding", async () => {
  let reads = 0;
  const handler = createForwarder({ env, getObject: async () => {
    reads++;
    return { Body: { transformToByteArray: async () => Buffer.from("Not an email") } };
  }, sendEmail: async () => { assert.fail("must not forward"); } });
  await assert.rejects(handler({ Records: [] }), /Missing SES message ID/);
  assert.equal(reads, 0);
  await assert.rejects(handler(event), /missing header separator/);
  assert.equal(reads, 1);
});
