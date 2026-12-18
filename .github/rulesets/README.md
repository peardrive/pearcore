# GitHub rulesets

These files describe the repository rulesets for the GitFlow branch model.

| File | Applies to | Enforces |
| --- | --- | --- |
| `main.json` | `refs/heads/main` | Pull requests only, merge commits only, `checks` and `release-source` status checks, no deletion or force pushes. |
| `develop.json` | `refs/heads/develop` | Pull requests only, squash merges only, linear history, `checks` and `changeset` status checks, no deletion or force pushes. |
| `release-tags.json` | `refs/tags/v*` | Release tags are immutable and cannot be deleted or moved. |

`main` only accepts pull requests from `develop`. The `release-source` job in
`.github/workflows/ci.yml` enforces this because GitHub rulesets cannot match a
pull request's source branch directly. Follow the same flow for release and
hotfix work: merge it into `develop` first, then open the `develop -> main`
release PR.

## Applying the rulesets

Requires the [GitHub CLI](https://cli.github.com/) and `jq`, with permission to
administer the repository.

Rule JSON files can be imported directly from GitHub's **Settings -> Rules ->
Rulesets** page, or applied from the command line:

```bash
REPO=peardrive/pearcore

for file in .github/rulesets/*.json; do
  name=$(jq -r .name "$file")
  id=$(gh api --paginate "repos/$REPO/rulesets" \
    --jq ".[] | select(.name == \"$name\") | .id" | head -n 1)

  if [ -n "$id" ]; then
    gh api --method PUT "repos/$REPO/rulesets/$id" --input "$file" >/dev/null
  else
    gh api --method POST "repos/$REPO/rulesets" --input "$file" >/dev/null
  fi
done
```

## Automatically delete merged branches

Deleting head branches after merge is a repository setting, not a ruleset rule.
Enable it under **Settings -> General -> Pull requests -> Automatically delete
head branches**, or run:

```bash
gh api --method PATCH repos/peardrive/pearcore -F delete_branch_on_merge=true
```

Merged feature, release, and hotfix branches are deleted after their pull
requests merge. `main` and `develop` are protected by their rulesets' deletion
rules, so they are not removed when `develop` is the head branch of a release
PR.
