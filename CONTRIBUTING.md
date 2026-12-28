# Contributing

For setup and local run instructions, see [DEVELOPMENT.md](./DEVELOPMENT.md).

## Rules

- Keep branches, commits, and PRs focused. Do not mix unrelated local changes into the same PR.
- Use semantic names by default.

## Naming

- Branches: `fix/<scope>-<summary>`, `feat/<scope>-<summary>`, `refactor/<scope>-<summary>`
- Commits: `fix(scope): summary`, `feat(scope): summary`, `refactor(scope): summary`
- PR titles: `fix(scope): summary`, `feat(scope): summary`, `refactor(scope): summary`

## Before Opening a PR

- Run `npm run lint`
- Run `npx tsc -p src/tsconfig.app.json --noEmit`
- Run `npx tsc -p src/tsconfig.spec.json --noEmit`
- Run `npm run test:headless`
- Run `npm run package:extension` and `npm run test:extension` when browser extension files change
- Run `npx ng build --configuration production`
- If `server/` changed, run the [server's checks](server/README.md#testing)

## Security scans

Each of these workflows fails on findings. Fix a finding where you can; each tool's way
to record a reviewed false positive is described below. Renovate merges its own PRs only
once every check passes, so add any new workflow that runs on PRs to the `workflow_run`
list in [renovate.yml](.github/workflows/renovate.yml).

| Workflow | Finds | Runs on |
| --- | --- | --- |
| CodeQL | Data-flow problems in the frontend and the server ([below](#codeql)) | PRs, pushes to `main`, weekly |
| Dependency Audit | Known vulnerabilities in npm packages and Rust crates: on PRs, only in packages the PR adds or changes | PRs, pushes to `main`, daily |
| Gitleaks | Credentials in committed changes: a PR's or a push's own commits, or the whole history | PRs, pushes to `main`, weekly |
| zizmor | Workflow problems such as injection, broad permissions, persisted credentials, and unpinned actions | PRs and pushes that change `.github/`, weekly |
| Fuzz | Inputs that break a security property of server code that handles requests and stored records ([below](#fuzz-tests)) | PRs that change the server; nightly after `main` changes |
| ZAP | Missing security headers, weak cookies, and information leaks in the app as built | PRs that change the app or the image |
| Container Scan | Known vulnerabilities in the published `latest` and `nightly` images (Grype) | Daily |

Releases also scan the image with Grype before anything is published (see
[Container Scan](#container-scan)). Scheduled runs catch advisories published since the
code last changed.

### CodeQL

CodeQL uploads its results to code scanning, and the job then fails while any CodeQL alert
is open on the ref it analyzed (for a PR, the merge result). Fix a finding; for a
reviewed false positive, dismiss the alert in code scanning with the reason in its
comment, which closes it everywhere. `main` has no open alerts. The server's tests are left
out of the scan, as passwords in them are not secrets.

### Dependency Audit

On a pull request, GitHub's dependency review compares the PR's dependencies with its base
branch and fails on a high or critical advisory against any package version the PR brings
in, from any lockfile. An advisory against a package `main` already has is not the PR's
doing, so it fails the runs on `main` instead: on every push and daily, `npm audit` fails on
high or critical advisories for any package in `package-lock.json`, development packages
included, since they run during builds and tests, and [`cargo audit`](https://rustsec.org/)
on any vulnerability in a crate of `server/Cargo.lock`. Update the dependency; Renovate opens
security updates without the usual three-day wait. Locally:

```bash
npm audit --audit-level=high
(cd server && cargo audit)            # cargo install --locked cargo-audit
```

### Gitleaks

A PR's run scans the PR's own commits, and a push to `main` the commits it added, which
takes seconds. The weekly run, a manual run, and any change to the Gitleaks image,
`.gitleaks.toml` or `.gitleaksignore` scan the whole history instead, about six minutes:
only a new rule or a narrower exception can turn up something in a commit already
scanned. Findings are redacted in the log. Locally it reads only committed changes:

```bash
image="$(sed -n 's/^ *GITLEAKS_IMAGE: //p' .github/workflows/gitleaks.yml)"
docker run --rm -v "$PWD:/repo:ro" "$image" git /repo --log-opts=origin/main..HEAD --redact --verbose   # this branch
docker run --rm -v "$PWD:/repo:ro" "$image" git /repo --log-opts=HEAD --redact --verbose                # everything
```

A reviewed placeholder goes in [.gitleaks.toml](.gitleaks.toml), matched by both file and
exact value. Revoke a real credential first, then remove it from the PR branch's commits.
If it has already reached `main`, add the finding's `Fingerprint` to
[.gitleaksignore](.gitleaksignore) instead, with the reason above it.

### zizmor

zizmor runs the release that zizmor-action pins. Its online audits, which also check the
pinned actions for known vulnerabilities, need a GitHub token; without one, zizmor runs
offline. Every action is pinned to a commit, with the version in a comment that Renovate
reads and updates. Silence a reviewed finding with `# zizmor: ignore[<audit>]` on the
flagged line and the reason above it. Use [.github/zizmor.yml](.github/zizmor.yml) only
where that line can't take the comment, such as a `uses:` line that ends in the version
comment.

```bash
GH_TOKEN="$(gh auth token)" uvx zizmor .
```

### Container Scan

Container Scan and the release scan fail on high or critical vulnerabilities that have a
fix. A failing scheduled scan means a published image needs rebuilding: run the nightly
build (`gh workflow run docker.yml`) for `nightly`, and cut a release for `latest`. Record a
reviewed false positive as an `ignore` rule in a `.grype.yaml` at the repository root. To
scan a local build the same way with [Grype](https://github.com/anchore/grype):

```bash
docker buildx build --pull --load -t ytdl-material:local .
grype docker:ytdl-material:local --fail-on high --only-fixed
```

Without `--pull`, an outdated cached base image can report vulnerabilities that CI's build
doesn't have.

A tag's **continuous integration** run builds and scans the image before it creates the
GitHub release and starts the image push. A finding there stops the release before
anything is published. Fix it on `main`, delete the tag (`git push --delete origin <tag>`),
and tag the fixed commit.

### ZAP

ZAP runs its passive baseline scan against a disposable container of the image built from
the PR, started with the image's default settings, so it sees what a visitor to a fresh
install sees. ZAP and its rules are pinned (`-silent` stops add-on updates), so a result
changes only with the app or the pin. Any warning fails;
[dev/zap/rules.tsv](dev/zap/rules.tsv) lists reviewed rules, where `IGNORE` silences a rule
and `INFO` reports it without failing, each with its reason. The missing Content Security
Policy and anti-framing header are `INFO`: a policy needs testing page by page, and
dashboards such as Organizr show the app in a frame. The scan needs Docker and pulls the
ZAP image, several GB unpacked:

```bash
npm run scan:zap                      # builds ytdl-material:local, then scans it
bash dev/zap/scan.sh <image>          # scans an image you already have
```

### Fuzz tests

[server/src/properties](server/src/properties) holds
[proptest](https://proptest-rs.github.io/proptest/) properties: each asserts a security
property over inputs it generates. They run with the regular tests on a fixed set of inputs,
so a PR never fails on an input an earlier run happened not to draw, and under
[dev/fuzz/run.sh](dev/fuzz/run.sh) for a set time each, on new ones.

| Property | Holds that |
| --- | --- |
| Download arguments | Custom arguments the allowlist accepts reach yt-dlp, as its parser reads them, as allowed options only; additional arguments add no other option and take none of the app's as a value; the allowlist's options that take a value are all known to the code that places them |
| Subscription arguments | Whatever a stored subscription holds, only allowed options reach yt-dlp |
| Output templates | A template the check accepts writes inside its download folder, whatever its fields expand to and wherever the folder's links point |
| Media paths | A path counts as inside the media roots exactly when the file the OS opens for it is, and only regular files inside them are served |
| Subscription folders | A subscription's name becomes one folder inside its type folder, whatever the name and the filename settings |
| Byte ranges | A 206 answers with a range inside the file, of the length sent |
| Logged command lines | A credential passed to yt-dlp never reaches the log, however its option is written |
| Rate limits | A limiter is skipped by path alone, never for a query or fragment, and never for a route that checks a credential |
| Trusted proxy addresses | An address is trusted only inside a listed range, however a dual-stack socket writes it |

PRs that change the server run each property for 10 seconds; the nightly run gives each
2 minutes, on nights after `main` has changed. A failure prints the smallest input proptest
could shrink it to. Add the input to the property's examples with the fix: from then on it
runs with the regular tests.

```bash
npm run fuzz                          # each property for 10s
FUZZTIME=2m npm run fuzz              # as long as the nightly run
```

## Coverage

The README badge is the **line coverage** of the frontend, produced by:

```bash
dev/coverage/coverage.sh
```

It prints the number and the exact shields.io URL to paste into the README.

**100% is required.** The script fails, and lists the lines no test ran, when there is an
uncovered line or a file missing from the report. The Tests workflow runs it on every PR, so
a change needs tests for every line it adds.

### How the number is defined

- **Line coverage**, not statements or branches. It is what people assume a coverage badge
  means.
- Files with no tests at all are counted, at 0%. A coverage number that only looks at files
  someone already wrote a test for measures nothing.

### What is excluded, and why

| Excluded | Reason |
| --- | --- |
| `src/**/*.spec.ts`, `src/testing/**`, `src/test-setup.ts` | The tests and their scaffolding |
| `src/api-types/**` | Generated from `Public API v1.yaml`; ~180 DTO files that would dominate the figure |
| `src/**/*.d.ts` | Type declarations, no runtime code |

Everything else counts, including `main.ts`, the environment files, and every untested
component.

### "Missing from the report"

A file that is on disk but absent from the lcov output is not counted as uncovered, it is not
counted at all, which inflates the result. `coverage.sh` lists any such file.
`@vitest/coverage-v8` hands files no test loaded to rolldown's parser without saying which
language they are, so it parses them as JavaScript and fails on `implements`. Any untested
component can fall out of the report that way. A spec that loads the file puts it back.

### The server

[cargo-llvm-cov](https://github.com/taiki-e/cargo-llvm-cov) prints the same for each file of the
server. Start the databases and the LDAP server its [README](server/README.md#testing) names
first, or their code counts as not covered:

```bash
cd server && cargo llvm-cov --summary-only      # cargo install --locked cargo-llvm-cov
```

## Notes

- Frontend tests run on Vitest in a jsdom environment, so no browser install is needed.
- Component specs call `configureTestBed()` from `src/testing/test-bed.ts` rather than
  `TestBed.configureTestingModule` directly, which is what supplies the shared service stubs.
- The server's tests are described in [its README](server/README.md#testing).
