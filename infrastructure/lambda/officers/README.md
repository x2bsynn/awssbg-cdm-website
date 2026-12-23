# Admin and public Officers handlers

These use Python 3.12. Admin retains the existing `photo` field; new uploads use
a private S3 object key, never a signed URL. The public handler suppresses keys
and signed URLs and retains already-public legacy HTTPS portrait URLs without
query parameters. Do not use the public endpoint for admin previews. See
[Local Lambda workflow](../../../docs/local-lambda-workflow.md).
