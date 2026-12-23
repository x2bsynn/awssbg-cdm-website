import {
  DynamoDBDocumentClient,
  ScanCommand,
  GetCommand,
  PutCommand,
  UpdateCommand,
  DeleteCommand
} from "@aws-sdk/lib-dynamodb";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { randomUUID } from "node:crypto";

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const TABLE = process.env.TABLE_NAME || "AWSSBGEvents";

const allowedOrigins = new Set([
  "http://localhost:3000",
  "https://awssbg-cdm.live",
  "https://www.awssbg-cdm.live",
  ...(process.env.ALLOWED_ORIGINS || "").split(",").map(origin => origin.trim()).filter(Boolean),
]);

function getCorsHeaders(origin) {
  const headers = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Headers":
      "Content-Type,Authorization,X-Amz-Date,X-Api-Key,X-Amz-Security-Token",
    "Access-Control-Allow-Methods":
      "GET,POST,PUT,DELETE,OPTIONS",
    "Vary": "Origin"
  };

  if (allowedOrigins.has(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }

  return headers;
}

const response = (statusCode, body, origin) => ({
  statusCode,
  headers: getCorsHeaders(origin),
  body: JSON.stringify(body)
});

function isAdmin(event) {
  const authorizer = event.requestContext?.authorizer;
  const claims = authorizer?.claims ?? authorizer?.jwt?.claims;

  if (!claims || !claims.sub) return false;

  const groups = claims["cognito:groups"];

  if (Array.isArray(groups)) {
    return groups.includes("Admins");
  }

  if (typeof groups === "string") {
    return groups
      .replace(/[\[\]"']/g, "")
      .split(",")
      .map(group => group.trim())
      .includes("Admins");
  }

  return false;
}

function validCover(value) {
  if (typeof value !== "string" || value.length > 2048) return false;
  if (!value || /^\/(?![\/\\])[^\\\r\n]*$/.test(value)) return true;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password &&
      ![...url.searchParams.keys()].some(key => /^x-amz-|^signature$/i.test(key));
  } catch {
    return false;
  }
}

export const handler = async (event) => {
  const origin =
    event.headers?.origin ??
    event.headers?.Origin ??
    "";

  try {
    const method = event.httpMethod ?? event.requestContext?.http?.method;

    // Handle browser CORS preflight requests.
    // API Gateway must also be configured to route OPTIONS requests here.
    if (method === "OPTIONS") {
      return response(200, { message: "OK" }, origin);
    }

    // Require administrator authorization for CRUD operations.
    if (!isAdmin(event)) {
      return response(
        403,
        { message: "Administrator access required" },
        origin
      );
    }

    const eventId = event.pathParameters?.eventId ?? event.pathParameters?.id;

    if (method === "GET") {
      if (eventId) {
        const { Item } = await db.send(new GetCommand({
          TableName: TABLE, Key: { eventId }, ConsistentRead: true
        }));
        return Item ? response(200, Item, origin) : response(404, { message: "Event not found" }, origin);
      }
      const items = [];
      let cursor;
      do {
        const page = await db.send(new ScanCommand({
          TableName: TABLE, ConsistentRead: true,
          ...(cursor ? { ExclusiveStartKey: cursor } : {})
        }));
        items.push(...(page.Items ?? []));
        cursor = page.LastEvaluatedKey;
      } while (cursor);
      return response(200, items, origin);
    }

    if (method === "POST") {
      const data = JSON.parse(event.isBase64Encoded
        ? Buffer.from(event.body || "", "base64").toString("utf8")
        : event.body || "{}");
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        return response(400, { message: "Expected a JSON object" }, origin);
      }
      if (Object.hasOwn(data, "coverImageUrl") && !validCover(data.coverImageUrl)) {
        return response(400, { message: "Invalid event cover URL" }, origin);
      }
      if (Object.hasOwn(data, "status") && !["draft", "published"].includes(data.status)) {
        return response(400, { message: "Invalid event status" }, origin);
      }

      if (!data.title || !data.date || !data.location) {
        return response(
          400,
          { message: "title, date, and location are required" },
          origin
        );
      }

      const item = {
        eventId: randomUUID(),
        title: data.title,
        date: data.date,
        location: data.location,
        status: data.status === "draft" ? "draft" : "published",
        ...(Object.hasOwn(data, "coverImageUrl") ? { coverImageUrl: data.coverImageUrl } : {})
      };

      await db.send(
        new PutCommand({
          TableName: TABLE,
          Item: item,
          ConditionExpression: "attribute_not_exists(eventId)"
        })
      );

      return response(201, item, origin);
    }

    if (method === "PUT") {
      if (!eventId) {
        return response(400, { message: "eventId is required" }, origin);
      }

      const data = JSON.parse(event.isBase64Encoded
        ? Buffer.from(event.body || "", "base64").toString("utf8")
        : event.body || "{}");
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        return response(400, { message: "Expected a JSON object" }, origin);
      }
      if (Object.hasOwn(data, "coverImageUrl") && !validCover(data.coverImageUrl)) {
        return response(400, { message: "Invalid event cover URL" }, origin);
      }
      if (Object.hasOwn(data, "status") && !["draft", "published"].includes(data.status)) {
        return response(400, { message: "Invalid event status" }, origin);
      }
      const fields = ["title", "date", "location", "status", "coverImageUrl"];
      const updates = fields.filter(key => data[key] !== undefined);

      if (!updates.length) {
        return response(400, { message: "No fields to update" }, origin);
      }

      const names = {};
      const values = {};

      const expressions = updates.map((key, i) => {
        names[`#f${i}`] = key;
        values[`:v${i}`] = data[key];
        return `#f${i} = :v${i}`;
      });

      const result = await db.send(
        new UpdateCommand({
          TableName: TABLE,
          Key: { eventId },
          UpdateExpression: `SET ${expressions.join(", ")}`,
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
          ReturnValues: "ALL_NEW",
          ConditionExpression: "attribute_exists(eventId)"
        })
      );

      return response(
        200,
        { message: "Event updated", eventId, item: result.Attributes },
        origin
      );
    }

    if (method === "DELETE") {
      if (!eventId) {
        return response(400, { message: "eventId is required" }, origin);
      }

      await db.send(
        new DeleteCommand({
          TableName: TABLE,
          Key: { eventId },
          ConditionExpression: "attribute_exists(eventId)"
        })
      );

      return response(
        200,
        { message: "Event deleted", eventId },
        origin
      );
    }

    return response(405, { message: "Method not allowed" }, origin);
  } catch (error) {
    console.error(error);

    if (error.name === "ConditionalCheckFailedException") {
      return response(404, { message: "Event not found" }, origin);
    }

    if (error instanceof SyntaxError) {
      return response(400, { message: "Invalid JSON body" }, origin);
    }

    return response(500, { message: "Internal server error" }, origin);
  }
};
