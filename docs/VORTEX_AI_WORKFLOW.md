# AI Workflow (provider independent)
1. Planner/reviewer (e.g. Claude): picks the next task, writes the brief, reviews the diff.
2. Implementer (any coding agent, e.g. Claude Code or Gemini CLI, whichever free/available): one patch.
3. Reviewer: a fresh session or a different model checks the diff against the acceptance criteria.

Git: commit the current ZIP as baseline and tag it; one branch per phase; small commits; rollback with `git revert`; export remote D1 before migrations. A push to main deploys the frontend, so merge only after checks. Deploy the Worker separately.

Brief template:
    Read docs/VORTEX_CURRENT_STATE.md and VORTEX_CODING_STANDARDS.md.
    Implement ONLY <phase, task number>.
    Write the failing test first, then the fix. Touch only the files needed.
    Run `npm run verify`. Report: files changed, test output, what you could not verify.

To save usage: send only the relevant files; run tests locally; start a new session per task.
After each phase update CURRENT_STATE, ROADMAP, DECISIONS, PROGRESS_LOG.
