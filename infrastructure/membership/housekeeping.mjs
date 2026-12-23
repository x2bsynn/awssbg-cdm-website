import { get, query, list, tx } from "./aws.mjs";

const DAY = 86400000;
const restriction = new Set(["alumni", "suspended", "revoked"]);
const emailOk = e => typeof e === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
const escape = s => s.replace(/[&<>"]/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"})[c]);
const contention = err => err?.name === "ConditionalCheckFailedException" ||
  (err?.name === "TransactionCanceledException" && err?.CancellationReasons?.some(x => x.Code === "ConditionalCheckFailed"));

export function createHousekeeping({ get, query, list, tx, now = Date.now, logger = console }) {
  return async function housekeeping() {
    const summary = { scanned: 0, queued: 0, skipped: 0, conflicts: 0 };
    const cfg = await get("SETTINGS", "CONFIG");
    const ay = /^(20\d\d)-(20\d\d)$/.exec(cfg?.academicYear || "");
    if ((!cfg?.emailRemindersEnabled && !cfg?.expirationNotificationsEnabled) || !ay || Number(ay[1]) + 1 !== Number(ay[2])) return summary;
    const leads = new Set((cfg.emailRemindersEnabled === true && Array.isArray(cfg.reminderDays) ? cfg.reminderDays : []).filter(x => Number.isInteger(x) && x > 0 && x <= 90));
    const today = new Date(now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const timestamp = new Date(now()).toISOString();
    const deadline = now() + 600000;
    for (const year of new Set([cfg.academicYear, `${Number(ay[1]) - 1}-${ay[1]}`])) {
      let cursor;
      do {
        const page = await list("ROSTER#" + year, { cursor, limit: 100 });
        cursor = page.cursor;
        for (let offset = 0; offset < page.items.length; offset += 12) {
          if (now() >= deadline) throw new Error("Membership reminders exceeded the daily processing budget");
          await Promise.all(page.items.slice(offset, offset + 12).map(async indexed => {
            summary.scanned++;
            const days = Math.floor((Date.parse(indexed.validTo) - Date.parse(today)) / DAY);
            if (!(leads.has(days) || (cfg.expirationNotificationsEnabled === true && days <= -1 && days >= -3)) || indexed.validFrom > today) {
              summary.skipped++;
              return;
            }
            const { items: [term] } = await query("MEM#" + indexed.uuid, { prefix: "TERM#", limit: 1, desc: true });
            if (!term || term.academicYear !== year || term.status !== "approved" || term.validFrom > today ||
              term.validTo !== indexed.validTo) { summary.skipped++; return; }
            const member = await get("MEM#" + indexed.uuid, "IDENTITY");
            if (!member || restriction.has(member.restriction) || !emailOk(member.institutionalEmail)) {
              summary.skipped++;
              return;
            }
            const id = `lifecycle-${term.uuid}-${year}-${days < 0 ? "expired" : "reminder-" + days}`;
            if (await get("MAIL#" + id, "JOB")) { summary.skipped++; return; }
            const subject = days < 0 ? "Your AWSSBG-CDM membership has expired" : "Your AWSSBG-CDM membership is nearing expiration";
            const line = days < 0
              ? `Your membership for academic year ${year} ended on ${term.validTo}. Your membership ID remains yours.`
              : `Your membership for academic year ${year} is valid through ${term.validTo}, Philippine time.`;
            const paragraphs = [line, "Use the membership portal to check your current status and renewal eligibility."];
            if (emailOk(cfg.contactEmail)) paragraphs.push("Questions? Contact " + cfg.contactEmail + ".");
            const job = { pk: "MAIL#" + id, sk: "JOB", ix: "OUTBOX", ixSort: timestamp + "#" + id, rev: 0,
              to: member.institutionalEmail, subject, text: paragraphs.join("\n\n"),
              html: "<!doctype html><html><body style=\"font-family:system-ui;background:#edf3fa;color:#102344;padding:24px\"><main style=\"max-width:620px;margin:auto;background:white;padding:28px;border-radius:16px\"><p>AWS Student Builder Group · Colegio de Muntinlupa</p><h1>" +
                escape(subject) + "</h1>" + paragraphs.map(s => "<p>" + escape(s) + "</p>").join("") + "</main></body></html>",
              attempts: 0, status: "queued" };
            try {
              await tx([
                { check: { pk: cfg.pk, sk: cfg.sk }, old: cfg.rev },
                { check: { pk: member.pk, sk: member.sk }, old: member.rev },
                { check: { pk: term.pk, sk: term.sk }, old: term.rev },
                { put: job },
              ]);
              summary.queued++;
            } catch (error) {
              if (!contention(error)) throw new Error("Could not queue a membership lifecycle job");
              summary.conflicts++;
            }
          }));
        }
      } while (cursor);
    }
    logger.info("Membership lifecycle processing counts", summary);
    return summary;
  };
}

export const handler = createHousekeeping({ get, query, list, tx });
