function getHeader(headers, name) {
  const field = headers.find(line =>
    new RegExp(`^${name}:`, "i").test(line)
  );

  return field
    ? field.replace(/^[^:]+:\s*/, "").replace(/\r?\n[ \t]+/g, " ").trim()
    : "";
}

export function createForwarder({ getObject, sendEmail, env = process.env }) {
  return async (event) => {
    const { S3_BUCKET, S3_PREFIX, FORWARD_TO, FROM_EMAIL } = env;
    if (!S3_BUCKET || !FORWARD_TO || !FROM_EMAIL) {
      throw new Error("Missing email forwarding configuration.");
    }
    if (/[\r\n]/.test(FORWARD_TO) || /[\r\n]/.test(FROM_EMAIL)) {
      throw new Error("Invalid forwarding address configuration.");
    }

    // Get the SES event
    const record = event?.Records?.[0];
    const mail = record?.ses?.mail;

    if (!mail?.messageId) {
      throw new Error("Missing SES message ID.");
    }

    // Retrieve the original email from S3
    const prefix = S3_PREFIX
      ? S3_PREFIX.replace(/\/?$/, "/")
      : "";

    const objectKey = `${prefix}${mail.messageId}`;

    const response = await getObject({ Bucket: S3_BUCKET, Key: objectKey });

    const originalBuffer = Buffer.from(
      await response.Body.transformToByteArray()
    );

    // Keep the original MIME content and attachments intact
    const original = originalBuffer.toString("latin1");

    const separatorMatch = original.match(/\r?\n\r?\n/);

    if (!separatorMatch || separatorMatch.index === undefined) {
      throw new Error("Invalid original email: missing header separator.");
    }

    const separatorIndex = separatorMatch.index;
    const separator = separatorMatch[0];

    const headerText = original.slice(0, separatorIndex);
    const originalBody = original.slice(
      separatorIndex + separator.length
    );

    // Group folded email headers
    const lines = headerText.split(/\r?\n/);
    const headers = [];

    for (const line of lines) {
      if (/^[ \t]/.test(line) && headers.length) {
        headers[headers.length - 1] += "\r\n" + line;
      } else {
        headers.push(line);
      }
    }

    // Capture original sender and subject
    const originalFrom = getHeader(headers, "From");
    const originalSubject = getHeader(headers, "Subject") || "(No subject)";
    const originalRecipients = (mail.destination || []).map((address) => String(address).replace(/[\r\n]+/g, " "));

    if (!originalFrom) {
      throw new Error("Original sender address is missing.");
    }

    // Remove headers that must be replaced or would be invalid
    // after modifying the original message headers.
    const removeHeaders = [
      "From",
      "To",
      "Cc",
      "Bcc",
      "Subject",
      "Reply-To",
      "Return-Path",
      "Message-ID",
      "Date",
      "MIME-Version",
      "DKIM-Signature",
      "X-SES-DKIM-SIGNATURE",
      "ARC-Seal",
      "ARC-Message-Signature",
      "ARC-Authentication-Results"
    ];

    const filteredHeaders = headers.filter(line => {
      const name = line.split(":")[0].trim();

      return !removeHeaders.some(
        removed => removed.toLowerCase() === name.toLowerCase()
      );
    });

    // Build new forwarding headers
    const safeFrom = originalFrom.replace(/[\r\n]+/g, " ");
    const safeSubject = originalSubject.replace(/[\r\n]+/g, " ");

    const forwardingHeaders = [
      `From: AWSSBG-CDM <${FROM_EMAIL}>`,
      `To: ${FORWARD_TO}`,
      `Subject: Fwd: ${safeSubject}`,
      `Reply-To: ${safeFrom}`,
      `X-Original-From: ${safeFrom}`,
      `X-Original-To: ${originalRecipients.join(", ")}`,
      `X-Forwarded-By: AWSSBG-CDM Email Routing`,
      "MIME-Version: 1.0"
    ];

    const forwardedEmail = [
      ...forwardingHeaders,
      ...filteredHeaders
    ].join("\r\n") + "\r\n\r\n" + originalBody;

    // Send the original MIME message through SES
    await sendEmail({
        FromEmailAddress: FROM_EMAIL,
        Destination: {
          ToAddresses: [FORWARD_TO]
        },
        Content: {
          Raw: {
            Data: Buffer.from(forwardedEmail, "latin1")
          }
        }
      });

    return {
      statusCode: 200,
      body: "Original email forwarded successfully."
    };
  };
}
