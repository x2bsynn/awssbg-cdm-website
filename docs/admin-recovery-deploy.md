# Admin sign-in and password recovery

The login form handles Cognito's first-login password challenge directly. In a fresh tab, enter the administrator email and temporary password, then set a permanent password in that same tab without reloading. If the challenge session expires, return to sign-in and start again. An administrator with an expired temporary password needs a new invitation from the user-pool administrator.

Password recovery uses the existing API Gateway POST routes `/admin/recovery/request`, `/admin/recovery/verify`, and `/admin/recovery/complete`. Redeploy `infrastructure/lambda/admin-recovery/` to the existing Lambda and stage. Hosting the new frontend alone does not update the Lambda. Use the Node.js 24 package procedure in [Local Lambda workflow](local-lambda-workflow.md) and leave the existing table, secret, and user pool in place.

Before testing:
- Make sure the API Gateway preflight and integration responses honor the application's two production origins: `https://awssbg-cdm.live` and `https://www.awssbg-cdm.live`. For an actual staging hostname, set the Lambda's `ALLOWED_ORIGINS` to the full comma-separated list and mirror it in API Gateway if it owns CORS. Do not use a wildcard.
- Confirm the SES sender is verified and its account can deliver to the test recipient. If still in the SES sandbox, the recipient needs verification or the account needs production access. Check the Lambda log for delivery errors; the browser deliberately uses the same response for eligible and ineligible addresses.
- Confirm the Cognito test administrator is enabled, in the `Admins` group, and has a verified email. Recovery does not set `email_verified` and does not reset non-admin accounts. New accounts without a verified address should first use their temporary-password sign-in flow or contact the user-pool administrator.
- Do a fresh-window sign-in with a disposable administrator, then do a separate reset: request a code, try an incorrect one, verify the latest code, set a new password, and sign in again. Resending requests invalidate the previous code once a new code is issued. Check both desktop and phone layouts. Use test accounts; never collect a user's password or verification code in chat.

Local tests use fake Cognito, DynamoDB and SES calls; they don't deliver email or access production.
