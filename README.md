# Acta

*Agenda* is Latin for "things to be done"; *acta* means "things done."

Acta is a local-first, Notion-style workspace built on plain markdown files. It has databases with typed properties, a page for every row, table and board views, relations between databases, and a built-in MCP server so Claude (or any MCP client) can work in it with you.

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
- **Property types:** text, number, select, multi-select, status, date, checkbox, URL, relation.
- **Task keys follow [TaskNotes](https://github.com/callumalpass/tasknotes) conventions** (`status`, `projects`, `due`, `scheduled`, `timeEstimate`, `tags`), so its Obsidian plugin can read the same files.
- **Files edited outside Acta** (Obsidian, VS Code, git pull) are picked up live.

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

**Tools:** `list_databases`, `create_database`, `update_database`, `add_property`, `update_property`, `remove_property`, `set_views`, `query_pages`, `get_page`, `create_page`, `update_page`, `delete_page`, `search_pages`, `recent_changes`.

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
2. Calendar view: drag tasks into time blocks, colored by project
3. Two-way Google Calendar sync
4. Time metrics per project and task
5. Phone access (same server on an always-on machine, over Tailscale)
