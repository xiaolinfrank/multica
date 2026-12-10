import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";

test("paths in an issue description and a comment reach the desktop opener", async ({ page }) => {
  const api = await createTestApi();
  try {
    const localFile = "/Users/example/Team Files/报告.pdf";
    const shareFolder = "/Volumes/TeamShare/reports";
    const description = `Files are in ${shareFolder}.\n\nReport: \`${localFile}\``;
    const issue = await api.createIssue("Path link fixture", { description });
    const uri = encodeURI(`file://${localFile}`);
    await api.createComment(issue.id, `Please open [the report](${uri}).`);

    await page.addInitScript(() => {
      const calls: string[] = [];
      Object.defineProperty(window, "issuePathCalls", { value: calls });
      Object.defineProperty(window, "desktopAPI", { value: {
        async openLocalPath(path: string) {
          calls.push(path);
          return { ok: true, action: "revealed" };
        },
      } });
    });

    const slug = await loginAsDefault(page);
    const issuePath = `/${slug}/issues/${issue.identifier}`;
    await page.goto(issuePath);
    const body = page.locator('[data-comment-content^="description:"]');
    await body.getByRole("link", { name: shareFolder, exact: true }).click();
    await body.getByRole("link", { name: localFile, exact: true }).click();
    await page.getByRole("button", { name: "the report", exact: true }).click();

    await expect.poll(() => page.evaluate(() => Reflect.get(window, "issuePathCalls")))
      .toEqual([shareFolder, localFile, localFile]);
    await expect(page).toHaveURL(new RegExp(`${issuePath}$`));
    expect((await api.getIssue(issue.id)).description).toBe(description);
  } finally {
    await api.cleanup();
  }
});
