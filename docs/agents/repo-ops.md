# Repo ops

How this fork stays in sync with upstream, the GitHub settings it expects, and why releases run dry here. The settings are the intent; applying them is a repository-admin action in GitHub, not a code change.

## Fork sync

`origin` is the fork (`kolcrispy/codeden`); `upstream` is `leonvanzyl/codeden`. Sync upstream with a **merge commit**, never a squash merge:

- GitHub's **Sync fork** button on the fork's `main`, or
- locally:

  ```sh
  git fetch upstream
  git switch main
  git merge upstream/main
  git push origin main
  ```

  If the clone has no `upstream` remote, add it once with `git remote add upstream https://github.com/leonvanzyl/codeden.git`.

A squash merge lands the upstream content as one new commit. The files match upstream, but upstream's commits are not ancestors of the fork's `main`, so GitHub still counts the fork as behind by every commit it has not merged. Only a merge (or Sync fork, which merges) makes those commits ancestors; a squash never does, however many times you repeat it.

**"Behind" counts commits by ancestry, not by content.** When the files look current but GitHub says the fork is behind, compare the branches instead of assuming the content is stale:

```sh
git fetch upstream
git rev-list --count main..upstream/main     # commits upstream has that main doesn't
git diff --stat upstream/main main           # what actually differs
git merge-base --is-ancestor upstream/main main && echo "in sync"
```

A non-zero count with an empty diff means the content matches but the history does not: sync with a merge. To compare a single file outside a clone, fetch it raw from each branch, for example `raw.githubusercontent.com/kolcrispy/codeden/main/<path>` and `raw.githubusercontent.com/leonvanzyl/codeden/main/<path>`.

## GitHub settings

The settings intended for `kolcrispy/codeden`, recorded so a fresh checkout knows what to expect:

- **Ruleset `protect-main` on `main`**: block deletion, block force pushes, require a pull request before merging, allow **squash merges only**, and require the **`CI result`** status check.
  - `CI result` is the `result` job in `.github/workflows/ci.yml`. It is the one check to require: it passes when change detection, the build/typecheck check, every test shard and the factory-flow job pass, or when they were skipped for a documentation-only change. Requiring each job separately would leave a pull request waiting on jobs that a docs-only change skips.
- **Secret scanning and push protection** on.
- **Actions default token read-only**: the workflow `GITHUB_TOKEN` gets read access by default. A workflow that needs to write requests it in its own `permissions:` block.
- **Auto-merge off** (GitHub's repository setting): nothing merges itself. Pull requests are merged by a person with **Squash and merge**.

### Fork releases are dry-run only

A real release commits the version bump and pushes it straight to `main` in one atomic push (`git push --atomic origin HEAD:refs/heads/main "refs/tags/v$VERSION"`). The `protect-main` ruleset blocks that push from the workflow token, so on the fork use **Actions > Release > Run workflow > dry-run** instead: it builds, packs and uploads the tarball and installers as artifacts without changing the version or publishing.

The full runbook, including a real release on a repository without that protection, is [the release runbook](releasing.md).
