# Membership AWS deployment

This stack adds membership infrastructure. It does not replace the existing Events,
Officers, Cognito, recovery, media, or public site stacks. A staging deployment has a
dedicated table; do not use real members, receipts, live payment destinations, or
private community invites for smoke tests. Avoid reusing the production stage's SNS,
shared event destinations, secrets, or frontend API configuration.

## Prerequisites and build

- An AWS IAM session with scoped deployment rights; never share root credentials,
  access keys, signed URLs, or authorization headers. Confirm the profile and Region
  before any changes. An IAM-capable SAM deployment will create dedicated Lambda
  execution roles.
- AWS SAM CLI with support for the Node.js 24 runtime, local Node.js 24, and npm.
- The existing admin Cognito issuer and app client ID, with authorized officers in
  the Admins group. The HTTP API JWT authorizer checks issuer, client and expiry;
  backend group checks are still mandatory. Do not broaden authorized roles to fix a
  401/403.
- A verified SES sender email or domain in the stack's Region. For email sent to
  ordinary unverified recipients, request [SES production access](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html)
  in that Region. In the sandbox test with verified inboxes and the SES mailbox
  simulator as appropriate. Send only to mailboxes controlled by the project owner.

From the project root in PowerShell (replace examples before running):

```powershell
$env:AWS_REGION = 'us-east-1'
$env:AWS_DEFAULT_REGION = 'us-east-1'
aws sts get-caller-identity --profile awssbg
sam validate --lint --template-file .\infrastructure\membership\template.yaml --region us-east-1
sam build --template-file .\infrastructure\membership\template.yaml
sam deploy --guided --profile awssbg --region us-east-1 --template-file .\.aws-sam\build\template.yaml
```

Use a stack name such as `awssbg-cdm-membership-staging`, confirm the changeset, and
permit role creation only if the preview contains the new membership resources and
nothing unexpected. `SiteOrigins` is a comma-separated list of exact allowed
origins, e.g. localhost only in staging; a dedicated preview hostname can be
included only if controlled by the club. Use your actual `SenderEmail` and existing
verified `SenderIdentity` (the From address or its verified domain). Leave
`SesConfigurationSet` empty unless delivery reporting is enabled. For an inert
stack, set `EnableMailWorker=false`; note that verification codes sent at the
user's request still invoke SES directly. Receipts, posting to Google Forms,
GCash transactions, and third-party membership access are not automated.

SAM generates dedicated Secrets Manager keys rather than accepting it in command
history or frontend configuration. Deploy the same template under a separate stack
name for production only after isolated validation. Configure
`window.AWSSBG_MEMBERSHIP_API` in `public/membership-config.js` with the matching
stack's `MembershipApiUrl`; do not set it to the media or existing CRUD API. Set up
year dates, authorized payment instructions and form, institutional domain and the
approved privacy notice, and keep recruitment closed until end-to-end testing and
migration reconciliation are complete.

### Email operation and delivery events

The API enqueues durable jobs alongside business writes. A once-per-minute
EventBridge rule invokes the worker, which queries due jobs through the sparse
`OUTBOX` index partition. It acquires a conditional two-minute lease, retries
failures with exponential spacing, and retains minimal status, attempt count and
SES message ID. Message payload and private invite URLs are removed from the live
item after acceptance by SES or after terminal failure; configured backup
retention still applies. An approval cannot be rolled back by a failed email.
SES acceptance is not proof of delivery. A lost SES reply or crash between SES
acceptance and the receipt write may result in a duplicate notification if the
job is retried. Member identities and approval audit events are not affected.

Optional live delivery tracking: create an SES configuration set and an enabled
[EventBridge event destination](https://docs.aws.amazon.com/ses/latest/dg/event-publishing-add-event-destination-eventbridge.html)
on the default bus in the same Region/account. Enable delivery, bounce, complaint,
reject and delivery-delay events; no open/click tracking is required. Pass its
name as `SesConfigurationSet` and restrict access to the EventBridge bus (do not
enable broad event archives). The callback matches the tagged job and recorded
SES message ID, writes status and time only, and does not store addresses or raw
events. EventBridge and SES delivery reporting are best effort.
For live monitoring, use the API/worker CloudWatch log groups and alarm on
worker error counts or aging pending jobs. Never log message bodies or event
payloads.

### Expiration reminders

Lifecycle mail is opt-in. Set `emailRemindersEnabled=true` and configure
`reminderDays` for lead-up reminders, or independently enable
`expirationNotificationsEnabled` for expiry notices. At 8:00 a.m.
Philippine time the lifecycle function queries the current and previous academic
year rosters, then verifies each qualifying member's latest term and restrictions
before queuing. The expiry notice can catch up for three days; expiry reminders
are sent only for configured lead days. Each term/lead gets one durable job; a
member renewed to a newer annual term is not sent the older term's notices. No
private invites are included. On-demand table use scales with the queried rosters;
the worker checks a bounded daily processing time and does not scan the table.

### Storage, rollback and costs

DynamoDB uses on-demand capacity, encryption at rest, point-in-time recovery and
a query-only secondary index. Transaction conditions on the table preserve
uniqueness without depending on the eventually consistent index. TTL
`expiresAt` is used for temporary records only. The table is protected from
deletion and retained by CloudFormation; ensure you explicitly review old
tables and backups before destroying them. Consult the club's privacy lead for
retention periods and the handling of applicants without active membership.
Closing recruitment or reverting the frontend URL rolls back public access but
does not undo approvals or erase DynamoDB. Preserve records and ID reservations
during rollback. Keep the stable index key with any recovered table: the member email reservations
are keyed by a digest from this secret. Do not replace it independently of a complete and tested reindex operation. Updating a secret
alone does not refresh deployed Lambda environment values. The CloudFormation
deployment role, not the runtime role, requires permission to resolve the secret.

Main variable costs: HTTP API requests, Lambda duration, DynamoDB requests and
storage including the GSI and PITR, CloudWatch log retention, SES sends,
the scheduled worker and optional delivery events. There are two Secrets Manager secrets per deployed stack, one for temporary
verification and one for durable lookup digests. Estimate workload separately for staging
and production with the [AWS Pricing Calculator](https://calculator.aws/).
Without applicant and traffic volumes these are cost drivers, not a quote.
No separate general-purpose database, SQS queue, GCash gateway, or Google Forms API
is provisioned by this template.
