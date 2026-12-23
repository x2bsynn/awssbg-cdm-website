import { env } from "node:process";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  ScanCommand,
} from "@aws-sdk/lib-dynamodb";

const client = new DynamoDBClient({});
const dynamodb = DynamoDBDocumentClient.from(client);

const TABLE_NAME = env.TABLE_NAME || "AWSSBGEvents";

const allowedOrigins = new Set([
  "http://localhost:3000",
  "http://127.0.0.1:5500",
  "https://awssbg-cdm.live",
  "https://www.awssbg-cdm.live",
  ...(process.env.ALLOWED_ORIGINS || "").split(",").map(origin => origin.trim()).filter(Boolean),
]);

function getCorsHeaders(origin) {
  const headers = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Methods": "GET,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,Authorization",
    "Vary": "Origin",
  };

  if (allowedOrigins.has(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }

  return headers;
}

export const handler = async (event) => {
  const origin =
    event.headers?.origin ??
    event.headers?.Origin ??
    "";

  const headers = getCorsHeaders(origin);

  try {
    const method = event.httpMethod ?? event.requestContext?.http?.method ?? "GET";
    if (method === "OPTIONS") {
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ message: "OK" }),
      };
    }

    if (method !== "GET") {
      return { statusCode: 405, headers, body: JSON.stringify({ message: "Only GET is supported" }) };
    }

    const events = [];
    let cursor;
    do {
      const result = await dynamodb.send(new ScanCommand({
        TableName: TABLE_NAME,
        FilterExpression: "#status = :published",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: { ":published": "published" },
        ...(cursor ? { ExclusiveStartKey: cursor } : {})
      }));
      events.push(...(result.Items ?? []).filter(item => item.status === "published"));
      cursor = result.LastEvaluatedKey;
    } while (cursor);

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        message: "Events retrieved successfully",
        events,
      }),
    };
  } catch (error) {
    console.error("Failed to retrieve events:", error);

    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({
        message: "Unable to retrieve events",
      }),
    };
  }
};
