# Risk tier

Labels each pull request with a risk tier, computed only from what it changes: `risk > low`, `risk > medium`, `risk > high` or `risk > critical`. The tier does not depend on the judgement of whoever opened the pull request, person or agent, and a pull request cannot change how it is classified.

The workflow runs in shadow mode for now: it sets the label and writes a job summary, and blocks nothing.

## How the tier is computed

[`config.ts`](config.ts) lists rules. Each has a tier, a reason and `paths` (globs from the repository root, `!` excludes). A rule matches a file:

- on its path, for path rules. A renamed file matches on its old path too, so moving a file out of a guarded folder still counts.
- on its added or removed lines, for content rules (`pattern`). These catch a guarded call moved to an unguarded file, such as `Transaction.create` in a new helper.
- on a custom `test`, such as a new key in `package.json`.

A file takes the highest tier among the rules that match it, or `defaultTier` when none does. The pull request takes the highest tier among its files, raised by these signals:

| Signal                | Tier     | When                                                                         |
| --------------------- | -------- | ---------------------------------------------------------------------------- |
| `truncated-file-list` | critical | GitHub lists at most 3000 files, so the rest could not be inspected          |
| `unreadable-diff`     | high     | GitHub did not return the diff of a file that a content rule inspects        |
| `large-change`        | high     | 1500 or more lines changed outside low-tier files                            |
| `external-author`     | high     | Opened from a fork, or by a user who is not an owner, member or collaborator |

Anything the classifier cannot inspect raises the tier rather than lowering it.

## Running it locally

No install needed: the scripts use Node's native TypeScript support and no dependencies.

```sh
node scripts/risk-tier/index.ts diff                     # this branch against origin/main
node scripts/risk-tier/index.ts diff <sha>^!             # one commit
node scripts/risk-tier/index.ts pr 12345                 # a pull request (needs GITHUB_TOKEN)
node scripts/risk-tier/index.ts backtest --since 2026-09-01 [--list]
node --test 'scripts/risk-tier/*.test.ts'
```

Before changing `config.ts`, run `backtest` before and after: it classifies every commit on the current branch (squash merges, so one per pull request) and shows the share of each tier and the rules that decided it. Keep `critical` narrow, or it stops meaning anything.

## Security of the workflow

[`pr-risk-tier.yml`](../../.github/workflows/pr-risk-tier.yml) runs on `pull_request_target`, which has a write token even for pull requests from forks. It checks out the default branch only and reads the pull request through the GitHub API, as data. Never make it check out, install or run code from the pull request, and keep this folder free of dependencies so that nothing is installed in that job.

Since 2026-12-02, GitHub blocks `pull_request_target` in public repositories unless an Actions policy allows it. A repository admin allows this workflow only:

```sh
gh api --method POST -H "X-GitHub-Api-Version: 2026-03-10" /repos/opencollective/opencollective-api/actions/policies --input - <<'EOF'
{
  "name": "Allow pull_request_target for the PR risk tier",
  "enforcement": "active",
  "conditions": { "workflow_path": { "include": [".github/workflows/pr-risk-tier.yml"], "exclude": [] } },
  "rules": [{ "type": "restrict_action_events", "parameters": { "allowed_events": ["pull_request_target"] } }]
}
EOF
```

`.github/**` and this folder are in the critical tier: a change to them changes how every other pull request is checked.
