# Package and deploy the six Lambda functions

The source folders below were imported from the six uploaded handler files.
Editing them locally or pushing to GitHub does not update AWS. Keep the existing
AWS functions, triggers and configuration; deploy each changed source package
to its matching function. Do not add live environment values or access keys to Git.

| Existing AWS name | Source folder under `infrastructure/lambda/` | Target runtime | ZIP handler |
| --- | --- | --- | --- |
| AWSSBGAdminEvents | `events/admin/` | Node.js 24.x (unchanged) | `index.handler` |
| AWSSBGListEvents | `events/public/` | Node.js 24.x (unchanged) | `index.handler` |
| AWSSBGAdminOfficers | `officers/admin/` | Python 3.12 (unchanged) | `lambda_function.handler` |
| AWSSBGListOfficers | `officers/public/` | Python 3.12 (unchanged) | `lambda_function.handler` |
| AWSSBGAdminRecovery | `admin-recovery/` | Node.js 24.x (was 22.x) | `index.handler` |
| AWSSBG-EmailForwarder | `email-forwarder/` | Node.js 24.x (was 22.x) | `index.handler` |

## Build

Run `python scripts/package-lambdas.py` from the repo on Windows (or
`python3 scripts/package-lambdas.py` on Linux/macOS). It writes six named ZIPs
under `dist/lambdas/`, with the handler files at each ZIP root. The code-only ZIPs
use the AWS SDK v3 and boto3 provided by the respective managed runtimes, as the
uploaded handlers do. To bundle the pinned recovery SDK dependencies instead,
run `npm --prefix infrastructure/lambda/admin-recovery ci --omit=dev` first and
use the packaging script with `--bundle-recovery-deps`. No deployment occurs during
packaging. Use the full source ZIP as your editable project, not as a Lambda upload.

## Verify and roll out

1. Work in your staging account and region first. Before updating a live
   function, download its current code backup and record the deployed runtime,
   handler, version/alias and trigger. Check whether CloudFormation, SAM, or
   another tool manages the function; use that tool to deploy if it does.
2. In each staging function, match the runtime and handler to the table. If the
   existing handler uses another filename, that is not automatically carried
   over by uploading a ZIP. Match the setting to the ZIP or rename the entry
   file before packaging. Leave its existing role, architecture, layers,
   environment values, DynamoDB table schema and triggers intact. For sandbox
   tables, the Events and Officers functions accept an optional `TABLE_NAME`
   override; use the actual staging table names. For additional staging sites,
   set the Events functions' optional `ALLOWED_ORIGINS` (comma-separated exact
   origins) and match API Gateway CORS where configured.
3. For manually managed functions, use the AWS Lambda console's **Code →
   Upload from → .zip file**, or update code through your existing CLI
   workflow. Where necessary change the runtime in **Runtime settings**. The
   new code and runtime are separate configuration changes. If traffic points
   to an alias, publish the tested version and move the alias only after checks
   pass. If callers use the unqualified function, an update can affect live
   traffic immediately; do not perform the initial checks there.
4. Deploy the separate [media service](admin-media-setup.md) and set the
   staging `MediaApiUrl`. Using synthetic data, save and reopen a draft cover,
   publish it and check Home/Events signed out. Save a square officer photo,
   reopen it in admin, and confirm the public list does not return its key or
   signed URL. Test an earlier record's edit without reuploading its photo.
5. [Test admin recovery](admin-recovery-deploy.md) on Node.js 24 with a disposable
   administrator. Use a fresh private window for the temporary-password
   sign-in, and separately verify code delivery, resend and reset. Test email
   forwarding separately with an approved test sender/recipient, using the
   same SES-to-S3 ordering and with no live recipient retries. If a check fails,
   keep the previous production version/routing and diagnose in staging.

See [AWS Lambda ZIP and runtime settings](https://docs.aws.amazon.com/lambda/latest/dg/configuration-function-zip.html)
and [Lambda versions and aliases](https://docs.aws.amazon.com/lambda/latest/dg/configuration-versions.html).
