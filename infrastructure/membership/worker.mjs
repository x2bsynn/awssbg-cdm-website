import { get, list, tx, sendEmail } from "./aws.mjs";

const BATCH = 12;
const MAX_ATTEMPTS = 6;
const LEASE_MS = 120000;
const conditional = error => error?.name === "ConditionalCheckFailedException" ||
  (error?.name === "TransactionCanceledException" && error?.CancellationReasons?.some(r => r.Code === "ConditionalCheckFailed"));
const nextKey = (job, epoch) => `${new Date(epoch).toISOString()}#${job.pk.slice(5)}`;
const codeOf = error => {
  const name = error?.name;
  return ["MessageRejected", "AccountSendingPausedException", "ConfigurationSetDoesNotExistException",
    "MailFromDomainNotVerifiedException", "ThrottlingException", "TooManyRequestsException", "TimeoutError", "AbortError"
  ].includes(name) ? name : "SendFailed";
};

export function createWorker({ get, list, tx, sendEmail, now = Date.now, logger = console }) {
  return async function worker() {
    const { items } = await list("OUTBOX", { upperBound: `${new Date(now()).toISOString()}#\uffff`, limit: BATCH });
    const results = { sent: 0, failed: 0, retried: 0, skipped: 0, errors: 0 };
    for (let offset = 0; offset < items.length; offset += 3) {
      await Promise.all(items.slice(offset, offset + 3).map(async candidate => {
        try {
          const job = await get(candidate.pk, candidate.sk);
          if (!job || job.ixSort !== candidate.ixSort || !["queued", "sending"].includes(job.status)) {
            results.skipped++; return;
          }
          if (job.attempts >= MAX_ATTEMPTS) {
            const { to, subject, text, html, ix, ixSort, ...audit } = job;
            await tx([{ put: { ...audit, status: "failed", lastError: job.lastError ?? "LeaseExpired", rev: job.rev + 1,
              finishedAt: new Date(now()).toISOString() }, old: job.rev }]);
            results.failed++; return;
          }
          const attempt = { ...job, status: "sending", attempts: job.attempts + 1, rev: job.rev + 1, ixSort: nextKey(job, now() + LEASE_MS) };
          await tx([{ put: attempt, old: job.rev }]);
          let receipt, failure;
          try { receipt = await sendEmail(attempt); } catch (error) { failure = codeOf(error); }
          const terminal = !failure || attempt.attempts >= MAX_ATTEMPTS;
          if (terminal) {
            const { to, subject, text, html, ix, ixSort, lastError, ...audit } = attempt;
            await tx([{ put: { ...audit, ...(failure ? { lastError: failure } : { messageId: receipt.messageId }),
              status: failure ? "failed" : "sent", rev: attempt.rev + 1, finishedAt: new Date(now()).toISOString() }, old: attempt.rev }]);
            results[failure ? "failed" : "sent"]++;
          } else {
            const delay = Math.min(60, 2 ** (attempt.attempts - 1)) * 60000;
            await tx([{ put: { ...attempt, status: "queued", lastError: failure,
              ixSort: nextKey(job, now() + delay), rev: attempt.rev + 1 }, old: attempt.rev }]);
            results.retried++;
          }
        } catch (error) {
          if (conditional(error)) results.skipped++;
          else results.errors++;
        }
      }));
    }
    logger.info("Membership mail worker counts", results);
    return results;
  };
}

export const handler = createWorker({ get, list, tx, sendEmail });
