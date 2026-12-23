"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");

function setup({ deliveryFails = false, emailVerified = true } = {}) {
  const names = [
    "AdminGetUserCommand", "AdminListGroupsForUserCommand", "AdminSetUserPasswordCommand",
    "GetCommand", "PutCommand", "UpdateCommand", "SendEmailCommand", "GetSecretValueCommand",
  ];
  const commands = Object.fromEntries(names.map(name => [name, class { constructor(input) { this.name = name; this.input = input; } }]));
  const defaults = { TABLE_NAME: "test", USER_POOL_ID: "test", SECRET_ARN: "test", SES_SENDER: "test@example.org" };
  const data = new Map();
  const sent = [];
  const changed = [];
  const mismatch = () => { throw Object.assign(new Error("Condition rejected"), { name: "ConditionalCheckFailedException" }); };
  const send = async ({ name, input }) => {
    switch (name) {
      case "GetSecretValueCommand": return { SecretString: '{"RECOVERY_SECRET":"mock-only-test-secret-long-enough-for-validation"}' };
      case "AdminGetUserCommand": return {
        Username: "canonical-admin-id", Enabled: true,
        UserAttributes: [{ Name: "email", Value: "admin@example.org" }, { Name: "email_verified", Value: String(emailVerified) }],
      };
      case "AdminListGroupsForUserCommand":
        assert.equal(input.Username, "canonical-admin-id");
        return { Groups: [{ GroupName: "Admins" }] };
      case "AdminSetUserPasswordCommand":
        assert.equal(input.Username, "canonical-admin-id");
        changed.push(input.Password);
        return {};
      case "SendEmailCommand":
        if (deliveryFails) throw Object.assign(new Error("Mock delivery failure"), { name: "MessageRejected" });
        sent.push(input);
        return {};
      case "PutCommand": {
        const key = input.Item.challengeId;
        if (data.has(key) && data.get(key).status !== "EXPIRED") return mismatch();
        data.set(key, { ...input.Item });
        return {};
      }
      case "GetCommand": return { Item: data.get(input.Key.challengeId) };
      case "UpdateCommand": {
        const key = input.Key.challengeId;
        const values = input.ExpressionAttributeValues;
        if (key.startsWith("rate#")) return { Attributes: { requestCount: 1 } };
        const record = data.get(key);
        const expression = input.UpdateExpression;
        if (expression.startsWith("SET attempts")) {
          assert.equal(record.otpHash, values[":observedHash"]);
          record.attempts++;
        } else if (expression.startsWith("SET #status = :verified, resetTokenHash")) {
          if (record.status !== "PENDING" || record.otpHash !== values[":otpHash"]) return mismatch();
          Object.assign(record, { status: "VERIFIED", resetTokenHash: values[":tokenHash"], resetExpiresAt: values[":resetExpiry"] });
        } else if (expression === "SET #status = :completing") {
          assert.match(input.ConditionExpression, /resetExpiresAt > :now AND resetTokenHash = :tokenHash/);
          if (record?.status !== "VERIFIED" || record.resetTokenHash !== values[":tokenHash"] || record.resetExpiresAt <= values[":now"]) return mismatch();
          record.status = "COMPLETING";
        } else if (expression.startsWith("SET #status = :completed")) {
          if (record.status !== "COMPLETING" || record.resetTokenHash !== values[":tokenHash"]) return mismatch();
          record.status = "COMPLETED";
          delete record.otpHash;
          delete record.resetTokenHash;
        } else if (expression.startsWith("SET #status = :expired")) {
          if (record.status !== "PENDING" || record.otpHash !== values[":hash"]) return mismatch();
          record.status = "EXPIRED";
          delete record.otpHash;
        } else {
          throw new Error("Unexpected DynamoDB update");
        }
        return {};
      }
      default: throw new Error(`Unexpected command: ${name}`);
    }
  };
  const client = class { send(command) { return send(command); } };
  const source = fs.readFileSync(path.join(__dirname, "../infrastructure/lambda/admin-recovery/index.mjs"), "utf8")
    .replace(/^import [\s\S]*?;\n/gm, "")
    .replace("export const handler", "const handler");
  const handler = vm.runInNewContext(`${source}\nhandler`, {
    ...commands, crypto, Buffer, process: { env: defaults },
    CognitoIdentityProviderClient: client, SESClient: client, SecretsManagerClient: client, DynamoDBClient: client,
    DynamoDBDocumentClient: { from: () => new client() },
    console: { error() {} },
  });
  async function call(route, payload, origin = "https://www.awssbg-cdm.live", method = "POST") {
    const response = await handler({ httpMethod: method, path: `/admin/recovery/${route}`, headers: { Origin: origin },
      body: JSON.stringify({ email: "admin@example.org", ...payload }), requestContext: { identity: { sourceIp: "192.0.2.1" } } });
    return { ...response, body: JSON.parse(response.body) };
  }
  return { call, data, sent, changed };
}

test("recovery keeps the verified OTP flow and accepts a reset token only once", async () => {
  const { call, sent, changed } = setup();
  assert.equal((await call("request", {})).statusCode, 200);
  assert.equal(sent.length, 1);
  const otp = sent[0].Message.Body.Text.Data.match(/code is: (\d{6})/)[1];
  const invalidOtp = otp === "000000" ? "111111" : "000000";
  assert.equal((await call("verify", { otp: invalidOtp })).statusCode, 400);
  const { body: { resetToken } } = await call("verify", { otp });
  assert.ok(resetToken);
  assert.equal((await call("complete", { resetToken: "wrong-token-that-is-long-enough-to-parse", newPassword: "NewOne1!" })).statusCode, 400);
  assert.deepEqual(changed, []);
  const submissions = await Promise.all([
    call("complete", { resetToken, newPassword: "NewOne1!" }),
    call("complete", { resetToken, newPassword: "NewTwo1!" }),
  ]);
  assert.deepEqual(submissions.map(x => x.statusCode).sort(), [200, 400]);
  assert.equal(changed.length, 1);
});

test("recovery rolls back undeliverable codes without exposing account status", async () => {
  const failed = setup({ deliveryFails: true });
  const unverified = setup({ emailVerified: false });
  const deliveredResponse = await failed.call("request", {});
  const deniedResponse = await unverified.call("request", {});
  assert.deepEqual(deliveredResponse.body, deniedResponse.body);
  assert.equal(deliveredResponse.statusCode, deniedResponse.statusCode);
  assert.equal([...failed.data.values()][0].status, "EXPIRED");
  assert.equal(unverified.data.size, 0);
  assert.equal(unverified.sent.length, 0);
});

test("recovery preflight supports both production hostnames without wildcard CORS", async () => {
  const { call } = setup();
  for (const origin of ["https://awssbg-cdm.live", "https://www.awssbg-cdm.live"]) {
    const result = await call("request", {}, origin, "OPTIONS");
    assert.equal(result.headers["Access-Control-Allow-Origin"], origin);
    assert.equal(result.headers["Cache-Control"], "no-store");
  }
  const rejected = await call("request", {}, "https://example.org", "OPTIONS");
  assert.equal(rejected.headers["Access-Control-Allow-Origin"], undefined);
});
