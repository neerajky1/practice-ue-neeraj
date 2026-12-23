# Author utility

A local web app for AEM author: JSON-LD, meta tags, page path (move/rename), bulk publish and
unpublish, page/stage/sitemap checks, and a Claude panel that prepares changes. It runs on your
machine only and is never deployed. It talks to AEM author with your developer token. It never
calls Cloud Manager, pipelines or Git.

## What you need

1. **AEM token**: `AEM_LOCAL_TOKEN=...` in the repo's `.env` (AEM Developer Console >
   Integrations > Local token). It expires after 24 hours. Put in a new one and press **Reload token**.
2. **Claude** (only for the Ask Claude tab): sign in with `ant auth login` on this machine, or set
   `ANTHROPIC_API_KEY=...` in `.env` (Claude Console > API keys). A claude.ai subscription does not
   give API access. Without it, every other tab still works.
3. Optional: `STAGE_USER` / `STAGE_PASS` in `.env`, for the stage and sitemap checks.

## Run

```
cd tools/author-utility
npm install
npm start
```

Open http://localhost:4600 and press **Start session**.

## How a change works

1. **Preview**: each tab builds a plan showing every page with its current value, its new value and
   the checks (errors block the page, warnings are shown). Nothing is saved yet.
2. **Apply**: the popup offers **Download current state first**, a package of those pages as they are
   now. Then each page runs in turn, and every step is shown live in the popup:
   - the page is read again; if it changed since the preview, that page is skipped;
   - backup: the full page copy goes to `tools/author-utility/backups/<session>/` on this
     computer; the small change record (old and new values) goes to DAM
     `/content/dam/dtin-tm-website-eds/auto-test/<session>/`; if either fails, nothing is changed;
   - the change is saved and read back. If author still shows the old value after about 20
     seconds, the change is marked `unconfirmed`.
3. **Report**: at the end, a table of every page with what changed (old → new), the result and the
   change number, plus two buttons:
   - **Everything is good and correct: download the package**: builds one package of every changed
     page, saves it on this computer, offers the download, and deletes it from AEM again. Then close
     the session.
   - **Something is wrong: undo these changes**: undoes them, newest first, with live progress.
4. **Undo** of a single change is in **Changes & backups**. Undo is refused when the page was edited
   again since the change.

DAM holds only `journal.json` and the small change records. Packages and full page copies stay
on this computer.

## Rules built in

- **JSON-LD**: a page keeps one object, `{"@context":"https://schema.org","@graph":[...]}`.
  New schemas are merged into it, and nothing is ever removed:
  - A schema with the same `@id`, or the only schema of the same `@type`, is updated property by
    property. Properties you don't give keep their current values.
  - Any other schema is added.
  - When two schemas of the same type exist, it stops and asks for the `@id`.
  - Invalid JSON on the page stops the change, so the page's JSON-LD is never overwritten.
  - The preview warns when an update would change a schema's `@type`.
  - Validation blocks stage, author and aem.page addresses, duplicate `@id`s and empty FAQs.
- **Schemas in one go**: tick any of FAQ, Breadcrumb, WebPage and Any other schema; one preview
  adds or updates all of them. A page without JSON-LD gets a new `@graph`.
  - Breadcrumb: built from the site URL like the site breadcrumb (with the breadcrumb-vanity
    placeholder). Every parent is checked on stage and left out when it is 404, a redirect,
    noindex, canonical to another URL or an empty group page; the report lists what was left out.
    Existing breadcrumbs are checked the same way, and the report warns when the page is itself
    noindex or also shows the site breadcrumb (two BreadcrumbLists).
  - WebPage: url, name and description from the page, only where the schema has none (a value
    already there is never replaced, an empty one never written); AboutPage, ContactPage... keep
    their type.
  - An existing breadcrumb is kept; the report shows the one built from the URL. A page has one
    breadcrumb and one FAQ: an existing one under another @id is updated, never doubled.
  - Page URL: from the author path if stage serves it, else the URL the page's JSON-LD already
    uses (pages with a shorter site URL, e.g. organisation/about-us = /en-in/about-us).
  - Any other schema: paste JSON or pick a template (Organization, WebSite, Article, Product,
    Video, Event, AutoDealer, ItemList). `REPLACE_ME` values block the save until filled.
- **Publish**: tick the box in the Apply dialog, or press **Publish these pages now** in the
  report after checking.
- **FAQ from the page**: reads the questions and answers authored in accordion blocks
  (`accordion-item`, `accordion-item-subtitle`, `accordion-v2-item`). Untick blocks that are not
  FAQs. For example, the Aeris price page has an accordion about charging options.
- **Templates for many pages**: one schema with `{{url}}`, `{{title}}`, `{{description}}` and
  `{{sitePath}}`, filled for each page.
- **Meta**: `jcr:title` and `jcr:description`, for one page or many. For many pages, upload an Excel
  (.xlsx), CSV or PDF file with the columns page path, title, description (download the sample on
  the tab). An empty cell keeps the current value. The rows read from the file are shown for
  checking before Preview, and rows that still hold the sample text `EXAMPLE:` are skipped.
- **Page path**:
  - the page is unpublished at the old address, moved, and republished at the new one if it was
    live;
  - the preview lists the pages that link to it. AEM rewrites those links, so republish those
    pages afterwards;
  - add the redirect to the redirect sheet.
- **Unpublish** warns when the page has published child pages.
- **Claude** opens as a side panel on every tab (✦ Ask Claude) and sees the tab and the pages typed
  on it. It can read pages and create plans. It has no tool that saves; only your Apply does.

## Not covered

- Removing a schema or a single property from JSON-LD (deliberately left out). Do it in Universal
  Editor.
- The H1 is shown, but it cannot be edited here.
- Deleting pages.

## Files

`server.mjs` (local server, 127.0.0.1 only), `lib/aem.mjs` (all AEM calls), `lib/jsonld.mjs`
(merge and validation), `lib/ops.mjs` (preview, apply, undo, packages), `lib/journal.mjs` (backups),
`lib/claude.mjs` (Claude tools), `public/` (the UI).
