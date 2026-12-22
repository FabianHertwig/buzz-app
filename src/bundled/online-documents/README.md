# Online documents

Opens links to Google Docs, Sheets, Slides and Drive files, Microsoft 365 documents (SharePoint and OneDrive), and Markdown files on GitHub in Buzz's browser view beside the conversation.

## How it works

- **Read-only first.** Google Docs, Sheets and Slides links and SharePoint `Doc.aspx` / `doc2.aspx` / `WopiFrame.aspx` links open the service's read-only view first, keeping your place when you switch channels. Choose **Edit** to switch to the link as shared, or **View** to switch back (reloading the read-only view fresh once you have edited). Opening another document starts read-only again.
- **GitHub Markdown files.** All forms of GitHub Markdown links (`blob` links with or without heading or line anchors, `/raw/` links on `github.com`, and `raw.githubusercontent.com` links) open on GitHub's rendered blob page, where GitHub's own edit button lets you edit if you have access. Raw links drop raw query tokens, and private Markdown files use your GitHub sign-in in the browser panel rather than the `gh` CLI. Non-Markdown files stay with the GitHub plugin's file viewer. Turn off **Settings → Plugins → GitHub → Links → Open GitHub links in Buzz** to leave GitHub Markdown links to your default browser while keeping Google and Microsoft links in Buzz.
- **Open in browser** opens the original shared link in your default browser. A modified click (⌘-click / Ctrl-click) on the link in chat also opens your browser. Turn on **Settings → Appearance → Open links in your browser** to open all matched links in your default browser instead.
- **Replaceable default.** Google and Microsoft links are claimed at order 50, so a dedicated plugin (default order 0) automatically takes precedence. GitHub Markdown links are claimed at order -1 so they open consistently here ahead of the bundled GitHub plugin's generic file viewer (order 0), while still yielding to a specialised plugin (order -10).

## Limits

- **Follows Buzz's browser view.** The panel registers only on platforms where Buzz provides its embedded browser view (today, the macOS desktop app). Elsewhere, links open in your default browser as usual.
- **Saved sign-ins.** Sign in once per service in the panel; where the platform supports persistent website storage, Buzz keeps your session under separate stores (`buzz.online-documents.google`, `buzz.online-documents.microsoft`, and `buzz.online-documents.github`) until you sign out in the page.
- **Browser view limits.** Downloads and file uploads are not supported in the embedded view; links that open a new window open in your default browser, and **Open in browser** opens the shared link directly. Links over 2,048 bytes, folders, Google `/copy` links, and direct download/export links stay with your default browser.
