# PR Link

A plugin for [bb](https://getbb.app) 0.51 and later. When a pull request is mentioned in chat, a PR action appears in the thread header and opens it where it lives:

- **Delta** for shop/world (PR 2,000,000 and up), any PR mentioned by a `delta.shopify.io` URL, and shorthand or BYOR links for `shopify-playground` repos in messages sent from 2026-12-09 UTC, when that organization moved to Delta (`shopify-playground/bb-marketplace` from 2026-12-07): `https://delta.shopify.io/<owner>/<repo>/pull/<n>`. Delta's PR router then sends you to whichever review site you prefer.
- **GitHub** for everything else: `https://github.com/<owner>/<repo>/pull/<n>`.

One PR opens directly. For several, **PRs (n)** opens a menu below the header, most recently mentioned first. In compact layouts and narrow split panes, bb moves the action into **Thread actions**. At bb's compact width (767px and below) and when the header can't anchor the menu, it opens centered instead. A row opens through bb, so it follows the setting that opens links in the in-app Browser.

It matches BYOR, GitHub, Delta and Graphite PR URLs and `owner/repo#123`, in user and agent messages. Issues (including shorthand for an `issues` or `issues-*` repo), file links such as `src/app.tsx#12`, heading anchors such as `docs/setup#2-install`, tool output and placeholders such as `owner/repo#123` are ignored. A PR linked by both a `github.com` URL and a `delta.shopify.io` URL shows once for each host.

It reads the last 100 turns when a thread first shows, then pages back to 500, then reads the last 100 on each refresh: when a turn starts or ends, every 30 seconds while a turn runs, when an open idle thread updates, and when bb reconnects. When those 100 turns are the whole thread, a mention that was edited or deleted goes away. A failed read retries twice, and starts again the next time the thread list updates.

## Develop

```sh
NPM_CONFIG_USERCONFIG=/dev/null npm install --registry=https://registry.npmjs.org --include=dev
npm test
npm run typecheck
bb plugin types --check
bb plugin build
bb plugin install . --yes
```
