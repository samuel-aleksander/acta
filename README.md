# Acta

*Agenda* is Latin for "things to be done"; *acta* means "things done."

Acta is a local-first, Notion-style workspace built on plain markdown files. It has databases with typed properties, a page for every row, table and board views, relations between databases, a calendar for time-blocking tasks, and a built-in MCP server so Claude (or any MCP client) can work in it with you.

- **Your data is a folder of `.md` files.** You can open it in Obsidian, edit it in any editor, or read it with scripts.
- **Every change is versioned with git**, and each commit records who made it (you, Claude, or another app).
- **Runs on your machine.** The server only listens on `127.0.0.1`.

## Quick start

```bash
npm install
npm run demo      # fictional sample data in ./.demo-vault (git-ignored)
```

Open http://localhost:5173.

To use your real vault:

```bash
npm run dev       # uses ~/Documents/Acta by default; created with Projects + Tasks if empty
```

To put the vault somewhere else, copy `acta.config.example.json` to `acta.config.json` (git-ignored) and set `vaultPath`, or set `ACTA_VAULT=/path/to/vault`.

### Desktop app (macOS)

```bash
scripts/make-desktop-app.sh   # creates ~/Desktop/Acta.app
```

Double-clicking Acta.app opens http://localhost:4317 in your browser. If Acta isn't running yet, it starts it first (`npm start`, logging to `~/Library/Logs/Acta.log`). Drag it to the Dock or Applications if you like. It points at this checkout, so run the script again if you move the repo.

## How data is stored

```
Acta/                        ← your vault (its own git repo, keep it private)
  projects/
    _database.yaml           ← schema: properties, options, colors, views
    Website Redesign.md
  tasks/
    _database.yaml
    Write landing copy.md
  .trash/                    ← deleted pages land here
```

A page is a markdown file. Its properties live in the frontmatter, and the page content comes after it:

```markdown
---
id: mx6mud4p-z7fwgr
status: in-progress
projects:
  - "[[Website Redesign]]"
due: 2026-12-12
dateCreated: 2026-12-02T13:23:12
dateModified: 2026-12-02T13:23:29
---

Draft three headline options first.
```

- **The file name is the page title.** Renaming a page renames the file and updates every `[[link]]` to it.
- **Relations are stored on one side only**, as `[[links]]`. The reverse side (e.g. a project's *Tasks*) is computed.
- **Property types:** text, number, select, multi-select, status, date, checkbox, URL, relation, color, time blocks.
- **Task keys follow [TaskNotes](https://github.com/callumalpass/tasknotes) conventions** (`status`, `projects`, `due`, `scheduled`, `timeEstimate`, `tags`), so its Obsidian plugin can read the same files.
- **Files edited outside Acta** (Obsidian, VS Code, git pull) are picked up live.

## Pages

Not everything is a task. Use **＋** next to **Pages** in the sidebar to make a free-standing page (notes, docs, a reading list), and the **＋** on a page to add a page inside it. They show as a tree in the sidebar.

Type **/page** in the text of any page (a page, a task, a project) to make a page inside it: it gets a link where you typed and opens right away. Pages inside a task or project are listed on that page under **Sub-pages**. `[[Title]]` links in page text are clickable.

Pages are stored in `pages/` (created the first time you add one) and nest through their `parent` link:

```markdown
---
id: mx8dc0md-529yxz
parent:
  - "[[Reading notes]]"
---
```

The folder is a database like any other (`kind: pages` in its `_database.yaml`), so pages can have properties too. A page's parent can be any page (another page, a task, a project), and a task's Parent can be a page. Claude creates them with `create_page` and database `pages`.

Page text is plain markdown. What markdown can't express is saved in forms Obsidian also shows or hides:

- Callouts are Obsidian callouts (`> [!tip]`).
- Underline and text or highlight colours are inline HTML: `<u>…</u>`, `<span style="color: red; background-color: yellow">…</span>`.
- Toggles, and blocks with a colour, an alignment, an image width or blocks indented under them, sit between two HTML comments. The first block inside is the block itself, the rest are inside it:

  ```markdown
  <!-- toggle -->
  ## A toggle heading (a plain line makes a toggle list item)

  What's inside the toggle.

  <!-- /toggle -->

  <!-- block {"textAlignment":"center"} -->
  A centred paragraph.
  <!-- /block -->
  ```

- An empty line between blocks is a paragraph holding only `&nbsp;`.

## Layers

Projects can have layers in between, e.g. **Job Applications → Acme → "Prepare for the technical interview"**:

1. Create a database for the layer (e.g. Companies) and set **Part of: Job search** (in the New database form, or at the top of the database). Every page in it now belongs to Job search; nothing to fill in per page. Each company gets its own page and properties (stage, role, notes), plus a list of its tasks.
2. Set a task's **Parent** to the company. Parent links to pages in *any* database, so a task can sit directly under a project, under a company, or even under another task (a sub-task).

A page's own Parent wins over its database's "Part of", so a database shared across projects still works. Acta follows the chain (task → company → the company's database's project) up to the first page with a color. The task gets that project's color on the calendar, shows as "Acme · Job Applications", and is included when you filter by the project or by Acme. You can add as many layers as you need.

## Calendar

The Calendar screen is for time-blocking tasks:
- Drag a task from the "To schedule" list onto the week, or select an empty slot and pick a task.
- Drag or resize a block to change it.
- Each block takes the **color of its project**. A new project gets the least-used color, and you can change it from the project's Color property.
- Filter by project to see just that project's tasks and time.

Time blocks are stored on the task itself, in local time:

```yaml
timeBlocks:
  - id: mx6nz3vp-f0ymn4
    start: 2026-12-04T14:15
    end: 2026-12-04T15:00
```

**Repeating blocks:** click a block and choose **Repeat** (daily, weekdays, weekly, every 2 weeks, monthly). When you drag or delete one occurrence, Acta asks whether you mean **only this event** or **all events** (deleting also offers "this and following"). One-off changes are saved per date on the block:

```yaml
timeBlocks:
  - id: mx6nz3vp-f0ymn4
    start: 2026-12-07T22:00
    end: 2026-12-07T23:00
    repeat: FREQ=WEEKLY;BYDAY=MO
    exceptions:
      - date: 2026-12-14          # this Monday only: 21:00 instead of 22:00
        start: 2026-12-14T21:00
        end: 2026-12-14T22:00
      - date: 2026-12-21
        skip: true                # skipped
```

In Google Calendar each occurrence is its own event, kept up to date from 60 days back to 180 days ahead. Moving or deleting one there changes only that date in Acta.

A dropped task gets the length of its estimate (a number property with unit `min`), or 1 hour. Tasks whose status is the last status option (e.g. Done) leave the "To schedule" list.

For a vault created before the calendar existed, open Calendar and click **Turn on calendar**. This adds a Time blocks property to Tasks and a Color to Projects, and gives each project a different color.

## Google Calendar sync

Acta mirrors your time blocks into Google Calendar, two ways:

- **Each project gets its own Google calendar** ("Acta · Job search"). Tasks without a project go into a calendar called "Acta". Every time block becomes an event. Google doesn't let Acta set calendar colors with its narrow access, so pick them yourself in Google Calendar; Acta won't overwrite them.
- **Changes in Acta reach Google within a few seconds.** Moving or deleting an event in Google (on the web or your phone) updates the task in Acta within a minute, and right away when you open the Calendar screen.
- **Acta decides titles and projects; Google can change times.** Events you create directly in an Acta calendar are ignored for now.
- **Your own Google calendars show up in Acta, read-only.** Pick which ones under **Calendars** on the Calendar screen (by default, the ones you show in Google). Their events are fetched for the range on screen, kept in memory for a minute, and never written to your vault.
- **Access:** Acta can change only the calendars it created (`calendar.app.created`). To show your other calendars it can also read your events and your list of calendars (`calendar.events.readonly`, `calendar.calendarlist.readonly`). Google lets you untick those two when you sign in; Acta then just doesn't show your calendars. The sign-in token is stored in the macOS Keychain.

**One-time setup** (about 5 minutes, in [Google Cloud Console](https://console.cloud.google.com/)):

1. Create a project named `Acta` and enable the **Google Calendar API**.
2. Under **Google Auth Platform**, fill in the app name `Acta` (audience: External). Under **Data access**, add the scopes `https://www.googleapis.com/auth/calendar.app.created`, `https://www.googleapis.com/auth/calendar.events.readonly` and `https://www.googleapis.com/auth/calendar.calendarlist.readonly`. Add an app home page and privacy policy link under **Branding** (Google requires them to publish), then **Publish app** so it's "In production". In "Testing" mode, Google signs you out every 7 days.
3. Under **Clients**, create a **Desktop app** client and download its JSON.
4. Save the JSON as `~/Library/Application Support/Acta/google-client.json`, or set `ACTA_GOOGLE_CLIENT`. It's outside the repo, so it never gets committed.
5. In Acta, open **Calendar** and click **Connect Google Calendar**. Google warns that the app isn't verified: choose Advanced → Go to Acta.

Sync state lives in `~/Library/Application Support/Acta/`. Disconnecting stops the sync and leaves the Acta calendars in Google.

## Connect Claude (MCP)

While Acta is running, the MCP endpoint is `http://localhost:4317/mcp`.

**Claude Code:**

```bash
claude mcp add --transport http acta http://localhost:4317/mcp
```

**Claude desktop app** (stdio). Add this to `claude_desktop_config.json`, replacing the path:

```json
{
  "mcpServers": {
    "acta": {
      "command": "/absolute/path/to/acta/node_modules/.bin/tsx",
      "args": ["/absolute/path/to/acta/server/mcp-stdio.ts"]
    }
  }
}
```

The stdio bridge forwards everything to the running server, so only one process ever writes your files.

**Tools:** `list_databases`, `create_database`, `update_database`, `add_property`, `update_property`, `remove_property`, `set_views`, `query_pages`, `get_page`, `create_page`, `update_page`, `delete_page`, `search_pages`, `recent_changes`, and for the calendar `get_calendar`, `get_backlog`, `schedule_task`, `move_time_block`, `remove_time_block`, `set_block_repeat`, `setup_calendar`, and `sync_google_calendar`.

**Safety:**
- Deletes go to `.trash/`.
- Changing a property's type or key, or removing a property, first returns a dry run and needs `confirm: true`.
- Every Claude change is its own git commit, authored "Claude (via Acta)".

## Project layout

| Path | What |
|---|---|
| `core/` | The vault: schema, markdown/frontmatter, queries, git versioning. The only code that touches files |
| `server/` | Express server: JSON API for the UI, MCP endpoint, stdio bridge |
| `web/` | React UI (Vite): sidebar, table and board views, page editor (BlockNote) |

```bash
npm test          # core tests (uses a temp vault)
npm run typecheck
npm start         # production build served by the API server on :4317
```

## Roadmap

1. ~~Databases, pages, relations, table/board views, MCP~~ (phase 1)
2. ~~Calendar view: drag tasks into time blocks, colored by project~~ (phase 2)
3. ~~Two-way Google Calendar sync~~ (phase 3)
4. Time metrics per project and task
5. Phone access (same server on an always-on machine, over Tailscale)
6. Github vault for backup + encryption
