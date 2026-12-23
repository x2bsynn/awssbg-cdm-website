import {
  S3Client,
  GetObjectCommand
} from "@aws-sdk/client-s3";

import {
  SESv2Client,
  SendEmailCommand
} from "@aws-sdk/client-sesv2";

const s3 = new S3Client({});
const ses = new SESv2Client({});

import { createForwarder } from "./forwarder.mjs";

export const handler = createForwarder({
  getObject: (input) => s3.send(new GetObjectCommand(input)),
  sendEmail: (input) => ses.send(new SendEmailCommand(input)),
});
