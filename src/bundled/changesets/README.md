# Changesets

Shows the files a local agent changed during its reply, with a diff for each.

## Getting started

1. In the desktop app, open a chat with a local agent and a project folder.
2. After the agent replies, look for the changed files and line counts in the card below its last message.
3. Choose a file to open its diff beside the chat.

### How Changesets tracks files

Before and after each turn, the plugin snapshots every project folder that is a Git repository: it adds the working tree to a temporary index and writes the tree. Your branch, index, and working files are untouched, but the snapshot objects are stored in the repository's object store. Run `git gc` to prune them once they are unreferenced. Snapshots take in at most 1,000 changed files, and leave out files over 5 MB.

Snapshots include untracked files that Git does not ignore, so a secret in an unignored file is copied into the object store. Keep secrets in `.gitignore`; a file added to `.gitignore` is left out of later snapshots, but copies already stored remain until `git gc`.

The first snapshot is taken when Buzz sees the turn begin, which can be slightly after the agent starts. Edits made in that gap are missing, and the card says so when the snapshot was slow. Worktrees the agent creates during a turn are included, measured from the commit they were created at.

If another local agent works in the same folder during a turn, the card says some changes may not be that turn's. Agents on other computers and remote agents are not tracked. The most recent 300 turns are kept in this browser profile's local storage.
