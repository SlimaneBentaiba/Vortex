# Testing Strategy
Levels: unit; integration (real services + in-memory or SQLite; mock only the provider's fetch); real local D1 (`npm install` so D1 tests are not skipped); manual smoke on the deployed app.
Why: mocks supplied a `status` field the real service never returns, hiding bug B2.
Rules: every bug gets a failing test first; `npm run verify` before each commit; migrations tested on empty and populated DB; report skipped tests.
Smoke (PWA, phone): sign in; hello; مرحبا; follow-up; memory recall; plan my week; offline reload.
