# SonarCloud Quality Gate remediation

## Intent

Make PR #160 pass the existing SonarCloud Quality Gate without weakening its
thresholds, excluding tests from analysis, or changing review behavior.

## Approaches

- Raise the duplication threshold or exclude test files: rejected because this
  hides duplication rather than addressing it.
- Extract the repeated test fixtures/setup and simplify the specific new
  maintainability findings: recommended; preserves the tests' coverage and
  behavior while reducing the measured duplication.

## Scope and constraints

- Refactor only duplicated test setup/fixtures identified by Sonar, retaining
  the same assertions and scenarios.
- Reduce `preparePhaseACompilation` cognitive complexity by extracting
  decision/helper logic without changing its contract.
- Remove the no-op `continue`; apply the reported optional-chain simplifications
  where equivalent.
- Preserve unrelated untracked user files in the PR worktree.

## Verification

Run focused tests for touched test files, then the complete Node test suite,
`actionlint .github/workflows/ocr-engine.yml`, `git diff --check`, and a fresh
Sonar analysis/Quality Gate check when available.
