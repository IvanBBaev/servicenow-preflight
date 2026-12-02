# Support

holdshort is a personal, open-source project with a **single maintainer**,
built and maintained in spare time. There is no paid support and no service
level; everything below is best effort.

## Where to ask

| You have…                                                | Go to                                                                                                  |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| A bug (a crash, a wrong exit code, a bad report)         | [Bug report](https://github.com/IvanBBaev/servicenow-preflight/issues/new/choose)                      |
| A check that flagged something fine, or missed something | [False positive / false negative](https://github.com/IvanBBaev/servicenow-preflight/issues/new/choose) |
| An idea for a new check                                  | [Check request](https://github.com/IvanBBaev/servicenow-preflight/issues/new/choose)                   |
| A usage question or an open-ended idea                   | [Discussions](https://github.com/IvanBBaev/servicenow-preflight/discussions)                           |
| A security vulnerability                                 | Privately, as described in [SECURITY.md](SECURITY.md) — never in a public issue                        |

Before you open an issue, run `holdshort doctor` and check the
[documentation](README.md#documentation) — many 401/403 and "not examined"
results are an access gap, and [docs/required-access.md](docs/required-access.md)
lists what each check reads.

Include the holdshort version (`holdshort --version`), the Node.js version, the
command you ran and, if you can, the relevant part of a `--format json` report.
**Redact it first:** no credentials, instance host names or customer data.

## Supported versions

Fixes go to `main` and ship in the **latest minor release of the current major
version**. Older minors and majors do not get backports — upgrade to the latest
release. The current table is in
[SECURITY.md](SECURITY.md#supported-versions).

## What to expect

- **Security reports:** acknowledged within **7 days**, best effort; a fix or a
  mitigation plan follows once the report is confirmed.
- **Bugs and false positives:** triaged as time allows. A report with a
  reproduction (or a redacted JSON report) is handled first.
- **Check requests:** welcome, but new checks are prioritised against the
  roadmap and may wait.

If holdshort saves you or your team time, sponsorship funds the maintenance —
see [Support in the README](README.md#support).
