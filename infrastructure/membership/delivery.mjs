import { get, tx } from "./aws.mjs";

const statusFor = new Map([
  ["Email Delivered", "delivered"],
  ["Email Bounced", "bounced"],
  ["Email Complaint Received", "complaint"],
  ["Email Rejected", "rejected"],
  ["Email Delivery Delayed", "delay"],
]);
const sensitivityRank = { complaint: 4, bounced: 3, rejected: 3, delivered: 2, delay: 1 };

export function createDeliveryHandler({ get, tx, config = () => process.env.SES_CONFIGURATION_SET }) {
  return async event => {
    const status = statusFor.get(event?.["detail-type"]);
    const mail = event?.detail?.mail;
    const tag = mail?.tags?.membership_job?.[0];
    const at = event?.time;
    if (event?.source !== "aws.ses" || !status || !config() || mail?.tags?.["ses:configuration-set"]?.[0] !== config() ||
      typeof tag !== "string" || !/^[A-Za-z0-9_-]{1,256}$/.test(tag) || !Number.isFinite(Date.parse(at))) return;
    const pk = Buffer.from(tag, "base64url").toString();
    if (!pk.startsWith("MAIL#")) return;
    for (let retry = 0; retry < 4; retry++) {
      const job = await get(pk, "JOB");
      if (!job || job.status === "failed") return;
      // Throw a stable, non-sensitive error so Lambda asynchronously retries if SES
      // reports before the worker durably records SES's message ID.
      if (job.status !== "sent") throw new Error("Email result is still being recorded");
      if (job.messageId !== mail.messageId) return;
      const rank = sensitivityRank[status];
      const currentRank = sensitivityRank[job.deliveryStatus] ?? 0;
      if (rank < currentRank || (rank === currentRank && job.deliveryAt >= at)) return;
      try {
        await tx([{ put: { ...job, deliveryStatus: status, deliveryAt: at, rev: job.rev + 1 }, old: job.rev }]);
        return;
      } catch (error) {
        const conflict = error?.name === "ConditionalCheckFailedException" ||
          (error?.name === "TransactionCanceledException" && error?.CancellationReasons?.some(x => x.Code === "ConditionalCheckFailed"));
        if (!conflict) throw new Error("Could not record email delivery result");
      }
    }
    throw new Error("Could not record email delivery result");
  };
}

export const handler = createDeliveryHandler({ get, tx });
