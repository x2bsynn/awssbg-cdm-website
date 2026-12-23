import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, QueryCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { SESClient, SendEmailCommand } from "@aws-sdk/client-ses";

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});
const ses = new SESClient({ maxAttempts: 1 });
const table = () => {
  const name = process.env.MEMBERSHIP_TABLE;
  if (!name) throw new Error("Missing membership table");
  return name;
};
const key = (pk, sk) => ({ pk, sk });
const revision = old => old === undefined
  ? { ConditionExpression: "attribute_not_exists(#pk)", ExpressionAttributeNames: { "#pk": "pk" } }
  : { ConditionExpression: "#rev = :old", ExpressionAttributeNames: { "#rev": "rev" }, ExpressionAttributeValues: { ":old": old } };
export async function get(pk, sk) {
  const { Item } = await db.send(new GetCommand({ TableName: table(), Key: key(pk, sk), ConsistentRead: true }));
  return Item ?? null;
}
export async function tx(ops) {
  return db.send(new TransactWriteCommand({
    TransactItems: ops.map(({ put, del, check, old }) => {
      const condition = { TableName: table(), ...revision(old) };
      if (put) return { Put: { ...condition, Item: put } };
      if (del) return { Delete: { ...condition, Key: del } };
      if (check && old !== undefined) return { ConditionCheck: { ...condition, Key: check } };
      throw new Error("Unsupported membership write operation");
    }),
  }));
}
function decodeCursor(cursor, partitionField, partition) {
  if (cursor == null || cursor === "") return undefined;
  const error = () => Object.assign(new Error("Invalid page cursor."), { status: 400, statusCode: 400 });
  if (typeof cursor !== "string" || cursor.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw error();
  let value;
  try { value = JSON.parse(Buffer.from(cursor, "base64url").toString()); } catch { throw error(); }
  if (!value || value[partitionField] !== partition) throw error();
  const expected = partitionField === "ix" ? ["pk", "sk", "ix", "ixSort"] : ["pk", "sk"];
  if (Object.keys(value).length !== expected.length || expected.some(k => typeof value[k] !== "string" || !value[k])) throw error();
  return value;
}
function encodeCursor(value) {
  return value ? Buffer.from(JSON.stringify(value)).toString("base64url") : null;
}
async function queryItems(partition, options, indexed) {
  const { prefix, upperBound, limit = 30, cursor, desc = false } = options;
  const partitionField = indexed ? "ix" : "pk";
  const sortField = indexed ? "ixSort" : "sk";
  let condition = "#partition = :partition";
  const names = { "#partition": partitionField };
  const values = { ":partition": partition };
  if (prefix !== undefined || upperBound !== undefined) {
    if (prefix !== undefined && upperBound !== undefined) throw new Error("Choose a range or prefix");
    names["#sort"] = sortField;
    if (prefix !== undefined) {
      condition += " AND begins_with(#sort, :prefix)";
      values[":prefix"] = prefix;
    } else {
      condition += " AND #sort <= :bound";
      values[":bound"] = upperBound;
    }
  }
  const safeLimit = Number.isSafeInteger(Number(limit)) ? Math.max(1, Math.min(100, Number(limit))) : 30;
  const result = await db.send(new QueryCommand({
    TableName: table(),
    ...(indexed ? { IndexName: "Lookup" } : { ConsistentRead: true }),
    KeyConditionExpression: condition,
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
    ScanIndexForward: !desc,
    Limit: safeLimit,
    ExclusiveStartKey: decodeCursor(cursor, partitionField, partition),
  }));
  return { items: result.Items ?? [], cursor: encodeCursor(result.LastEvaluatedKey) };
}
export const query = (pk, options = {}) => queryItems(pk, options, false);
export const list = (ix, options = {}) => queryItems(ix, options, true);
export async function sendEmail({ pk, to, subject, text, html }) {
  const source = process.env.SES_SENDER;
  if (!source) throw new Error("Missing membership mail sender");
  const sender = { Source: source, Destination: { ToAddresses: [to] } };
  const Body = { Text: { Charset: "UTF-8", Data: text } };
  if (html) Body.Html = { Charset: "UTF-8", Data: html };
  if (process.env.SES_CONFIGURATION_SET) {
    sender.ConfigurationSetName = process.env.SES_CONFIGURATION_SET;
    if (typeof pk === "string" && pk.startsWith("MAIL#")) {
      const tag = Buffer.from(pk, "utf8").toString("base64url");
      if (tag.length <= 256) sender.Tags = [{ Name: "membership_job", Value: tag }];
    }
  }
  const result = await ses.send(new SendEmailCommand({
    ...sender, Message: { Subject: { Charset: "UTF-8", Data: subject }, Body },
  }), { abortSignal: AbortSignal.timeout(12000) });
  return { messageId: result.MessageId };
}
