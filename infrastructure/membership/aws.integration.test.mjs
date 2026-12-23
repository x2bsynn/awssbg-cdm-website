import { test } from "node:test";
import { deepEqual, equal, rejects } from "node:assert/strict";
import { randomUUID } from "node:crypto";

const url = process.env.MEMBERSHIP_DDB_TEST_ENDPOINT;
test("DynamoDB transaction, revision, conditions and indexed due queue (DynamoDB Local)", { skip: !url }, async () => {
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname) || !parsed.port) {
    throw new Error("This test only runs against local DynamoDB emulators.");
  }
  process.env.AWS_REGION = "us-east-1";
  process.env.AWS_ACCESS_KEY_ID = "local";
  process.env.AWS_SECRET_ACCESS_KEY = "local";
  delete process.env.AWS_SESSION_TOKEN;
  process.env.AWS_ENDPOINT_URL_DYNAMODB = parsed.origin;
  process.env.MEMBERSHIP_TABLE = "MembershipLocal-" + randomUUID();
  const { DynamoDBClient, CreateTableCommand, DeleteTableCommand, waitUntilTableExists } = await import("@aws-sdk/client-dynamodb");
  const client = new DynamoDBClient({ endpoint: parsed.origin, credentials: { accessKeyId: "local", secretAccessKey: "local" } });
  const { get, tx, list, query } = await import("./aws.mjs");
  const TableName = process.env.MEMBERSHIP_TABLE;
  const KeySchema = (pk, sk) => [{ AttributeName: pk, KeyType: "HASH" }, { AttributeName: sk, KeyType: "RANGE" }];
  await client.send(new CreateTableCommand({ TableName, BillingMode: "PAY_PER_REQUEST",
    KeySchema: KeySchema("pk", "sk"),
    AttributeDefinitions: ["pk", "sk", "ix", "ixSort"].map(AttributeName => ({ AttributeName, AttributeType: "S" })),
    GlobalSecondaryIndexes: [{ IndexName: "Lookup", KeySchema: KeySchema("ix", "ixSort"), Projection: { ProjectionType: "ALL" } }],
  }));
  try {
    await waitUntilTableExists({ client, maxWaitTime: 20, minDelay: 1, maxDelay: 2 }, { TableName });
    const reservation = { pk: "MEM#x", sk: "TERM#2026-2027", rev: 0 };
    const receipt = id => ({ pk: "MAIL#" + id, sk: "JOB", rev: 0, ix: "OUTBOX", ixSort: "2026-12-15T00:00:00.000Z#" + id });
    const outcomes = await Promise.allSettled(["a", "b"].map(id => tx([{ put: reservation }, { put: receipt(id) }])));
    equal(outcomes.filter(x => x.status === "fulfilled").length, 1);
    deepEqual(await get(reservation.pk, reservation.sk), reservation);
    await rejects(tx([{ put: { ...reservation, rev: 1 }, old: 9 }, { put: receipt("not-written") }]), { name: "TransactionCanceledException" });
    equal(await get("MAIL#not-written", "JOB"), null);
    await tx([{ put: { ...reservation, rev: 1 }, old: 0 }, { put: { ...reservation, sk: "TERM#2027-2028" } }]);
    const first = await query(reservation.pk, { prefix: "TERM#", limit: 1 });
    equal(first.items[0].rev, 1);
    equal(typeof first.cursor, "string");
    const second = await query(reservation.pk, { prefix: "TERM#", limit: 3, cursor: first.cursor });
    equal(second.items[0].sk, "TERM#2027-2028");
    await rejects(query("MEM#another", { cursor: first.cursor }), { status: 400 });
    const items = (await list("OUTBOX", { upperBound: "2026-12-15T00:00:00.900Z" })).items;
    equal(items.length, 1);
    await tx([{ check: { pk: reservation.pk, sk: reservation.sk }, old: 1 }, { del: { pk: items[0].pk, sk: items[0].sk }, old: 0 }]);
    equal(await get(items[0].pk, items[0].sk), null);

    // Exercise business logic through the same request entry used by Lambda,
    // with persistent local data and an explicitly fake SES sender.
    const { createMembership } = await import("./core.mjs");
    const email = [];
    const handle = createMembership({ db: { get, tx, list, query },
      sendEmail: async msg => email.push(msg), otpSecret: "o".repeat(64), indexSecret: "i".repeat(64),
      clock: () => Date.parse("2026-12-15T00:00:00Z"), otpCode: () => "000147" });
    const request = (rawPath, method, body, { admin = false, token } = {}) => handle({
      rawPath, requestContext: { http: { method, sourceIp: "127.0.0.1" },
        ...(admin ? { authorizer: { jwt: { claims: { sub: "test-admin", token_use: "id", "cognito:groups": ["Admins"] } } } } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}), ...(token ? { headers: { authorization: "Bearer " + token } } : {}),
    });
    const admin = { admin: true }, schoolEmail = "synthetic@school.example";
    const settings = { open: true, academicYear: "2026-2027", validFrom: "2026-12-01", validTo: "2027-06-30",
      studentEmailDomain: "school.example", contactEmail: "org@example.test", eligiblePrograms: ["BSCpE"], yearLevels: ["1"],
      privacyNotice: "Synthetic application data for an isolated local test.",
      payment: { newFee: 50, renewalFee: 50, reactivationFee: 50, accountName: "Synthetic payment recipient",
        mobileNumber: "09999999999", formUrl: "https://forms.gle/synthetic", qrUrl: "https://example.test/qr.png" },
    };
    await request("/admin/membership/settings", "PUT", settings, admin);
    const verify = async purpose => {
      const output = await request("/membership/verification/start", "POST", { email: schoolEmail, purpose });
      return (await request("/membership/verification/confirm", "POST", { challengeId: output.challengeId, code: "000147" })).sessionToken;
    };
    const token = await verify("apply");
    const input = { type: "new", firstName: "Synthetic", lastName: "Person", birthdate: "2004-01-01",
      studentNumber: "LOCAL123", program: "BSCpE", yearLevel: "1", institutionalEmail: schoolEmail,
      personalEmail: "synthetic@example.test", privacyAccepted: true };
    const { application, payment } = await request("/membership/applications", "POST", input, { token });
    equal(payment.fee, 50);
    equal(application.status, "awaiting_payment");
    const action = "/admin/membership/applications/" + application.reference + "/action";
    await rejects(request(action, "POST", { action: "approve" }, admin), { status: 409 });
    await request(action, "POST", { action: "verify", transactionRef: "LOCAL12345", remarks: "Test-only comparison" }, admin);
    const [approved, secondApproval] = await Promise.all([
      request(action, "POST", { action: "approve" }, admin), request(action, "POST", { action: "approve" }, admin),
    ]);
    equal(approved.application.membershipId, secondApproval.application.membershipId);
    const owner = await request("/membership/my-membership", "GET", undefined, { token: await verify("member") });
    equal(owner.member.membershipId, approved.application.membershipId);
    equal(owner.member.status, "active");
    equal(email.length, 2);
    equal((await list("OUTBOX")).items.length, 2);
  } finally {
    await client.send(new DeleteTableCommand({ TableName }));
  }
});
