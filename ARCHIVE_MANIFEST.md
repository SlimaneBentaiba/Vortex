# VORTEX P1.5 Archive Manifest

## Release contents

- Release: VORTEX P1.5 (corrected audit build)
- Application phase: P1.1–P1.5
- Archive format: ZIP / standard DEFLATE streams
- Secrets, local environment files, Git metadata, dependencies, and Wrangler state: excluded

## Independent verification

- JavaScript syntax check: 76 files, 0 errors
- Automated Node test suite: 461 total; 460 passed, 0 failed, 1 skipped
- Skipped test: real local D1 integration test; Wrangler was not available in the audit environment
- Chat route regression tests: include malformed JSON shape and oversized-body checks
- Frontend regression checks: dedicated API timeout and clarification-response rendering

## Audit corrections

1. Rebuilt the supplied archive. Its original ZIP directory was readable, but the compressed streams were wrapped in zlib headers and could not be extracted by standard ZIP tools. All 102 original entries were recovered and verified against their recorded uncompressed sizes and CRC-32 values before changes were made.
2. Enforced JSON body-size limits against actual UTF-8 bytes, including requests without a `Content-Length` header.
3. Rejected `null` and array request bodies with HTTP 400 instead of allowing an unhandled property-access error.
4. Separated the short health-check timeout from the AI/API request timeout (60 seconds by default).
5. Rendered Agent Core clarification responses as assistant messages instead of generic errors.
6. Updated the README test count to match the independent test run.

## Important verification boundary

The real D1 integration test was skipped because Wrangler was unavailable. The Worker route, in-memory memory-service tests, syntax check, and remaining automated tests passed. A real provider call and deployed Firebase/Cloudflare integration were not performed.
