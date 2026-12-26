# Contributing

Thanks for contributing to `ai-toolkit-evaluation` / `production-agent-testing-kit`!

## Prerequisites

- **Node.js `>=22.18.0`** (required for unflagged native TypeScript script execution; compiled `dist/` supports `>=20.19.0`)
- **npm** (bundled with Node)

## Local Setup

```bash
cd starter-kit
npm install
npm run example
```

## Validation Checklist Before Opening a PR

Run the full deterministic (`$0` API cost) PR gate from `starter-kit/`:

```bash
npm run ci:pr
```

This runs:
1. `npm run typecheck` — strict TypeScript checks across `src/`, `examples/`, `scripts/`, and `tests/`
2. `npm run build` — compiles `dist/` and sets executable permissions on `dist/cli.js`
3. `npm run check:pii` — ensures zero unredacted PII or secrets in `test_cases/` and `cassettes/`
4. `npm run check:golden` — verifies `test_cases/golden_cases.csv` and `test_cases/golden_cases.md` are byte-for-byte in sync
5. `npm run check:judge` — verifies Dual-QA judge calibration status
6. `npm test` — runs all Vitest regression, packaging, workflow-contract, and tutorial tests
7. `npm run report -- --mode=pr` — generates HTML/JSON/JUnit/Markdown reports in `reports/`

## Common Workflows

- **Editing golden cases:** Edit `starter-kit/test_cases/golden_cases.csv` (single source of truth), then run `npm run golden:sync`.
- **Adding dependencies:** Keep `starter-kit` lightweight — avoid new runtime dependencies beyond `zod` unless strictly necessary.
- **Frozen external mutants:** Never hand-edit `mutants` in `starter-kit/test_cases/mutations/external_broken_agents.frozen.json` without recomputing `contentIntegritySha256` via `computeFrozenMutantsHash`.
- **Backward compatibility:** Keep existing public exports in `starter-kit/package.json` stable; mark superseded APIs with `@deprecated` JSDoc rather than removing them in minor/patch releases.
- **Workflow mirror:** Keep `.github/workflows/agent-evals.yml` and `starter-kit/.github/workflows/agent-evals.yml` byte-for-byte identical (enforced by `tests/ci-workflow-contract.test.ts`).

## Releasing

This repository uses [Changesets](https://github.com/changesets/changesets) (`.changeset/` + root `package.json` workspace pointing to `starter-kit/`) and automated npm provenance publishing (`.github/workflows/release.yml`):

1. Add a changeset for user-facing changes in `starter-kit/` (`npx @changesets/cli` from repo root).
2. Bump versions and update `starter-kit/CHANGELOG.md` (`npx @changesets/cli version`), then merge to `main`.
3. Create and push a matching semver tag:
   ```bash
   git tag vX.Y.Z
   git push origin vX.Y.Z
   ```
   The `release.yml` workflow verifies the tag matches `starter-kit/package.json`, runs typecheck/build/coverage/`npm pack --dry-run`, publishes to npm with `--provenance --access public`, creates the GitHub Release, and updates the moving major tag (e.g. `v1`).
