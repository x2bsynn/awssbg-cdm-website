# AWSSBG-EmailForwarder

AWS Lambda configuration: runtime `nodejs24.x`, handler `index.handler`. Package both `index.mjs` and `forwarder.mjs` at the deployment ZIP root. The entry point uses the AWS SDK for JavaScript v3 supplied by the AWS managed Node runtime (S3 and SESv2 clients). It forwards SES receipt events after the SES receipt rule has stored their original MIME messages in S3.

Retain the existing deployed function environment values: `S3_BUCKET`, optional `S3_PREFIX`, `FROM_EMAIL`, and `FORWARD_TO`. Keep the existing SES receipt-rule order, its Lambda invoke permission, and the function role's scoped `s3:GetObject` and `ses:SendEmail` permissions, plus KMS permissions if the bucket uses an applicable customer-managed key. Do not put real addresses, bucket names, messages, or credentials in this repo. The function no longer logs received event contents or routing headers.

Local verification on Node 24: `node --test forwarder.test.mjs`. The tests mock AWS; they do not send mail. Verify first with an approved test message and a safe destination in staging following the authorized deployment.
