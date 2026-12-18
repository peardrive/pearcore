# Contributing to PearCore

Thanks for taking the time to help with PearCore. This guide covers local setup,
the GitFlow branch model, commit and pull request conventions, and the changesets
we use to keep releases predictable.

<br>

## Requirements

You'll need:

- Node.js 22 or newer
- Git
- A C/C++ toolchain if your platform doesn't have prebuilt binaries for
  `better-sqlite3` or `sqlite3`

<br>

## Local setup

```bash
git clone https://github.com/peardrive/pearcore.git
cd pearcore
npm install
```

`npm install` also runs the `prepare` script, which builds `dist/`.

To run every check at once:

```bash
npm run precommit
```

That runs the type checker, builds the package, runs the Vitest suite once, and
builds the documentation site.

<br>

### Documentation

```bash
npm run docs:dev
npm run docs:build
npm run docs:preview
```

<br>

## Branch model (GitFlow)

We use a fairly standard GitFlow setup:

| Branch              | Created from | Merges into                                   | Purpose                                           |
| ------------------- | ------------ | --------------------------------------------- | ------------------------------------------------- |
| `main`              | —            | —                                             | Production; receives releases from `develop` only |
| `develop`           | `main`       | —                                             | Integration branch and only PR target             |
| `feature/<slug>`    | `develop`    | `develop`                                     | Features and non-urgent fixes                     |
| `docs/<slug>`       | `develop`    | `develop`                                     | Documentation and site changes                    |
| `release/<version>` | `develop`    | `develop`, then `develop` → `main`            | Stabilize and version a release                   |
| `hotfix/<version>`  | `main`       | `develop`, then `develop` → `main`            | Urgent production fixes                           |

Branch names are lowercase and hyphen-separated:

```text
feature/sharelink-expiration
feature/negentropy-batching
docs/contributing-guide
release/0.3.0
hotfix/0.2.1
```

Please don't commit directly to `main` or `develop`. Both branches are protected.

<br>

### First-time migration

If the repository doesn't have a `develop` branch yet:

```bash
git checkout main
git pull
git checkout -b develop
git push -u origin develop
```

Then make `develop` the default branch in GitHub under **Settings → General** and
apply the rulesets in `.github/rulesets/` (the
[README](.github/rulesets/README.md) has the commands). While you're there, turn
on **Automatically delete head branches** under **Settings → General → Pull
requests** so merged work branches don't pile up.

Open pull requests against `develop`. `main` only takes release pull requests
from `develop`.

<br>

## Commit messages

We follow [Conventional Commits](https://www.conventionalcommits.org/):

```text
<type>(<scope>): <summary>
```

- **type** — `feat`, `fix`, `docs`, `refactor`, `perf`, `test`, `build`, `ci`,
  `chore`, `style`, or `revert`
- **scope** — optional area: `accounts`, `spaces`, `profiles`, `messages`,
  `files`, `networking`, `database`, `core`, `docs`, or `deps`
- **summary** — imperative mood, lowercase, no trailing period, roughly 72
  characters or fewer

A few examples:

```text
feat(spaces): add sharelink expiration
fix(files): retry chunk requests after a timeout
docs(readme): link the contributing guide
test(messages): cover negentropy reconciliation
chore(deps): bump hyperswarm to 4.16.0
```

Mark breaking changes with `!` and add a footer:

```text
feat(api)!: rename core.space to core.spaces

BREAKING CHANGE: callers must use core.spaces; the previous method was removed.
```

<br>

## Release impact (changesets)

Commit messages say what changed. Changesets say how much it matters for the
published package. Keeping the two separate makes every semver decision explicit
and easy to review.

Every pull request needs a changeset file. Because we squash on `develop`, each
commit there carries its own release note.

Create one with:

```bash
npm run changeset
```

Pick the `pearcore` package and a bump:

| Bump    | Use it for                                                       | Example from 0.2.1 |
| ------- | ---------------------------------------------------------------- | ------------------ |
| `patch` | Backwards-compatible fix or internal change                      | 0.2.2              |
| `minor` | Backwards-compatible feature, or any breaking change below 1.0.0 | 0.3.0              |
| `major` | Only when declaring the API stable (the 1.0.0 release)           | 1.0.0              |
| empty   | No release: docs, CI, tests, or repository chores                | unchanged          |

PearCore is still pre-1.0, so `major` is reserved for the day we decide the API
is stable. Until then, breaking changes ship as `minor`. A `major` changeset
today would jump straight from `0.2.1` to `1.0.0` and quietly promise stability
we haven't committed to. If you're preparing the 1.0.0 release, cut a
`release/1.0.0` branch and use `major` there.

For changes that don't affect the published package, create an empty changeset:

```bash
npm run changeset -- --empty
```

Commit the generated `.changeset/*.md` file with the rest of your change. You can
check it locally with:

```bash
npm run changeset:check
```

CI runs the same check against the pull request's base branch and fails if a
changeset is missing. It also runs `npm run changeset:guard`, which rejects a
`major` bump while the package is below `1.0.0`.

Please don't edit the version in `package.json` or the changelog by hand.
Changesets handles both during a release.

<br>

## Pull requests

- Target `develop`. `main` only accepts release pull requests from `develop`.
- Give the PR a Conventional Commit title, for example
  `feat(accounts): add BIP39 recovery`.
- Explain what changed, why, and how you tested it.
- Link the issue the pull request closes.
- Keep the PR focused on one logical change. Smaller PRs are easier to review
  and easier to revert.
- `develop` enforces squash merges, so the PR title becomes the commit on
  `develop`. The head branch is deleted after merging.
- Wait for the `checks` and `changeset` CI jobs before merging.

<br>

## Release flow

Releases are cut from `develop` and published automatically once `develop`
reaches `main`.

1. Make sure every change on `develop` has a changeset.
2. Run `npm run release:prepare`. It creates `release/<version>`, applies the
   collected changesets, syncs `package-lock.json`, and commits
   `chore(release): <version>`.
3. Push the branch and open a pull request into `develop` titled
   `chore(release): <version>`; squash-merge it.
4. Open a pull request `develop` → `main` titled `release: <version>` and merge
   it with a merge commit. The `release-source` job checks that the version is
   new and that no changesets are pending.
5. The `Release` workflow tags the merge commit `v<version>`, publishes
   `pearcore@<version>` to npm, and creates a GitHub Release with the changelog
   section and the installable tarball attached.

You never tag a release by hand. See [RELEASE.md](RELEASE.md) for the full
procedure, setup, and failure recovery.

Hotfixes start from `main` on a `hotfix/<version>` branch and carry a `patch`
changeset. Merge the hotfix into `develop` first, then open the usual
`develop` → `main` release pull request. That keeps the rule for `main` simple:
releases come from `develop`, and nowhere else.

<br>

## Style notes

- Match the formatting of the file you're editing.
- If you change behavior, update the documentation in the same pull request.
- Don't commit `dist/`, local databases, logs, or environment files.

If something in this guide is unclear, open an issue or send a PR to improve it.
