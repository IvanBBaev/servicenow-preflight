## What and why

<!-- One logical change. Link the issue it closes, e.g. "Closes #123". -->

## How it was tested

<!-- New or changed tests; for a check, the case that was red before the change. -->

## Checklist

- [ ] `npm run check` is green (and `(cd tessera && npm run check)` if `tessera/` changed)
- [ ] Every behaviour change has a test
- [ ] `CHANGELOG.md` has an entry under `## [Unreleased]` for user-visible changes
- [ ] A new or changed check is documented on the docs page for its area (`docs/checks.md`, README check table) and `npm run gen:site` was run
- [ ] No credentials, tokens, `.env` files or real instance data in code, tests, fixtures or this description
