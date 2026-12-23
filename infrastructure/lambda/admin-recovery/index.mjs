import crypto from "node:crypto";

import {
  CognitoIdentityProviderClient,
  AdminGetUserCommand,
  AdminListGroupsForUserCommand,
  AdminSetUserPasswordCommand,
} from "@aws-sdk/client-cognito-identity-provider";

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";

import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";

import {
  SESClient,
  SendEmailCommand,
} from "@aws-sdk/client-ses";

import {
  SecretsManagerClient,
  GetSecretValueCommand,
} from "@aws-sdk/client-secrets-manager";

// -----------------------------------------------------------------------------
// CONFIGURATION
// -----------------------------------------------------------------------------

const REGION = process.env.AWS_REGION || "us-east-1";

const TABLE_NAME = process.env.TABLE_NAME;
const USER_POOL_ID = process.env.USER_POOL_ID;
const ADMIN_GROUP = process.env.ADMIN_GROUP || "Admins";
const SES_SENDER = process.env.SES_SENDER;
const SECRET_ARN = process.env.SECRET_ARN;

const OTP_EXPIRY_SECONDS = Number(
  process.env.OTP_EXPIRY_SECONDS || 300
);

const RESET_TOKEN_EXPIRY_SECONDS = Number(
  process.env.RESET_TOKEN_EXPIRY_SECONDS || 300
);

const MAX_OTP_ATTEMPTS = Number(
  process.env.MAX_OTP_ATTEMPTS || 5
);

const RATE_WINDOW_SECONDS = 900;
const RESEND_COOLDOWN_SECONDS = 60;
const MAX_REQUESTS_PER_WINDOW = 5;


const ALLOWED_ORIGINS = new Set((process.env.ALLOWED_ORIGINS ||
  "https://awssbg-cdm.live,https://www.awssbg-cdm.live,http://localhost:3000")
  .split(",").map(origin => origin.trim()).filter(Boolean));

// -----------------------------------------------------------------------------
// AWS CLIENTS
// -----------------------------------------------------------------------------

const cognito = new CognitoIdentityProviderClient({
  region: REGION,
});

const ses = new SESClient({
  region: REGION,
});

const secretsManager = new SecretsManagerClient({
  region: REGION,
});

const dynamo = DynamoDBDocumentClient.from(
  new DynamoDBClient({
    region: REGION,
  }),
  {
    marshallOptions: {
      removeUndefinedValues: true,
    },
  }
);

let cachedSecret;

// -----------------------------------------------------------------------------
// RESPONSE HELPERS
// -----------------------------------------------------------------------------

function response(statusCode, body, event) {
  const origin = event?.headers?.origin ||
                 event?.headers?.Origin ||
                 "";


  return {
    statusCode,
    headers: {
      "Content-Type": "application/json",
      ...(ALLOWED_ORIGINS.has(origin) ? { "Access-Control-Allow-Origin": origin } : {}),
      "Cache-Control": "no-store",
      "Access-Control-Allow-Headers": "Content-Type,Authorization",
      "Access-Control-Allow-Methods": "POST,OPTIONS",
      "Vary": "Origin"
    },
    body: JSON.stringify(body)
  };
}

function getBody(event) {
  if (!event.body) {
    return {};
  }

  const raw = event.isBase64Encoded
    ? Buffer.from(event.body, "base64").toString("utf8")
    : event.body;

  const parsed = JSON.parse(raw);

  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed)
  ) {
    throw new Error("Invalid request body.");
  }

  return parsed;
}

function normalizeEmail(email) {
  return typeof email === "string"
    ? email.trim().toLowerCase()
    : "";
}

function validEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function getClientIp(event) {
  return (
    event.requestContext?.identity?.sourceIp ||
    event.requestContext?.http?.sourceIp ||
    "unknown"
  );
}

function safeEqualHex(a, b) {
  if (
    typeof a !== "string" ||
    typeof b !== "string" ||
    !/^[a-f0-9]+$/i.test(a) ||
    !/^[a-f0-9]+$/i.test(b)
  ) {
    return false;
  }

  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");

  return (
    left.length === right.length &&
    left.length > 0 &&
    crypto.timingSafeEqual(left, right)
  );
}

// -----------------------------------------------------------------------------
// SECRETS MANAGER AND CRYPTOGRAPHIC HELPERS
// -----------------------------------------------------------------------------

async function getRecoverySecret() {
  if (cachedSecret) {
    return cachedSecret;
  }

  if (!SECRET_ARN) {
    throw new Error(
      "SECRET_ARN environment variable is not configured."
    );
  }

  const result = await secretsManager.send(
    new GetSecretValueCommand({
      SecretId: SECRET_ARN,
    })
  );

  if (!result.SecretString) {
    throw new Error("Recovery secret is unavailable.");
  }

  const parsed = JSON.parse(result.SecretString);

  if (
    typeof parsed.RECOVERY_SECRET !== "string" ||
    parsed.RECOVERY_SECRET.length < 32
  ) {
    throw new Error("RECOVERY_SECRET is missing or invalid.");
  }

  cachedSecret = parsed.RECOVERY_SECRET;

  return cachedSecret;
}

async function hashValue(value, purpose) {
  const secret = await getRecoverySecret();

  return crypto
    .createHmac("sha256", secret)
    .update(`${purpose}:${value}`)
    .digest("hex");
}

function generateOtp() {
  return crypto
    .randomInt(0, 1000000)
    .toString()
    .padStart(6, "0");
}

function generateResetToken() {
  return crypto
    .randomBytes(32)
    .toString("base64url");
}

// -----------------------------------------------------------------------------
// COGNITO ADMINISTRATOR VERIFICATION
// -----------------------------------------------------------------------------

async function isAdministrator(email) {
  try {
    const user = await cognito.send(
      new AdminGetUserCommand({
        UserPoolId: USER_POOL_ID,
        Username: email,
      })
    );

    if (
      user.Enabled === false ||
      user.UserStatus === "ARCHIVED" ||
      !(user.UserAttributes || []).some(attr => attr.Name === "email_verified" && attr.Value === "true") ||
      !(user.UserAttributes || []).some(attr => attr.Name === "email" && normalizeEmail(attr.Value) === email)
    ) {
      return false;
    }

    const groups = await cognito.send(
      new AdminListGroupsForUserCommand({
        UserPoolId: USER_POOL_ID,
        Username: user.Username || email,
      })
    );

    return (groups.Groups || []).some(group => group.GroupName === ADMIN_GROUP) ? user.Username || email : null;

  } catch (error) {
    if (
      error.name === "UserNotFoundException" ||
      error.name === "ResourceNotFoundException"
    ) {
      return false;
    }

    throw error;
  }
}

// -----------------------------------------------------------------------------
// RATE LIMITING
// -----------------------------------------------------------------------------

async function checkRateLimit(key) {
  const now = Math.floor(Date.now() / 1000);
  const windowEnd = now + RATE_WINDOW_SECONDS;

  // First attempt: create a new rate-limit window or reset an expired one.
  try {
    await dynamo.send(
      new UpdateCommand({
        TableName: TABLE_NAME,

        Key: {
          challengeId: key,
        },

        UpdateExpression:
          "SET requestCount = :one, " +
          "windowEndsAt = :windowEnd, #ttl = :ttl",

        ConditionExpression:
          "attribute_not_exists(windowEndsAt) OR windowEndsAt <= :now",

        ExpressionAttributeNames: {
          "#ttl": "ttl",
        },

        ExpressionAttributeValues: {
          ":one": 1,
          ":windowEnd": windowEnd,
          ":ttl": windowEnd + 86400,
          ":now": now,
        },
      })
    );

    return true;

  } catch (error) {
    if (error.name !== "ConditionalCheckFailedException") {
      throw error;
    }
  }

  // Second attempt: increment an existing active window.
  try {
    await dynamo.send(
      new UpdateCommand({
        TableName: TABLE_NAME,

        Key: {
          challengeId: key,
        },

        UpdateExpression:
          "SET requestCount = requestCount + :one, #ttl = :ttl",

        ConditionExpression:
          "windowEndsAt > :now AND requestCount < :max",

        ExpressionAttributeNames: {
          "#ttl": "ttl",
        },

        ExpressionAttributeValues: {
          ":one": 1,
          ":ttl": windowEnd + 86400,
          ":now": now,
          ":max": MAX_REQUESTS_PER_WINDOW,
        },
      })
    );

    return true;

  } catch (error) {
    if (error.name === "ConditionalCheckFailedException") {
      return false;
    }

    throw error;
  }
}

// -----------------------------------------------------------------------------
// 1. REQUEST PASSWORD RECOVERY
// -----------------------------------------------------------------------------

async function requestRecovery(event) {
  const reply = (statusCode, body) =>
    response(statusCode, body, event);
  const body = getBody(event);
  const email = normalizeEmail(body.email);

  const genericMessage = {
    message:
      "If the account is eligible, a recovery code will be sent.",
    expiresIn: OTP_EXPIRY_SECONDS,
    resendAfter: Math.min(OTP_EXPIRY_SECONDS, RESEND_COOLDOWN_SECONDS),
  };

  // Do not reveal whether an email belongs to an administrator.
  if (!validEmail(email)) {
    return reply(200, genericMessage);
  }

  const emailHash = await hashValue(email, "email");

  const ipHash = await hashValue(
    getClientIp(event),
    "ip"
  );

  const emailAllowed = await checkRateLimit(
    `rate#email#${emailHash}`
  );

  const ipAllowed = await checkRateLimit(
    `rate#ip#${ipHash}`
  );

  if (!emailAllowed || !ipAllowed) {
    return reply(200, genericMessage);
  }

  const admin = await isAdministrator(email);

  if (!admin) {
    return reply(200, genericMessage);
  }

  const otp = generateOtp();
  const otpHash = await hashValue(otp, "otp");

  const now = Math.floor(Date.now() / 1000);

  // Create a new challenge only when no active challenge exists.
  try {
    await dynamo.send(
      new PutCommand({
        TableName: TABLE_NAME,

        Item: {
          challengeId: `otp#${emailHash}`,
          email,
          otpHash,
          status: "PENDING",
          attempts: 0,
          createdAt: now,
          expiresAt: now + OTP_EXPIRY_SECONDS,
          ttl: now + OTP_EXPIRY_SECONDS + 86400,
        },

        ConditionExpression:
          "attribute_not_exists(challengeId) " +
          "OR (#status = :pending AND (expiresAt <= :now OR createdAt <= :resendCutoff)) " +
          "OR (#status IN (:verified, :completing) AND resetExpiresAt <= :now) " +
          "OR #status IN (:completed, :expired)",

        ExpressionAttributeNames: {
          "#status": "status",
        },

        ExpressionAttributeValues: {
          ":now": now,
          ":resendCutoff": now - RESEND_COOLDOWN_SECONDS,
          ":pending": "PENDING",
          ":verified": "VERIFIED",
          ":completing": "COMPLETING",
          ":completed": "COMPLETED",
          ":expired": "EXPIRED",
        },
      })
    );

  } catch (error) {
    if (error.name === "ConditionalCheckFailedException") {
      return reply(200, genericMessage);
    }

    throw error;
  }

  // Send OTP through Amazon SES.
  try {
    await ses.send(
      new SendEmailCommand({
        Source: SES_SENDER,

        Destination: {
          ToAddresses: [email],
        },

        Message: {
          Subject: {
            Data:
              "AWSSBG-CDM Administrator Password Recovery",
            Charset: "UTF-8",
          },

          Body: {
            Text: {
              Data:
                `Your administrator password recovery code is: ${otp}\n\n` +
                "This code expires in five minutes. " +
                "If you did not request this code, " +
                "you can ignore this email.",

              Charset: "UTF-8",
            },
          },
        },
      })
    );

  } catch (error) {
    // Invalidate the challenge if SES fails to send the email.
    try {
      await dynamo.send(
        new UpdateCommand({
          TableName: TABLE_NAME,

          Key: {
            challengeId: `otp#${emailHash}`,
          },

          UpdateExpression:
            "SET #status = :expired REMOVE otpHash",

          ConditionExpression:
            "#status = :pending AND otpHash = :hash",

          ExpressionAttributeNames: {
            "#status": "status",
          },

          ExpressionAttributeValues: {
            ":expired": "EXPIRED",
            ":pending": "PENDING",
            ":hash": otpHash,
          },
        })
      );

    } catch (cleanupError) {
      console.error(
        "Failed to invalidate unsent recovery challenge:",
        cleanupError.name
      );
    }

    console.error("Recovery email delivery failed:", error.name);
  }

  return reply(200, genericMessage);
}

// -----------------------------------------------------------------------------
// 2. VERIFY OTP
// -----------------------------------------------------------------------------


async function verifyRecovery(event) {
  const reply = (statusCode, body) =>
    response(statusCode, body, event);
  const body = getBody(event);

  const email = normalizeEmail(body.email);

  const otp =
    typeof body.otp === "string"
      ? body.otp.trim()
      : "";

  if (!validEmail(email) || !/^\d{6}$/.test(otp)) {
    return reply(400, {
      code: "INVALID_CODE",
      message: "Please enter a valid six-digit recovery code."
    });
  }

  const emailHash = await hashValue(email, "email");
  const otpHash = await hashValue(otp, "otp");

  const now = Math.floor(Date.now() / 1000);
  const challengeKey = `otp#${emailHash}`;

  const result = await dynamo.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        challengeId: challengeKey
      },
      ConsistentRead: true
    })
  );

  const challenge = result.Item;

  if (!challenge) {
    return reply(400, {
      code: "INVALID_CODE",
      message: "No active recovery challenge was found. Please request a new code."
    });
  }

  if (challenge.status !== "PENDING") {
    return reply(400, {
      code: "CHALLENGE_LOCKED",
      message: "This recovery challenge is no longer active. Please request a new code."
    });
  }

  if (challenge.expiresAt <= now) {
    return reply(400, {
      code: "CODE_EXPIRED",
      message: "Your recovery code has expired. Please request a new one."
    });
  }

  const attempts = Number(challenge.attempts || 0);
  const remainingAttempts = Math.max(0, MAX_OTP_ATTEMPTS - attempts);

  if (remainingAttempts <= 0) {
    return reply(429, {
      code: "ATTEMPTS_EXHAUSTED",
      message: "Too many incorrect attempts. Please wait for the code to expire and request a new one.",
      remainingAttempts: 0
    });
  }

  // Incorrect OTP: atomically consume one attempt.
  if (!safeEqualHex(challenge.otpHash, otpHash)) {
    try {
      const updated = await dynamo.send(
        new UpdateCommand({
          TableName: TABLE_NAME,
          Key: {
            challengeId: challengeKey
          },
          UpdateExpression:
            "SET attempts = attempts + :one",
          ConditionExpression:
            "#status = :pending " +
            "AND expiresAt > :now " +
            "AND attempts < :max AND otpHash = :observedHash",
          ExpressionAttributeNames: {
            "#status": "status"
          },
          ExpressionAttributeValues: {
            ":one": 1,
            ":pending": "PENDING",
            ":now": now,
            ":observedHash": challenge.otpHash,
            ":max": MAX_OTP_ATTEMPTS
          },
          ReturnValues: "ALL_NEW"
        })
      );

      const updatedAttempts = Number(updated.Attributes?.attempts || attempts + 1);
      const remaining = Math.max(0, MAX_OTP_ATTEMPTS - updatedAttempts);

      if (remaining === 0) {
        return reply(429, {
          code: "ATTEMPTS_EXHAUSTED",
          message: "You have used all five attempts. This recovery code is now locked.",
          remainingAttempts: 0
        });
      }

      return reply(400, {
        code: "INVALID_CODE",
        message: `Incorrect recovery code. You have ${remaining} attempt${remaining === 1 ? "" : "s"} remaining.`,
        remainingAttempts: remaining
      });

    } catch (error) {
      if (error.name === "ConditionalCheckFailedException") {
        return reply(429, {
          code: "ATTEMPTS_EXHAUSTED",
          message: "This recovery challenge has expired or reached its attempt limit. Please request a new code.",
          remainingAttempts: 0
        });
      }

      throw error;
    }
  }

  // Correct OTP: issue a short-lived reset token.
  const resetToken = generateResetToken();

  const resetTokenHash = await hashValue(resetToken, "reset");

  const resetExpiresAt = now + RESET_TOKEN_EXPIRY_SECONDS;

  try {
    await dynamo.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: {
          challengeId: challengeKey
        },
        UpdateExpression:
          "SET #status = :verified, " +
          "resetTokenHash = :tokenHash, " +
          "resetExpiresAt = :resetExpiry, " +
          "#ttl = :ttl",
        ConditionExpression:
          "#status = :pending " +
          "AND expiresAt > :now " +
          "AND attempts < :max " +
          "AND otpHash = :otpHash",
        ExpressionAttributeNames: {
          "#status": "status",
          "#ttl": "ttl"
        },
        ExpressionAttributeValues: {
          ":verified": "VERIFIED",
          ":pending": "PENDING",
          ":tokenHash": resetTokenHash,
          ":resetExpiry": resetExpiresAt,
          ":ttl": resetExpiresAt + 86400,
          ":now": now,
          ":max": MAX_OTP_ATTEMPTS,
          ":otpHash": otpHash
        }
      })
    );

  } catch (error) {
    if (error.name === "ConditionalCheckFailedException") {
      return reply(400, {
        code: "INVALID_CODE",
        message: "The recovery code could not be verified. Please try again or request a new code."
      });
    }

    throw error;
  }

  return reply(200, {
    code: "VERIFIED",
    message: "Recovery code verified successfully.",
    resetToken,
    expiresIn: RESET_TOKEN_EXPIRY_SECONDS,
    remainingAttempts: MAX_OTP_ATTEMPTS
  });
}


// -----------------------------------------------------------------------------
// 3. COMPLETE PASSWORD RECOVERY
// -----------------------------------------------------------------------------

async function completeRecovery(event) {
  const reply = (statusCode, body) =>
    response(statusCode, body, event);
  const body = getBody(event);

  const email = normalizeEmail(body.email);

  const resetToken =
    typeof body.resetToken === "string"
      ? body.resetToken
      : "";

  const newPassword =
    typeof body.newPassword === "string"
      ? body.newPassword
      : "";

  if (
    !validEmail(email) ||
    resetToken.length < 32
  ) {
    return reply(400, {
      code: "RESET_EXPIRED",
      message: "Invalid or expired recovery session.",
    });
  }

  // Validate the configured Cognito password requirements.
  if (
    newPassword.length < 8 ||
    !/[a-z]/.test(newPassword) ||
    !/[A-Z]/.test(newPassword) ||
    !/[0-9]/.test(newPassword) ||
    !/[^A-Za-z0-9\s]/.test(newPassword)
  ) {
    return reply(400, {
      message:
        "Password must be at least 8 characters and include uppercase, lowercase, a number, and a symbol.",
    });
  }

  const emailHash = await hashValue(email, "email");

  const resetTokenHash = await hashValue(
    resetToken,
    "reset"
  );

  const now = Math.floor(Date.now() / 1000);

  const challengeKey = `otp#${emailHash}`;

  // Atomically claim the verified reset session.
  // This prevents the same reset token from being reused.
  try {
    await dynamo.send(
      new UpdateCommand({
        TableName: TABLE_NAME,

        Key: {
          challengeId: challengeKey,
        },

        UpdateExpression:
          "SET #status = :completing",

        ConditionExpression:
          "#status = :verified " +
          "AND resetExpiresAt > :now " +
          "AND resetTokenHash = :tokenHash",

        ExpressionAttributeNames: {
          "#status": "status",
        },

        ExpressionAttributeValues: {
          ":completing": "COMPLETING",
          ":verified": "VERIFIED",
          ":now": now,
          ":tokenHash": resetTokenHash,
        },
      })
    );

  } catch (error) {
    if (error.name === "ConditionalCheckFailedException") {
      return reply(400, {
        code: "RESET_EXPIRED",
        message: "Invalid or expired recovery session.",
      });
    }

    throw error;
  }

  // Recheck administrator membership before changing the password.
  let admin;

  try {
    admin = await isAdministrator(email);

  } catch (error) {
    console.error(
      "Administrator verification failed during completion:",
      error.name
    );

    // The session remains locked. Do not automatically restore a token
    // when the result of a security check is uncertain.
    return reply(500, {
      message:
        "We could not verify the administrator account. Please contact support.",
    });
  }

  if (!admin) {
    try {
      await dynamo.send(
        new UpdateCommand({
          TableName: TABLE_NAME,

          Key: {
            challengeId: challengeKey,
          },

          UpdateExpression:
            "SET #status = :expired REMOVE otpHash, resetTokenHash",

          ConditionExpression:
            "#status = :completing",

          ExpressionAttributeNames: {
            "#status": "status",
          },

          ExpressionAttributeValues: {
            ":expired": "EXPIRED",
            ":completing": "COMPLETING",
          },
        })
      );

    } catch (error) {
      console.error(
        "Failed to expire unauthorized recovery session:",
        error.name
      );
    }

    return reply(400, {
      code: "RESET_EXPIRED",
      message: "Invalid or expired recovery session.",
    });
  }

  // Set the new permanent Cognito password.
  try {
    await cognito.send(
      new AdminSetUserPasswordCommand({
        UserPoolId: USER_POOL_ID,
        Username: admin,
        Password: newPassword,
        Permanent: true,
      })
    );

  } catch (error) {
    // Do not log the password, reset token, or request body.
    console.error(
      "Cognito password update failed:",
      error.name
    );

    // Keep the challenge in COMPLETING. A network timeout can make it
    // impossible to know whether Cognito accepted the password change.
    // Automatically restoring the token could permit replay.
    return reply(500, {
      message:
        "We could not confirm the password update. Please contact support before retrying.",
    });
  }

  // Cognito confirmed the password update. Mark the recovery as complete.
  try {
    await dynamo.send(
      new UpdateCommand({
        TableName: TABLE_NAME,

        Key: {
          challengeId: challengeKey,
        },

        UpdateExpression:
          "SET #status = :completed " +
          "REMOVE otpHash, resetTokenHash",

        ConditionExpression:
          "#status = :completing AND resetTokenHash = :tokenHash",

        ExpressionAttributeNames: {
          "#status": "status",
        },

        ExpressionAttributeValues: {
          ":completed": "COMPLETED",
          ":completing": "COMPLETING",
          ":tokenHash": resetTokenHash,
        },
      })
    );

  } catch (error) {
    // Cognito already confirmed the password change.
    // Never restore the reset token at this point.
    console.error(
      "Password updated but challenge finalization failed:",
      error.name
    );
  }

  return reply(200, {
    message: "Your administrator password has been updated.",
  });
}

// -----------------------------------------------------------------------------
// LAMBDA HANDLER
// -----------------------------------------------------------------------------

export const handler = async (event) => {
  const reply = (statusCode, body) => response(statusCode, body, event);
  try {
    const method =
      event.httpMethod ||
      event.requestContext?.http?.method ||
      "";

    const path =
      event.resource ||
      event.path ||
      event.rawPath ||
      "";

    if (method === "OPTIONS") {
      return response(200, {}, event);
    }

    if (method !== "POST") {
      return response(405, {
        message: "Method not allowed.",
      }, event);
    }

    if (path.endsWith("/admin/recovery/request")) {
      return await requestRecovery(event);
    }

    if (path.endsWith("/admin/recovery/verify")) {
      return await verifyRecovery(event);
    }

    if (path.endsWith("/admin/recovery/complete")) {
      return await completeRecovery(event);
    }

    return reply(404, {
      message: "Route not found.",
    });

  } catch (error) {
    console.error("Admin recovery request failed:", {
      name: error.name,
      code: error.Code || error.code,
      statusCode: error.$metadata?.httpStatusCode,
      requestId: error.$metadata?.requestId
    });

    return reply(500, {
      message: "An unexpected error occurred."
    });
  }
};
