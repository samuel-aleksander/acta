import type { Vault } from "./vault.ts";

/** Projects + Tasks, with task keys that follow TaskNotes conventions. */
export async function seedStarter(vault: Vault): Promise<void> {
  if (vault.listDatabases().length > 0) return;
  await vault.createDatabase(
    {
      name: "Projects",
      id: "projects",
      icon: "📁",
      template: "## Goal\n\n\n## Notes\n\n",
      properties: {
        status: {
          name: "Status",
          type: "status",
          options: [
            { value: "planned", label: "Planned", color: "gray" },
            { value: "active", label: "Active", color: "blue" },
            { value: "paused", label: "Paused", color: "yellow" },
            { value: "done", label: "Done", color: "green" },
          ],
        },
        area: { name: "Area", type: "select", options: [] },
        deadline: { name: "Deadline", type: "date" },
      },
      views: [
        { name: "All projects", type: "table" },
        { name: "Board", type: "board", groupBy: "status" },
      ],
    },
    "user",
  );
  await vault.createDatabase(
    {
      name: "Tasks",
      id: "tasks",
      icon: "✅",
      properties: {
        status: {
          name: "Status",
          type: "status",
          options: [
            { value: "open", label: "To do", color: "gray" },
            { value: "in-progress", label: "In progress", color: "blue" },
            { value: "done", label: "Done", color: "green" },
          ],
        },
        projects: { name: "Project", type: "relation", database: "projects", reverse: "Tasks" },
        priority: {
          name: "Priority",
          type: "select",
          options: [
            { value: "high", label: "High", color: "red" },
            { value: "normal", label: "Normal", color: "blue" },
            { value: "low", label: "Low", color: "gray" },
          ],
        },
        due: { name: "Due", type: "date" },
        scheduled: { name: "Scheduled", type: "date" },
        timeEstimate: { name: "Estimate", type: "number", unit: "min" },
        tags: { name: "Tags", type: "multi_select", options: [] },
      },
      views: [
        { name: "Board", type: "board", groupBy: "status" },
        { name: "All tasks", type: "table", sort: [{ property: "due", direction: "asc" }] },
        {
          name: "Open",
          type: "table",
          filter: [{ property: "status", op: "is_not", value: "done" }],
          sort: [{ property: "priority", direction: "asc" }],
        },
      ],
    },
    "user",
  );
}

/** Fictional sample data for trying the app. Never real data. */
export async function seedDemo(vault: Vault): Promise<void> {
  if (vault.listDatabases().length > 0) return;
  await seedStarter(vault);
  const projects: [string, Record<string, unknown>, string][] = [
    ["Website Redesign", { status: "active", area: "Work", deadline: "2027-01-31" }, "## Goal\n\nShip the new marketing site with a clearer story.\n\n## Notes\n\n- Keep the hero short\n- Reuse the illustration set\n"],
    ["Marathon Prep", { status: "active", area: "Health" }, "## Goal\n\nFinish a spring marathon comfortably.\n"],
    ["Home Office", { status: "planned", area: "Home" }, "## Goal\n\nA desk setup that doesn't hurt my back.\n"],
  ];
  for (const [title, properties, body] of projects) await vault.createPage("projects", { title, properties, body }, "user");
  const tasks: [string, Record<string, unknown>, string?][] = [
    ["Write landing page copy", { status: "in-progress", projects: ["Website Redesign"], priority: "high", due: "2026-12-12", timeEstimate: 120, tags: ["writing"] }, "Draft three headline options first.\n\n- [ ] Headline\n- [ ] Features section\n- [ ] Call to action\n"],
    ["Pick a color palette", { status: "done", projects: ["Website Redesign"], priority: "normal", tags: ["design"] }],
    ["Set up analytics", { status: "open", projects: ["Website Redesign"], priority: "low", due: "2026-12-20", timeEstimate: 45 }],
    ["Plan long runs for January", { status: "open", projects: ["Marathon Prep"], priority: "normal", scheduled: "2026-12-14" }],
    ["Buy new running shoes", { status: "open", projects: ["Marathon Prep"], priority: "high", due: "2026-12-10", tags: ["errand"] }],
    ["Measure the desk space", { status: "open", projects: ["Home Office"], priority: "low", timeEstimate: 15 }],
  ];
  for (const [title, properties, body] of tasks) await vault.createPage("tasks", { title, properties, body }, "user");
}
