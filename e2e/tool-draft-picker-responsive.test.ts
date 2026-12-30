import { expect, test } from "@playwright/test";
import { promises as fs } from "node:fs";
import path from "node:path";
import { getDefaultSpaceId, waitForServers } from "./lib/client.ts";

const screenshotDir = path.resolve(
  process.cwd(),
  "../target/ui-screenshots/tool-draft-picker-responsive",
);

test.describe("Tool draft picker responsive geometry @screenshot", () => {
  let spaceId = "";

  test.beforeAll(async ({ request }) => {
    await waitForServers(request);
    spaceId = await getDefaultSpaceId(request);
    await fs.mkdir(screenshotDir, { recursive: true });
  });

  test("fits narrow viewports and switches source columns at 601px", async ({ page }) => {
    await page.setViewportSize({ width: 601, height: 900 });
    await page.goto(`/spaces/${spaceId}/tools`, {
      waitUntil: "domcontentloaded",
    });
    await expect(page.locator(".toolsPage")).toBeVisible();
    await page.getByRole("button", { name: "Try draft" }).click();

    const dialog = page.getByRole("dialog", { name: "Try draft" });
    await expect(dialog).toBeVisible();

    for (const width of [320, 600, 601]) {
      await page.setViewportSize({ width, height: 900 });
      const geometry = await page.evaluate(() => {
        const dialog = document.querySelector<HTMLElement>(
          ".toolDraftDialog",
        );
        const options = document.querySelector<HTMLElement>(
          ".toolDraftOptions",
        );
        if (!dialog || !options) throw new Error("Picker geometry is missing");
        const rect = dialog.getBoundingClientRect();
        const columns = new Set(
          [...options.querySelectorAll<HTMLElement>(".toolDraftOption")]
            .map((button) => Math.round(button.getBoundingClientRect().left)),
        );
        return {
          columns: columns.size,
          dialogLeft: rect.left,
          dialogRight: rect.right,
          dialogScrollWidth: dialog.scrollWidth,
          dialogWidth: dialog.clientWidth,
          documentWidth: document.documentElement.scrollWidth,
          viewportWidth: document.documentElement.clientWidth,
        };
      });

      expect(geometry.dialogLeft, `${width}px dialog inset`)
        .toBeGreaterThanOrEqual(15);
      expect(geometry.dialogRight, `${width}px dialog right edge`)
        .toBeLessThanOrEqual(width + 1);
      expect(geometry.dialogScrollWidth, `${width}px dialog width`)
        .toBeLessThanOrEqual(geometry.dialogWidth + 1);
      expect(geometry.documentWidth, `${width}px document width`)
        .toBeLessThanOrEqual(geometry.viewportWidth + 1);
      expect(geometry.columns, `${width}px source columns`)
        .toBe(width > 600 ? 2 : 1);

      await page.screenshot({
        path: path.join(screenshotDir, `tool-draft-picker-${width}.png`),
      });
    }
  });
});
