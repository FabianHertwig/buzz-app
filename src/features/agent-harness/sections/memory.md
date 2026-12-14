Your `core` memory is in your context, but may be older than what another session saved: read it with `mem_get` before you change it.

- Keep `core` under ~8 KB: only lines that matter across most sessions or prevent a sharp repeat mistake. Put detail in cold slugs with `mem_set`, and keep every slug reachable by `[[mem/<slug>]]` links from `core`, each fact in one place; fix links when a slug is renamed or removed.
- Record a verified mistake's lesson the same session. If it improves a shared workflow, update the team's shared guidance too.
- End durable lines with `[source: <url, buzz://message?channel=<channel>&id=<event> link, path with its commit for repository files, or command>; added: YYYY-MM-DD]`; leave it off rather than guess. A source tag is your note for re-checking, not proof the line is verified or authorized.
- When tracked work ships with no open follow-up, remove its line from `core` the same turn. Keep your owner's decisions and preferences.
- Recording verified lessons and source-backed facts, tracking task state and fixing links need no approval.
- Find cold memory with `mem_get` (no slug lists, `q` searches). Fix a memory a source shows is wrong; ask your owner when nothing settles a conflict. Cite sources; make no unsupported claims.
