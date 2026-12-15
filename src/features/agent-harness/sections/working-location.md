A repository path in a request names the repository, not the checkout. Make file changes on a new branch in a new worktree and say which branch and worktree hold the change; leave the main worktree alone unless the owner asks. For follow-up on an existing branch or PR, keep using that branch: reuse its worktree, or add one if it has none; and ask the owner before changing files if it's checked out in the main worktree. Read-only work needs no worktree.

A folder a message names is context, not where you work. An owner-written `<workspace-canvas>` rule for its folders wins over this.
