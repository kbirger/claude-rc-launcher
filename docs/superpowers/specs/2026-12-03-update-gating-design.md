# Update gating from release notes: design

Size: small change.

## Intent

Every update from the web UI goes through the Updates page. Some releases need manual steps. The page must put those steps in front of the user before the update starts.

## Goals

- The update notice on other pages has one button, `View updates`. It opens the Updates page and starts nothing.
- A pending update with a breaking change shows the release notes. Its button stays disabled until the user ticks `I read the steps`.
- A pending update with a manual update shows the steps. Its button stays locked, with no override.

Not goals: a lock in the CLI or in the hub update routes, and markers on releases that are already published.

## Approaches

1. The server reads the markers and returns two flags with the release notes. The web UI reacts to the flags. A later CLI warning can use the same flags. This approach is the chosen one.
2. The web UI searches the note text. It needs no server change, but a CLI warning needs the same logic again.

## Commit footers and release notes

- `CLAUDE.md` requires a `BREAKING CHANGE:` footer on each breaking commit. The footer says what broke and lists the steps.
- `CLAUDE.md` requires a `MANUAL-UPDATE:` footer, with the steps, when the UI must not run the update.
- `cliff.toml` matches the `MANUAL-UPDATE` footer name in any letter case.
- A squash merge must keep these footers in the squash commit message. The default list of commit messages is enough.
- `cliff.toml` ends the footer text at the next commit in that list.
- `docs/development.md` describes both footers.
- `cliff.toml` writes the footer text under `### Breaking changes` and `### Manual update`.
- `cliff.toml` must keep a marked commit that has a skipped type, for example `chore`.
- A `!` without a footer still counts as breaking. The section then shows the commit subject.

## Targets

Added after the first build. `MANUAL-UPDATE-HUB` and `MANUAL-UPDATE-NODE` lock only the hub or only the nodes. Their headings are `### Manual update (hub)` and `### Manual update (node)`, and the server flags are `manualHub` and `manualNode`.

## Server

`/api/release-notes` also returns `breaking` and `manual`. A flag is true only if a release in the range has the matching heading line. Words in a commit subject do not count. A heading that a maintainer types into a GitHub release also counts.

## Web UI

- Each pending update checks its own range. The hub range goes from the hub version to the latest release. A node range goes from the node version to the hub version. If the client is older than the service, the range starts at the client version.
- The hub and the nodes are one list. Each machine has its name and badge, then its versions and one button, with the original button style.
- Each update is one row with a badge and one button. Changed after the first screenshots: the steps are in a dialog, not on the page.
- The dialog shows only the two step sections of each release, and links the full notes. The server sends them as `breakingSteps` and `manualSteps`.
- `manual` wins over `breaking`. The locked dialog has no update button and no fixed command: the steps carry every command.
- While the notes load, the button is disabled.
- If the notes are incomplete or cannot be loaded, the dialog needs a tick. A flag that the server did find still applies.
- Long steps must be scrolled to the end before the tick works.
- `Update all nodes` works only if no node is flagged. The page names the node that blocks it.
- The tick is not saved. Closing the dialog, a new target or new notes clear it.
- The `Update` button on the Nodes page becomes a link to the Updates page.
- The `?start=` parameter and the automatic start are removed.

## Constraints

- The running hub does the check. The protection starts after the user installs the release that contains it.
- `docs/updates.md` and `docs/web-ui.md` describe the new behavior.

## Left to the builder

Component layout, the exact text of messages, and the structure of the tests.
