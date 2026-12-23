# Changesets

This repository uses [Changesets](https://github.com/changesets/changesets) to manage versioning and changelogs for `production-agent-testing-kit` (`starter-kit/`).

## Adding a changeset

When making a user-facing change to `starter-kit/`, add a changeset file in `.changeset/` (for example via `npx @changesets/cli`) describing the semver bump (`patch`, `minor`, or `major`) and a concise summary of the change.

## Releasing

1. Consume pending changesets and bump `starter-kit/package.json` + `starter-kit/CHANGELOG.md` (`npx @changesets/cli version`).
2. Commit and push the version bump to `main`.
3. Tag the release (`git tag vX.Y.Z && git push origin vX.Y.Z`) to trigger `.github/workflows/release.yml`, which publishes to npm with provenance and creates the GitHub Release.
