# Contributing

Thanks for your interest. This is a personal project, so please open an issue
to discuss a larger change before you start on a pull request. Small fixes
(typos, docs, an obvious bug) are welcome straight away.

[Open an issue](https://github.com/IvanBBaev/servicenow-preflight/issues/new/choose)
with one of the forms: **Bug report**, **False positive / false negative** (a
check reported something that is fine, or missed something) or **Check
request**. Questions and ideas go to
[Discussions](https://github.com/IvanBBaev/servicenow-preflight/discussions).

Security problems: see [SECURITY.md](SECURITY.md) — do not file them as public
issues. Everyone taking part is expected to follow the
[Code of Conduct](CODE_OF_CONDUCT.md).

## Setup

Node **>= 22.12** (development uses 22, see `.nvmrc`; CI runs the full gate on Linux with 22.12, 22 and 24, and a build/test/pack smoke on Windows and macOS with 22).

```bash
npm install
```

## The gates

A change is ready when the full local gate is green:

```bash
npm run check # build + generated files + lint + format:check + tests with coverage + pack smoke
```

Tests import the compiled output, so **build before running tests** on their
own (`npm run build && npm test`).
The build compiles into a temporary sibling directory and renames it over
`build/`, so a concurrent run never sees a half-written tree. Coverage floors
in `.c8rc.json` sit one point under the measured values; raise them when
coverage grows, never lower them. Tests must not assert elapsed wall-clock
time: inject a clock (the `CLOCK` seam of `src/http/client.ts`, the limiter's
`now`/`sleep` options) and assert the requested waits.

## Conventions

- ESM (`"type": "module"`), TypeScript with `Node16` resolution — relative
  imports carry the `.js` extension.
- Prettier (`semi`, double quotes, `trailingComma: all`) and the ESLint flat
  config; run `npm run format` before committing.
- Tests use `node --test` and live in `test/**/*.test.js`. Every behaviour
  change comes with a test.
- No runtime dependencies. A new dependency needs a strong reason.
- Never commit credentials, `.env` files or real instance data — use
  placeholders in tests, fixtures and docs.
- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/)
  (`feat(cli): …`, `fix(http): …`, `docs: …`), one logical change per commit.

## Adding a preflight check

1. Implement the `Check` interface in `src/checks/` (a `run(ctx)` returning a
   `CheckResult`).
2. Register it in `defaultChecks` (`src/checks/index.ts`).
3. Add a test in `test/`, add its row to [docs/checks.md](docs/checks.md) and
   its name to the README's "What it checks" table (a test checks both).
4. Regenerate what is derived from the checks with
   `npm run build && npm run gen:site && npm run gen:access && npm run gen:schema`
   (the site catalogue, `docs/required-access.md` and the config schema);
   `npm run check` fails while one is stale. The check count in
   `site/index.html` is edited by hand (a test compares it).

## Licence

By contributing you agree that your contribution is licensed under the
[MIT License](LICENSE) of this project.
