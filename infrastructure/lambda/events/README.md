# Admin and public Events handlers

Deploy these to the existing Node.js 24 ZIP functions, not as new AWS functions.
Admin persists and returns `coverImageUrl` on create and update. Updates that omit
the field preserve the previous cover. The public handler lists published records
only, including their public cover URLs. Fn names, entry points and staging
steps are in [Local Lambda workflow](../../../docs/local-lambda-workflow.md).
