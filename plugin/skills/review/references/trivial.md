# Trivial review

- Check the changed files for correctness and behavior-change test coverage.
- Read the issue acceptance criteria and every disclosed deviation.
- Write each finding in the summary as one bullet that states its severity (critical, high, medium, or low), the file and line at the reviewed head SHA, and whether a CI check or a manual check would catch a regression, such as `- high, src/sweep.ts:42, CI: the lock is released before the write`.
- Return `request-changes` for any evidence-backed defect; a small diff still requires a real verdict.
