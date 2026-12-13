# Contributing to Veyyon

Thanks for your interest in contributing. Issues and pull requests are open to
everyone; please read this before opening a PR.

## TL;DR

- **Issues are open to everyone.** File bugs, feature requests, and questions
  freely — they are triaged automatically.
- **Every PR needs an issue first, bug fixes included,** so the scope is
  settled before you write the code.
- **Pull requests are open to everyone too.** Open a PR against `main`. It runs
  through CI and an automated review, then a maintainer reviews it.

## Opening a PR

1. Open an issue first, also for a bug fix, and wait for a reply. A PR with no
   issue behind it is sent back for one, however good the code is.
2. Fork the repo (or branch, if you have write access) and make your change.
3. Put a changelog entry under the affected package's `## [Unreleased]`
   section. Leave the repo-root `CHANGELOG.md` alone: it is assembled from every
   package changelog and resynced automatically after your PR merges.
4. Keep the PR description short (what broke, the fix), and make sure
   `bun run check` and the tests pass locally.
5. Open the PR against `main`. Put `Refs #N` in the body, not `Fixes #N`: a
   closing keyword closes the issue on merge, and that is the reporter's call.

## UI changes

If your change affects anything visible (the TUI, the onboarding flow, the
website, a rendered output), embed **After** evidence in the PR description.
Label it with the exact PR head SHA. Use a PNG for a static change, an animated
clip for motion or timing, and both **Off** and **On** PNGs for a setting.
Never commit captures. A pre-change **Before** capture is optional. If comparing,
label both captures and match the surface, size, configuration and state apart
from the intended change. Follow the [verification handbook](docs/handbook/src/foundations/verification.md).
Text-only and internal changes do not need visual evidence.

## What happens to your PR

Every PR runs the full CI suite before a human looks at it:

| Stage | What it does |
| --- | --- |
| **Checks** (`checks.yml`) | Biome lint and format, workspace type check, Rust format and clippy, secret scan, changelog entry, global-state leak check on changed suites, repo script gates |
| **CI** (`ci.yml`) | Native addon builds, Rust + TS test matrix, install-method smoke tests |
| **Site** (`site.yml`) | Builds the website when a PR touches `apps/site/**`, so a blog post or report with bad frontmatter fails here; deploys on merge to `main` |
| **veybot** | The in-repo review bot posts a deeper contextual review |

Findings arrive as inline review comments on the PR. Read all of them from the
API rather than the summary the web UI renders:

```bash
gh api repos/santhreal/veyyon/pulls/<N>/comments --jq '.[].body'
```

Green CI plus the review is the entry point to human review. A maintainer makes
the final call.

Pushing more commits to an open PR re-runs the pipeline; that's expected.

## Finding your way around

Four files, in the order a first change needs them:

| Read | For |
| --- | --- |
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | What the packages are and which one owns the thing you are changing. |
| [`packages/coding-agent/DEVELOPMENT.md`](packages/coding-agent/DEVELOPMENT.md) | The `src/` map: subsystem to directory to the page that documents it. |
| [`docs/README.md`](docs/README.md) | Which documentation tree a page belongs in, and where a new page goes. |
| [`AGENTS.md`](AGENTS.md) | The rules this repository enforces in CI: changelog, tests, class privacy, capture requirements. |

The manual itself is the handbook under [`docs/handbook/`](docs/handbook/). It is the only
user-facing documentation tree: a behavior change updates the page that owns the behavior, in the
same commit. `docs/internal/` is for contributors and is not published.
