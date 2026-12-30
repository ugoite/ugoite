import { expect, test } from "@playwright/test";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  getBackendUrl,
  getDefaultSpaceId,
  getFrontendUrl,
  waitForServers,
} from "./lib/client.ts";

const screenshotDirectory = path.resolve(
  process.cwd(),
  "../target/ui-screenshots",
);

test.describe("Tool Work responsive editing", () => {
  test("REQ-TOOL-001: keeps Work and file controls usable across breakpoints", async ({ page, request }) => {
    test.setTimeout(120_000);
    await waitForServers(request);
    const spaceId = await getDefaultSpaceId(request);
    const formName = `ToolWorkLayout${Date.now()}`;
    const createForm = await request.post(
      getBackendUrl(`/spaces/${spaceId}/forms`),
      {
        data: {
          name: formName,
          version: 1,
          template: `# ${formName}\n\n## Bundle\n\n## Name\n`,
          fields: {
            Bundle: {
              type: "string",
              required: true,
              semantic_role: "ugoite.tool.package",
            },
            Name: { type: "string", required: false },
          },
          tool_package_profile: 1,
          allow_extra_attributes: "deny",
        },
      },
    );
    expect(createForm.status()).toBe(201);

    await page.goto(
      getFrontendUrl(
        `/spaces/${spaceId}/entries/new?form=${encodeURIComponent(formName)}`,
      ),
      { waitUntil: "domcontentloaded" },
    );
    await expect(page.getByRole("heading", { name: "New Entry" }))
      .toBeVisible();
    await expect(page.locator("#entry-form-selector")).toHaveValue(formName);
    await expect(page.getByRole("heading", { name: "Tool Work" }))
      .toBeVisible();
    await expect(page.getByRole("link", { name: "Go to Tool Work" }))
      .toHaveAttribute("href", "#entry-tool-work");
    await expect(page.getByRole("button", { name: "Preview Tool Work" }))
      .toBeEnabled();

    await fs.mkdir(screenshotDirectory, { recursive: true });
    const workspace = page.locator(".ui-entry-workspace");
    const fields = page.locator(".ui-entry-main");
    const tags = page.locator(".ui-entry-tags");
    const work = page.locator("#entry-tool-work");

    for (
      const viewport of [
        { width: 1280, height: 900, columns: 2, screenshot: "desktop" },
        { width: 901, height: 900, columns: 2, screenshot: "wide-threshold" },
        {
          width: 900,
          height: 900,
          columns: 1,
          screenshot: "stacked-threshold",
        },
        { width: 390, height: 844, columns: 1, screenshot: "mobile" },
      ]
    ) {
      await page.setViewportSize({
        width: viewport.width,
        height: viewport.height,
      });
      const fieldsBox = await fields.boundingBox();
      const workBox = await work.boundingBox();
      expect(fieldsBox).not.toBeNull();
      expect(workBox).not.toBeNull();

      if (viewport.columns === 2) {
        expect(workBox!.x).toBeGreaterThan(fieldsBox!.x);
        expect(Math.abs(workBox!.y - fieldsBox!.y)).toBeLessThanOrEqual(1);
      } else {
        expect(workBox!.y).toBeGreaterThan(fieldsBox!.y);
        expect(await tags.boundingBox()).not.toBeNull();
        expect((await work.boundingBox())!.y).toBeGreaterThan(
          (await tags.boundingBox())!.y,
        );
      }

      if (viewport.width === 390) {
        const dimensions = await page.evaluate(() => ({
          documentWidth: document.documentElement.scrollWidth,
          viewportWidth: document.documentElement.clientWidth,
        }));
        expect(dimensions.documentWidth).toBeLessThanOrEqual(
          dimensions.viewportWidth,
        );
      }

      await page.screenshot({
        path: path.join(
          screenshotDirectory,
          `tool-work-responsive-${viewport.screenshot}.png`,
        ),
        fullPage: true,
      });
    }

    await page.setViewportSize({ width: 1280, height: 900 });
    const editor = page.locator(".tool-package-field");
    const editorBody = page.locator(".tool-package-field__body");
    for (const width of [479, 480]) {
      await editor.evaluate((element, contentWidth) => {
        // Container queries measure the content box; account for both borders.
        (element as HTMLElement).style.width = `${contentWidth + 2}px`;
      }, width);
      const editorBox = await editor.boundingBox();
      const bodyBox = await editorBody.boundingBox();
      const fileListBox = await page.locator(".tool-package-field__files")
        .boundingBox();
      const textEditorBox = await page.locator(
        ".tool-package-field__editor",
      ).boundingBox();
      expect(editorBox).not.toBeNull();
      expect(bodyBox).not.toBeNull();
      expect(fileListBox).not.toBeNull();
      expect(textEditorBox).not.toBeNull();
      if (width < 480) {
        expect(textEditorBox!.y).toBeGreaterThan(fileListBox!.y);
      } else {
        expect(textEditorBox!.x).toBeGreaterThan(fileListBox!.x);
      }
    }
    await editor.evaluate((element) => {
      (element as HTMLElement).style.width = "";
    });
  });
});
