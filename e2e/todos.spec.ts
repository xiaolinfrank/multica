import { expect, test, type Page } from "@playwright/test";
import { TestApiClient, type TestTodo } from "./fixtures";
import { createTestApi, loginAsDefault } from "./helpers";

const RUN = `${Date.now().toString(36)}-${process.pid.toString(36)}`;
let sequence = 0;

// `.env` keeps FRONTEND_ORIGIN as an unexpanded shell reference, so Playwright's
// configured baseURL can be unusable when the stack is started outside
// scripts/local-env.sh. Fall back to the managed frontend port in that case.
function resolvedBaseUrl(): string {
  for (const candidate of [process.env.PLAYWRIGHT_BASE_URL, process.env.FRONTEND_ORIGIN]) {
    if (!candidate) continue;
    try {
      return new URL(candidate).origin;
    } catch {
      // Try the next candidate.
    }
  }
  return `http://localhost:${process.env.FRONTEND_PORT || "3000"}`;
}

const BASE_URL = resolvedBaseUrl();

test.use({
  baseURL: BASE_URL,
  viewport: { width: 1440, height: 1000 },
  locale: "en-US",
  timezoneId: "Asia/Shanghai",
  contextOptions: { reducedMotion: "reduce" },
  screenshot: "only-on-failure",
  trace: "retain-on-failure",
});

function nextPrefix(label: string) {
  sequence += 1;
  return `${label} ${RUN}-${sequence}`;
}

function localDay() {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}

function todoRow(page: Page, id: string) {
  return page.locator(`li[data-todo-row="${id}"]`);
}

function waitForTodoCreate(page: Page) {
  return page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === "POST" && url.pathname === "/api/todos" && response.ok();
  });
}

function waitForTodoPatch(page: Page, id: string) {
  return page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === "PATCH" && url.pathname === `/api/todos/${id}` && response.ok();
  });
}

async function setStatusFilter(page: Page, status: "Open" | "Done" | "Cancelled" | "All") {
  await page.getByRole("button", { name: /^(Filter|\d+ filters?)$/ }).first().click();
  const popover = page.locator('[data-slot="popover-content"]').last();
  await expect(popover).toBeVisible();
  await popover.getByRole("button", { name: status, exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(popover).toBeHidden();
}

async function openScopePicker(row: ReturnType<typeof todoRow>) {
  await row.getByRole("button", { name: "Scope / Cockpit", exact: true }).click();
  return row.page().locator('[data-slot="popover-content"]').last();
}

let api: TestApiClient;
let workspaceSlug: string;
let pageErrors: Error[];
let extraMemberId: string | null;
let promotedIssueId: string | null;
let uiTodoIds: string[];

test.beforeEach(async ({ page }) => {
  pageErrors = [];
  extraMemberId = null;
  promotedIssueId = null;
  uiTodoIds = [];
  page.on("pageerror", (error) => pageErrors.push(error));
  await page.context().addCookies([
    { name: "multica-locale", value: "en", url: BASE_URL },
  ]);
  api = await createTestApi();
  workspaceSlug = await loginAsDefault(page);
});

test.afterEach(async () => {
  try {
    if (promotedIssueId) {
      await api.deleteIssue(promotedIssueId).catch(() => undefined);
    }
    for (const id of uiTodoIds) {
      await api.deleteTodo(id).catch(() => undefined);
    }
    if (extraMemberId) {
      await api.removeMember(extraMemberId).catch(() => undefined);
    }
    await api.cleanup();
  } finally {
    expect(pageErrors.map((error) => error.message), "uncaught page errors").toEqual([]);
  }
});

test("quick-create inherits issue ownership from an @ issue mention", async ({ page }) => {
  const prefix = nextPrefix("Protocol review");
  const project = await api.createProject(`${prefix} project`);
  const module = await api.createModule(project.id, `${prefix} module`);
  const day = localDay();
  const dates = { start_date: day, end_date: day };
  const l1 = await api.createCockpitNode({
    code: `${prefix}-L1`,
    name: `${prefix} programme`,
    project_id: project.id,
    ...dates,
  });
  const l2 = await api.createCockpitNode({
    code: `${prefix}-L2`,
    name: `${prefix} stream`,
    parent_id: l1.id,
    project_id: project.id,
    module_id: module.id,
    ...dates,
  });
  const l3 = await api.createCockpitNode({
    code: `${prefix}-L3`,
    name: `${prefix} work item`,
    parent_id: l2.id,
    ...dates,
  });
  const issue = await api.createIssue(`${prefix} issue`, {
    project_id: project.id,
    module_id: module.id,
    work_item_id: l3.id,
  });

  await page.goto(`/${workspaceSlug}/todos`, { waitUntil: "domcontentloaded" });
  const composer = page.getByTestId("todo-quick-create");
  const input = composer.getByRole("textbox");
  await expect(input).toBeVisible();

  await input.fill("Verify protocol with ");
  await input.pressSequentially("@");
  await input.pressSequentially(issue.identifier);

  const mention = page.getByTestId("todo-mention-popover");
  await expect(mention).toBeVisible();
  const issueOption = mention.locator(`[data-mention-option="issue:${issue.id}"]`);
  await expect(issueOption).toBeVisible();

  const createdResponse = waitForTodoCreate(page);
  await issueOption.click();
  await expect(composer.locator(`[data-linked-issue-chip="${issue.id}"]`)).toBeVisible();
  await expect(composer.locator(`[data-linked-scope-chip="${l3.id}"]`)).toBeVisible();

  await input.press("Enter");
  const response = await createdResponse;
  const created = (await response.json()) as TestTodo;
  uiTodoIds.push(created.id);

  expect(created).toMatchObject({
    linked_issue_id: issue.id,
    linked_issue_identifier: issue.identifier,
    project_id: project.id,
    module_id: module.id,
    linked_work_item_id: l3.id,
    linked_cockpit_node_id: l3.id,
    linked_cockpit_node_level: 3,
  });

  const row = todoRow(page, created.id);
  await expect(row).toBeVisible();
  await expect(row.getByRole("link", { name: `Open ${issue.identifier}`, exact: true })).toBeVisible();
  await expect(
    row.getByRole("link", { name: `Open work item ${l3.code} ${l3.name}`, exact: true }),
  ).toBeVisible();

  const listed = await api.listTodos({ linked_issue_id: issue.id });
  expect(listed.total).toBe(1);
  expect(listed.todos[0]).toMatchObject({
    id: created.id,
    linked_issue_id: issue.id,
    project_id: project.id,
    module_id: module.id,
    linked_work_item_id: l3.id,
    linked_cockpit_node_id: l3.id,
  });
});

test("inline editing keeps the unified scope picker aligned and badges navigate by level", async ({ page }) => {
  const prefix = nextPrefix("Inline edit");
  const project = await api.createProject(`${prefix} project`);
  const module = await api.createModule(project.id, `${prefix} module`);
  const day = localDay();
  const dates = { start_date: day, end_date: day };
  const l1 = await api.createCockpitNode({
    code: `${prefix}-L1`,
    name: `${prefix} programme`,
    project_id: project.id,
    ...dates,
  });
  const l2 = await api.createCockpitNode({
    code: `${prefix}-L2`,
    name: `${prefix} stream`,
    parent_id: l1.id,
    project_id: project.id,
    module_id: module.id,
    ...dates,
  });
  const workItem = await api.createCockpitNode({
    code: `${prefix}-L3`,
    name: `${prefix} work item`,
    parent_id: l2.id,
    ...dates,
  });
  const leaf = await api.createCockpitNode({
    code: `${prefix}-L4`,
    name: `${prefix} leaf`,
    parent_id: workItem.id,
    ...dates,
  });
  const todo = await api.createTodo({
    title: `${prefix} editable todo`,
    notes: "Initial notes",
    priority: "low",
    assignee_user_id: "me",
  });
  const moduleScoped = await api.createTodo({
    title: `${prefix} module scoped todo`,
    project_id: project.id,
    module_id: module.id,
    assignee_user_id: "me",
  });

  await page.goto(`/${workspaceSlug}/todos`, { waitUntil: "domcontentloaded" });
  const row = todoRow(page, todo.id);
  await expect(row).toBeVisible();
  await row.getByText(todo.title, { exact: true }).click();
  await expect(row).toHaveAttribute("data-todo-expanded", "true");
  await expect(page.getByRole("dialog")).toBeHidden();

  const editedTitle = `${prefix} edited todo`;
  const notes = "Updated context for the protocol review";
  await row.getByRole("textbox", { name: "Title", exact: true }).fill(editedTitle);
  await row.getByRole("textbox", { name: "Notes", exact: true }).fill(notes);

  await row.getByRole("button", { name: "Priority", exact: true }).click();
  const priorityPopover = page.locator('[data-slot="popover-content"]').last();
  const priorityPatch = waitForTodoPatch(page, todo.id);
  await priorityPopover.locator("[data-picker-item]").filter({ hasText: "High" }).click();
  await priorityPatch;

  const modulePopup = await openScopePicker(row);
  await modulePopup
    .getByRole("textbox", { name: "Search projects, modules, work items, or cockpit categories..." })
    .fill(module.title);
  const modulePatch = waitForTodoPatch(page, todo.id);
  await modulePopup.locator(`[data-scope-module-option="${module.id}"]`).click();
  await modulePatch;

  const afterModule = await api.getTodo(todo.id);
  expect(afterModule).toMatchObject({
    title: editedTitle,
    notes,
    priority: "high",
    project_id: project.id,
    module_id: module.id,
    linked_work_item_id: null,
    linked_cockpit_node_id: l2.id,
    linked_cockpit_node_level: 2,
  });

  await row.getByRole("button", { name: "Done", exact: true }).click();
  await expect(row).toHaveAttribute("data-todo-expanded", "false");
  await expect(row.getByRole("link", { name: `Open module ${module.title}`, exact: true })).toBeVisible();
  await expect(row.getByRole("link", { name: /^Open cockpit category/ })).toHaveCount(0);
  await expect(row.getByRole("link", { name: /^Open project/ })).toHaveCount(0);

  await row.getByText(editedTitle, { exact: true }).click();
  await expect(row).toHaveAttribute("data-todo-expanded", "true");
  const leafPopup = await openScopePicker(row);
  await leafPopup
    .getByRole("textbox", { name: "Search projects, modules, work items, or cockpit categories..." })
    .fill(leaf.name);
  const leafPatch = waitForTodoPatch(page, todo.id);
  await leafPopup.locator(`[data-scope-node-option="${leaf.id}"]`).click();
  await leafPatch;

  const afterLeaf = await api.getTodo(todo.id);
  expect(afterLeaf).toMatchObject({
    project_id: project.id,
    module_id: module.id,
    linked_work_item_id: workItem.id,
    linked_cockpit_node_id: leaf.id,
    linked_cockpit_node_level: 4,
  });

  await row.getByRole("button", { name: "Done", exact: true }).click();
  await expect(row).toHaveAttribute("data-todo-expanded", "false");
  const leafBadge = row.getByRole("link", {
    name: `Open cockpit category ${leaf.code} ${leaf.name}`,
    exact: true,
  });
  await expect(leafBadge).toBeVisible();
  await expect(row.getByRole("link", { name: `Open module ${module.title}`, exact: true })).toHaveCount(0);
  await expect(row.getByRole("link", { name: /^Open work item/ })).toHaveCount(0);

  await page.reload({ waitUntil: "domcontentloaded" });
  const reloaded = todoRow(page, todo.id);
  await expect(reloaded.getByText(editedTitle, { exact: true })).toBeVisible();
  await expect(reloaded.getByText(notes, { exact: true })).toBeVisible();
  await expect(reloaded.getByText("High", { exact: true })).toBeVisible();
  await expect(
    reloaded.getByRole("link", { name: `Open cockpit category ${leaf.code} ${leaf.name}`, exact: true }),
  ).toBeVisible();

  await reloaded
    .getByRole("link", { name: `Open cockpit category ${leaf.code} ${leaf.name}`, exact: true })
    .click();
  await expect(page).toHaveURL(new RegExp(`/${workspaceSlug}/cockpit\\?node=${leaf.id}$`));

  await page.goto(`/${workspaceSlug}/todos`, { waitUntil: "domcontentloaded" });
  const moduleRow = todoRow(page, moduleScoped.id);
  await expect(moduleRow).toBeVisible();
  await moduleRow
    .getByRole("link", { name: `Open module ${module.title}`, exact: true })
    .click();
  await expect(page).toHaveURL(new RegExp(`/${workspaceSlug}/projects/${project.id}\\?`));
  expect(new URL(page.url()).searchParams.get("module")).toBe(module.id);
});

test("completion offers undo, filters can reopen, and private capture stays private", async ({ page }) => {
  const prefix = nextPrefix("Completion");
  const todo = await api.createTodo({
    title: `${prefix} todo`,
    assignee_user_id: "me",
  });

  await page.goto(`/${workspaceSlug}/todos`, { waitUntil: "domcontentloaded" });
  let row = todoRow(page, todo.id);
  await expect(row).toBeVisible();

  await row.getByRole("checkbox", { name: "Mark done", exact: true }).click();
  await expect(page.getByText(`Completed: ${todo.title}`, { exact: true })).toBeVisible();
  const undo = page.getByRole("button", { name: "Undo", exact: true });
  await expect(undo).toBeVisible();
  await undo.click();
  await expect.poll(async () => (await api.getTodo(todo.id)).status).toBe("open");
  await expect(row).toBeVisible();

  await row.getByRole("checkbox", { name: "Mark done", exact: true }).click();
  await expect.poll(async () => (await api.getTodo(todo.id)).status).toBe("done");
  await expect(row).toHaveCount(0);

  await setStatusFilter(page, "Done");
  row = todoRow(page, todo.id);
  await expect(row).toBeVisible();
  await row.getByRole("checkbox", { name: "Reopen", exact: true }).click();
  await expect.poll(async () => (await api.getTodo(todo.id)).status).toBe("open");
  await expect(row).toHaveCount(0);

  await setStatusFilter(page, "Open");
  await expect(todoRow(page, todo.id)).toBeVisible();

  const privateTitle = `${prefix} private note`;
  const composer = page.getByTestId("todo-quick-create");
  await composer.getByRole("textbox").fill(privateTitle);
  const privateToggle = composer.getByRole("button", { name: "Only me", exact: true });
  await privateToggle.click();
  await expect(privateToggle).toHaveAttribute("aria-pressed", "true");

  const createdResponse = waitForTodoCreate(page);
  await composer.getByRole("button", { name: "Add todo", exact: true }).click();
  const created = (await (await createdResponse).json()) as TestTodo;
  uiTodoIds.push(created.id);
  expect(created.visibility).toBe("private");

  const privateRow = todoRow(page, created.id);
  await expect(privateRow).toBeVisible();
  await expect(privateRow.getByText("Private", { exact: true })).toBeVisible();

  const listed = await api.listTodos({ q: privateTitle });
  expect(listed.todos.find((item) => item.id === created.id)?.visibility).toBe("private");
});

test("issue todos inherit scope and comment mentions create or suppress colleague todos", async ({ page }) => {
  const prefix = nextPrefix("Issue todos");
  const project = await api.createProject(`${prefix} project`);
  const module = await api.createModule(project.id, `${prefix} module`);
  const issue = await api.createIssue(`${prefix} issue`, {
    project_id: project.id,
    module_id: module.id,
  });

  const colleagueEmail = `e2e-todos-colleague-${RUN}@multica.ai`;
  const colleague = new TestApiClient();
  const colleagueLogin = await colleague.login(colleagueEmail, "Colleague");
  const colleagueId = colleagueLogin.user.id as string;
  extraMemberId = await api.addMemberByEmail(colleagueEmail);

  await page.goto(`/${workspaceSlug}/issues/${issue.identifier}`, { waitUntil: "domcontentloaded" });
  await expect(page.getByText(issue.title, { exact: true }).first()).toBeVisible();

  const section = page.getByTestId("issue-todos");
  await section.scrollIntoViewIfNeeded();
  const inlineTitle = `${prefix} inline todo`;
  const inlineInput = section.getByRole("textbox", { name: "Add a todo for this issue", exact: true });
  await inlineInput.fill(inlineTitle);
  const inlineResponse = waitForTodoCreate(page);
  await inlineInput.press("Enter");
  const inlineTodo = (await (await inlineResponse).json()) as TestTodo;
  uiTodoIds.push(inlineTodo.id);
  await expect(section.getByText(inlineTitle, { exact: true })).toBeVisible();

  const inherited = await api.listTodos({ linked_issue_id: issue.id });
  expect(inherited.todos.find((item) => item.id === inlineTodo.id)).toMatchObject({
    project_id: project.id,
    module_id: module.id,
  });

  const firstComment = "Please review this";
  const editor = page.locator('[data-mc="comment-composer"] .ProseMirror').first();
  const shell = page.getByTestId("comment-composer-shell");
  if (await shell.isVisible().catch(() => false)) await shell.click();
  await expect(editor).toBeVisible();
  await editor.click({ force: true });
  await editor.pressSequentially(`${firstComment} @`);
  await editor.pressSequentially("Colleague");

  const mentionMenu = page.locator('[data-mc="editor-menu"][data-kind="mention"]');
  await expect(mentionMenu).toBeVisible();
  await mentionMenu.getByRole("button", { name: /Colleague/ }).first().click();

  const chips = page.getByTestId("comment-todo-chips");
  await expect(chips).toBeVisible();
  const chip = chips.locator(`button[data-member-id="${colleagueId}"]`);
  await expect(chip).toHaveAttribute("aria-pressed", "true");

  const firstPost = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === "POST"
      && url.pathname === `/api/issues/${issue.id}/comments`
      && response.ok();
  });
  await editor.press("ControlOrMeta+Enter");
  await firstPost;
  await expect(page.getByText(firstComment, { exact: false }).first()).toBeVisible();

  let colleagueTodos: TestTodo[] = [];
  await expect.poll(async () => {
    const listed = await api.listTodos({ linked_issue_id: issue.id, status: "all" });
    colleagueTodos = listed.todos.filter((item) => item.assignee_user_id === colleagueId);
    return colleagueTodos.length;
  }).toBe(1);
  expect(colleagueTodos[0]).toMatchObject({
    linked_issue_id: issue.id,
    project_id: project.id,
    module_id: module.id,
  });
  expect(colleagueTodos[0]!.source_comment_id).toBeTruthy();
  uiTodoIds.push(colleagueTodos[0]!.id);

  const secondComment = "Second note";
  const editorAgain = page.locator('[data-mc="comment-composer"] .ProseMirror').first();
  await editorAgain.click({ force: true });
  await editorAgain.pressSequentially(`${secondComment} @`);
  await editorAgain.pressSequentially("Colleague");
  await expect(mentionMenu).toBeVisible();
  await mentionMenu.getByRole("button", { name: /Colleague/ }).first().click();

  const suppressedChip = page
    .getByTestId("comment-todo-chips")
    .locator(`button[data-member-id="${colleagueId}"]`);
  await expect(suppressedChip).toHaveAttribute("aria-pressed", "true");
  await suppressedChip.click();
  await expect(suppressedChip).toHaveAttribute("aria-pressed", "false");

  const secondPost = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === "POST"
      && url.pathname === `/api/issues/${issue.id}/comments`
      && response.ok();
  });
  await editorAgain.press("ControlOrMeta+Enter");
  await secondPost;
  await expect(page.getByText(secondComment, { exact: false }).first()).toBeVisible();

  const afterSuppressed = await api.listTodos({ linked_issue_id: issue.id, status: "all" });
  expect(afterSuppressed.todos.filter((item) => item.assignee_user_id === colleagueId)).toHaveLength(1);
});

test("promoting a todo creates a scoped issue and links it back", async ({ page }) => {
  const prefix = nextPrefix("Promotion");
  const project = await api.createProject(`${prefix} project`);
  const module = await api.createModule(project.id, `${prefix} module`);
  const todo = await api.createTodo({
    title: `${prefix} promote me`,
    project_id: project.id,
    module_id: module.id,
    assignee_user_id: "me",
  });

  await page.goto(`/${workspaceSlug}/todos`, { waitUntil: "domcontentloaded" });
  const row = todoRow(page, todo.id);
  await expect(row).toBeVisible();

  await row.hover();
  await row.getByRole("button", { name: "More actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Turn into an issue", exact: true }).click();

  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  const promoteResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === "POST"
      && url.pathname === `/api/todos/${todo.id}/promote`
      && response.ok();
  });
  await dialog.getByRole("button", { name: "Create issue", exact: true }).click();
  const promoted = (await (await promoteResponse).json()) as { issue: { id: string; identifier: string; title: string } };
  promotedIssueId = promoted.issue.id;
  await expect(dialog).toBeHidden();
  await expect(page.getByText(`Created ${promoted.issue.identifier}`, { exact: false }).first()).toBeVisible();

  const afterPromotion = await api.getTodo(todo.id);
  expect(afterPromotion.promoted_issue_id).toBe(promoted.issue.id);
  expect(afterPromotion.status).toBe("done");

  await setStatusFilter(page, "Done");
  const promotedRow = todoRow(page, todo.id);
  await expect(promotedRow).toBeVisible();
  await expect(
    promotedRow.getByRole("link", { name: `Issue ${promoted.issue.identifier}`, exact: true }),
  ).toBeVisible();

  const issue = await api.getIssue(promoted.issue.id);
  expect(issue).toMatchObject({
    title: todo.title,
    project_id: project.id,
    module_id: module.id,
  });
});
