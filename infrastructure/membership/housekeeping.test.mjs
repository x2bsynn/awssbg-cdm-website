import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { createHousekeeping } from "./housekeeping.mjs";

function harness() {
  const now = () => Date.parse("2026-12-15T00:00:00Z");
  const ay = "2026-2027";
  const cfg = { pk: "SETTINGS", sk: "CONFIG", rev: 2, academicYear: ay, emailRemindersEnabled: true, expirationNotificationsEnabled: true, reminderDays: [14, 7, 1] };
  const people = new Map();
  const terms = new Map();
  const mail = new Map();
  const opsLog = [];
  const add = (id, validTo, restriction = null, year = ay) => {
    const pk = "MEM#" + id;
    people.set(pk, { pk, sk: "IDENTITY", rev: 0, institutionalEmail: id + "@example.test", restriction });
    const person = terms.get(pk) || [];
    terms.set(pk, [...person, { pk, sk: "TERM#" + year, rev: 0, uuid: id, academicYear: year,
      status: "approved", validFrom: "2026-10-01", validTo }]);
  };
  const handler = createHousekeeping({
    get: async (pk) => pk === "SETTINGS" ? cfg : people.get(pk) || mail.get(pk),
    list: async idx => ({ items: [...terms.values()].flat().filter(t => "ROSTER#" + t.academicYear === idx), cursor: null }),
    query: async pk => ({ items: [...terms.get(pk)].sort((a, b) => b.sk.localeCompare(a.sk)) }),
    tx: async ops => { opsLog.push(ops); const item = ops.at(-1).put; mail.set(item.pk, item); },
    now, logger: { info() {} },
  });
  return { add, handler, mail, opsLog, cfg };
}
test("lifecycle queue respects current eligibility and is idempotent", async () => {
  const h = harness();
  h.add("reminder", "2026-12-22");
  h.add("expired", "2026-12-14");
  h.add("not-due", "2026-12-21");
  h.add("restricted", "2026-12-22", "revoked");
  h.add("renewed", "2026-12-14", null, "2025-2026");
  h.add("renewed", "2027-12-14");
  const first = await h.handler();
  equal(first.queued, 2);
  ok(h.mail.has("MAIL#lifecycle-reminder-2026-2027-reminder-7"));
  ok(h.mail.has("MAIL#lifecycle-expired-2026-2027-expired"));
  equal((await h.handler()).queued, 0);
  equal(h.opsLog[0][0].check.pk, "SETTINGS");
  equal(h.opsLog[0][0].old, 2);
});
test("lifecycle mail defaults to off and performs no writes", async () => {
  const h = harness();
  h.cfg.emailRemindersEnabled = undefined;
  h.cfg.expirationNotificationsEnabled = undefined;
  h.add("expired", "2026-12-14");
  const result = await h.handler();
  equal(result.queued, 0);
  equal(result.scanned, 0);
});
