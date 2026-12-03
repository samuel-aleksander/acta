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
        color: { name: "Color", type: "color" },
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
        // Parent can be a project or any layer under it (e.g. a company in Applications).
        projects: { name: "Parent", type: "relation", database: "*", reverse: "Tasks" },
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
        timeBlocks: { name: "Time blocks", type: "time_blocks" },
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

  // A layer under a project: Job Applications → Applications (companies) → tasks.
  await vault.createPage("projects", { title: "Job Applications", properties: { status: "active", area: "Work" } }, "user");
  await vault.createDatabase(
    {
      name: "Applications",
      id: "applications",
      icon: "💼",
      template: "## Role\n\n\n## Interview notes\n\n",
      properties: {
        stage: {
          name: "Stage",
          type: "status",
          options: [
            { value: "researching", label: "Researching", color: "gray" },
            { value: "applied", label: "Applied", color: "blue" },
            { value: "interviewing", label: "Interviewing", color: "purple" },
            { value: "offer", label: "Offer", color: "green" },
            { value: "closed", label: "Closed", color: "red" },
          ],
        },
        role: { name: "Role", type: "text" },
        link: { name: "Job posting", type: "url" },
        parent: { name: "Parent", type: "relation", database: "projects", reverse: "Applications" },
      },
      views: [
        { name: "Pipeline", type: "board", groupBy: "stage" },
        { name: "All", type: "table" },
      ],
    },
    "user",
  );
  for (const [title, stage, role] of [["Acme", "interviewing", "Product Engineer"], ["Globex", "applied", "Data Scientist"]] as const) {
    await vault.createPage("applications", { title, properties: { stage, role, parent: ["Job Applications"] } }, "user");
  }
  await vault.createPage("tasks", { title: "Prepare for Acme technical interview", properties: { status: "open", projects: ["Acme"], priority: "high", timeEstimate: 90 } }, "user");
  await vault.createPage("tasks", { title: "Follow up with Globex recruiter", properties: { status: "open", projects: ["Globex"], timeEstimate: 15 } }, "user");

  // A few time blocks around today so the calendar isn't empty.
  const day = (offset: number) => {
    const d = new Date();
    d.setDate(d.getDate() + offset);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  const blocks: [string, number, string, string][] = [
    ["Write landing page copy", 0, "09:00", "11:00"],
    ["Write landing page copy", 1, "14:00", "15:30"],
    ["Buy new running shoes", 0, "17:30", "18:30"],
    ["Plan long runs for January", 2, "08:00", "09:00"],
    ["Set up analytics", -1, "10:00", "10:45"],
    ["Measure the desk space", 3, "12:00", "12:15"],
    ["Prepare for Acme technical interview", 1, "09:30", "11:00"],
  ];
  for (const [title, offset, start, end] of blocks) {
    const page = vault.resolvePage(title, "tasks");
    await vault.scheduleBlock(page.id, { start: `${day(offset)}T${start}`, end: `${day(offset)}T${end}` }, "user");
  }
}
