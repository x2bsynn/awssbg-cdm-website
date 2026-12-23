# Admin media setup (staging first)

This is a separate AWS SAM stack, not a change to the live Amplify, Events, Officers, or Cognito resources. Use an authorized AWS role and review the change set and possible S3, Lambda, CloudFront and HTTP API charges before deploying. Never add AWS access keys to the repository.

## 1. Deploy the media service

1. In a staging AWS account or environment with SAM CLI and Node.js 24, use the issuer URL for the staging admin user pool, its app client ID, and the exact staging Amplify origin (including scheme, no trailing slash). The browser's app client and the stack audience must match.
2. From the repo root:

   ```sh
   sam build --template-file infrastructure/media/template.yaml
   sam deploy --guided
   ```

   Supply `CognitoIssuer`, `CognitoClientId`, and `AdminSiteOrigin`. Keep production out of the initial deploy. Deploying CloudFront can take several minutes.
3. Copy the `MediaApiUrl` stack output into `public/admin/media-config.js` for that environment. Deploy the staging frontend. The media API uses the existing Cognito **ID token**. API Gateway checks its signature, issuer, audience and expiry; Lambda requires the exact `Admins` group.
4. Treat `EventMediaBaseUrl` as a public display URL, not an upload URL. Direct S3 uploads use a short-lived policy and go to a staging prefix. Lambda reads that upload, verifies the format and dimensions, and writes the checked bytes. The object key is unguessable but not an access-control mechanism. Officer photos and unpromoted drafts are read only through short-lived administrator preview links. Officer photos are not placed on the public roster. Use only consented photos and do not reuse an admin preview link as a public URL.

## 2. Check the existing Events and Officers APIs

The imported handlers are in `infrastructure/lambda/`. Deploy their updated code to staging, not to new production tables, then check these field contracts before the frontend rollout:

- **Events:** POST and PUT must store the supplied `coverImageUrl` and return it on admin listing/detail and the published events feed. Preserve the previous value on older clients' updates that omit the field, and expose only published records on the public feed.
- **Officers:** POST and PUT must preserve and return the existing `photo` string as the private S3 object key. Do not save a signed URL or expose the key/portrait via a public roster feed.
- Public postering and event metadata are separate writes. The dashboard makes a new cover public only after the published event and its URL are confirmed by an admin readback. If the media step then fails, the event may already be published with a placeholder; reopen the event and publish again to retry the cover. Moving an already published event back to draft does not unpublish the old image URL. Use only covers approved for public posting, and handle takedowns and unused final objects through an explicit storage maintenance policy. Incoming files expire after one day; verified drafts, event covers and portraits do not auto-expire.
- If either API currently enumerates allowed fields, add the agreed field on both the write and read path. Do not store image bytes or base64 in DynamoDB.

## 3. Staging checks before production

- Sign in as an administrator from a fresh private window; create or edit a draft with a 1920×1080 pubmat (maximum 10 MB) and confirm it reopens with a cover preview. Publish it and check the same cover publicly on both Home and Events. Try an incorrect aspect ratio, a corrupted file, and a missed upload without creating an event record.
- Upload a square JPEG/PNG/WebP officer portrait (maximum 5 MB). Reopen the officer record and check the image remains visible to the admin only. Confirm a normal user cannot obtain an upload policy or a private preview. Do not use real officer data in staging.
- Confirm existing event and officer records survive edits without selecting a replacement photo. Inspect staging event/officer API results for the persisted fields.
- Run `npm --prefix infrastructure/media ci`, `npm --prefix infrastructure/media test`, `npm run build:admin`, and `npm test`. Repository tests do not provision or exercise AWS.
