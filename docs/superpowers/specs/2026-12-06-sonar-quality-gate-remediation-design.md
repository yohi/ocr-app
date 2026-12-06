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
- The no-op `continue` finding (`javascript:S3626`) was reported against
  `.github/workflows/scripts/ocr-phase-a-workflow.mjs` and is closed in the
  SonarCloud analysis for PR #160. The current module contains no `continue`,
  so this item is verified complete and must not be treated as a pending
  source change. Apply any still-open optional-chain findings only where
  equivalent.
- Preserve unrelated untracked user files in the PR worktree.

## Verification

Run focused tests for touched test files, then the complete Node test suite,
`actionlint .github/workflows/ocr-engine.yml`, `git diff --check`, and a fresh
Sonar analysis/Quality Gate check when available.
