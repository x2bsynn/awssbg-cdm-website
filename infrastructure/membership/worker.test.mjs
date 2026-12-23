import { test } from "node:test";
import { deepEqual, equal, rejects } from "node:assert/strict";
import { createWorker } from "./worker.mjs";
import { createDeliveryHandler } from "./delivery.mjs";

const start = Date.parse("2026-12-15T00:00:00Z");
function harness(seed = {}) {
  let now = start;
  let row = { pk: "MAIL#job", sk: "JOB", ix: "OUTBOX", ixSort: "2026-12-15T00:00:00.000Z#job", rev: 0,
    status: "queued", attempts: 0, to: "private@example.test", subject: "Test", text: "Invitation URL", html: "<p>Private</p>", ...seed };
  let sends = 0;
  let fail = false;
  const access = {
    get: async (pk, sk) => row.pk === pk && row.sk === sk ? { ...row } : null,
    list: async (ix, { upperBound }) => ({ items: row.ix === ix && row.ixSort <= upperBound ? [{ ...row }] : [] }),
    tx: async ([{ put, old }]) => {
      if (row.rev !== old) throw Object.assign(new Error("race"), { name: "ConditionalCheckFailedException" });
      row = { ...put };
    },
    sendEmail: async () => {
      sends++;
      if (fail) throw Object.assign(new Error("private@example.test"), { name: "MessageRejected" });
      return { messageId: "sent-id" };
    },
    logger: { info() {} }, now: () => now,
  };
  return { access, worker: createWorker(access), delivery: createDeliveryHandler({ ...access, config: () => "set" }), row: () => row,
    sends: () => sends, fail: () => { fail = true; }, advance: ms => { now += ms; } };
}

test("one concurrent mail claim wins, and successful receipt drops message contents", async () => {
  const h = harness();
  await Promise.all([h.worker(), h.worker()]);
  equal(h.sends(), 1);
  const { status, messageId, to, text, html, subject, ix, ixSort } = h.row();
  deepEqual({ status, messageId }, { status: "sent", messageId: "sent-id" });
  for (const field of [to, text, html, subject, ix, ixSort]) equal(field, undefined);
});
test("worker retries not before due date, then redacts terminal job without changing membership state", async () => {
  const h = harness({ attempts: 4 });
  h.fail();
  await h.worker();
  equal(h.row().status, "queued");
  equal(h.row().lastError, "MessageRejected");
  await h.worker();
  equal(h.sends(), 1);
  h.advance(16 * 60000 + 1);
  await h.worker();
  equal(h.row().status, "failed");
  equal(h.row().to, undefined);
  equal(h.row().html, undefined);
});
test("last expired lease becomes a terminal failure instead of resending", async () => {
  const h = harness({ status: "sending", attempts: 6 });
  await h.worker();
  equal(h.sends(), 0);
  equal(h.row().lastError, "LeaseExpired");
});
const event = (type, messageId = "sent-id", time = "2026-12-16T00:00:00Z") => ({
  source: "aws.ses", "detail-type": type, time,
  detail: { mail: { messageId, destination: ["private@example.test"], tags: {
    "ses:configuration-set": ["set"], membership_job: [Buffer.from("MAIL#job").toString("base64url")],
  } } },
});
test("delivery events correlate with SES receipt, discard other receipts and suppress late delay", async () => {
  const h = harness();
  await rejects(h.delivery(event("Email Delivered")), /still being recorded/);
  await h.worker();
  await h.delivery(event("Email Delivered", "unrelated"));
  equal(h.row().deliveryStatus, undefined);
  await h.delivery(event("Email Delivered"));
  await h.delivery(event("Email Delivery Delayed", "sent-id", "2026-12-17T00:00:00Z"));
  equal(h.row().deliveryStatus, "delivered");
  equal(h.row().deliveryAt, "2026-12-16T00:00:00Z");
  equal(h.row().destination, undefined);
});
