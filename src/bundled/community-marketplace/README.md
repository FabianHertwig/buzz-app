# Community Marketplace

Browse open Buzz plugins from public Git repositories and add them to Buzz.

## Getting started

1. Open **Plugins → Manage plugins → Marketplace** in the left sidebar.
2. Search or filter by category. Choose a plugin to see what it does, what it can access, and who made it.
3. Choose **Add to Buzz** and review the access Buzz shows you. Plugins marked **Verified by Buzz** have been checked; the rest are not reviewed.

---

The listing comes from the public index at `raw.githubusercontent.com/block/buzz-plugins/index`. If it can't be reached, the marketplace shows a snapshot that ships with Buzz and says so. **Add** on the page checks a public GitHub repository for a built manifest and plugin before you ask for it to be listed for everyone, and explains how to submit a plugin to this community's store.

A community can keep its own store. **From this community** lists the plugins in it, and anyone in the community can add one.

To put a plugin in the store, add it to Buzz from its folder and try it. Then, in **Settings → Plugins**, open the plugin's menu and choose **Submit to community store**. That sends the version you have installed to the community's owner. They see it under **Waiting for approval**, where they can read what it asks for and choose **Approve** or **Decline**. Once approved it is in the store for everyone; you can withdraw a submission until then.

The store is a git repository named `plugin-store` on the community's relay, with one folder for each plugin. A relay that keeps the store itself signs its announcement; elsewhere the store is the repository of that name kept by the community's owner. A submission is a branch in that repository, and approving it replaces only that plugin's folder on the main branch.

The plugin may connect only to `api.github.com` and `raw.githubusercontent.com`. It runs nothing on your computer and reads none of your files.
