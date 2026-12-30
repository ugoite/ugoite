import { expect, type Page, test } from "@playwright/test";
import { Buffer } from "node:buffer";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  ensureDefaultForm,
  getBackendUrl,
  getDefaultFormRelation,
  getDefaultSpaceId,
  waitForServers,
} from "./lib/client.ts";

type UiPageSpec = {
  id: string;
  route: string;
  implementation: "implemented" | "unimplemented";
  accessContext?: "signed-in" | "signed-out";
  screenshot?: boolean;
  expectedStatus?: number;
  expectedHeading?: string;
};

const screenshotDir = path.resolve(process.cwd(), "../target/ui-screenshots");
const viewports = [
  { id: "desktop", width: 1440, height: 900 },
  { id: "mobile", width: 390, height: 844 },
  { id: "mobile-320", width: 320, height: 568 },
] as const;
const screenshotModes = [
  { id: "light", colorScheme: "light", viewports },
  {
    id: "dark",
    colorScheme: "dark",
    viewports: [viewports[0], viewports[1]],
  },
] as const;

test.describe("UI page screenshot export @screenshot", () => {
  let spaceId = "";

  test.beforeAll(async ({ request }) => {
    await waitForServers(request);
    spaceId = await getDefaultSpaceId(request);
    await ensureDefaultForm(request, spaceId);
  });

  test(
    "REQ-E2E-004: export screenshots for all UI page specs",
    async ({ page, request, browser }) => {
      test.setTimeout(300_000);
      const relation = await getDefaultFormRelation(request, spaceId);
      const runId = Date.now();
      const entryRes = await request.post(
        getBackendUrl(`/spaces/${spaceId}/entries`),
        {
          data: {
            form: "Entry",
            fields: {
              Body: `E2E Screenshot Entry ${runId}\n\nScreenshot seed entry.`,
            },
          },
        },
      );
      expect(entryRes.status()).toBe(201);
      const entry = (await entryRes.json()) as {
        id: string;
        revision_id: string;
      };

      const entryUpdate = await request.put(
        getBackendUrl(`/spaces/${spaceId}/entries/${entry.id}`),
        {
          data: {
            form: "Entry",
            fields: {
              Body:
                `E2E Screenshot Entry ${runId}\n\nUpdated screenshot seed entry.`,
            },
            parent_revision_id: entry.revision_id,
          },
        },
      );
      expect(entryUpdate.ok()).toBeTruthy();

      const assetFormName = "ScreenshotAssetAudit";
      const formsResponse = await request.get(
        getBackendUrl(`/spaces/${spaceId}/forms`),
      );
      expect(formsResponse.ok()).toBeTruthy();
      const forms = await formsResponse.json() as Array<{
        name: string;
        tool_package_profile?: number;
        fields?: Record<string, {
          type?: string;
          required?: boolean;
          semantic_role?: string;
        }>;
      }>;
      const existingAssetForm = forms.find((form) =>
        form.name === assetFormName
      );
      if (existingAssetForm) {
        if (existingAssetForm.fields?.Attachment?.type !== "asset_reference") {
          throw new Error(
            `The ${assetFormName} screenshot fixture Form has an incompatible schema.`,
          );
        }
      } else {
        const assetFormRes = await request.post(
          getBackendUrl(`/spaces/${spaceId}/forms`),
          {
            data: {
              name: assetFormName,
              version: 1,
              template: `# ${assetFormName}\n\n## Attachment\n`,
              fields: {
                Attachment: { type: "asset_reference", required: true },
              },
            },
          },
        );
        expect(assetFormRes.status()).toBe(201);
      }

      const assetName = `audit-asset-${runId}.txt`;
      const assetUpload = await request.post(
        getBackendUrl(`/spaces/${spaceId}/assets`),
        {
          multipart: {
            file: {
              name: assetName,
              mimeType: "text/plain",
              buffer: Buffer.from("Screenshot audit asset."),
            },
          },
        },
      );
      expect(assetUpload.status()).toBe(201);
      const assetReference = await assetUpload.json() as {
        asset_id: string;
        name: string;
        media_type: string;
        size_bytes: number;
        sha256: string;
      };

      const assetEntryRes = await request.post(
        getBackendUrl(`/spaces/${spaceId}/entries`),
        {
          data: {
            form: assetFormName,
            fields: { Attachment: assetReference },
          },
        },
      );
      expect(assetEntryRes.status()).toBe(201);
      const assetEntry = await assetEntryRes.json() as { id: string };

      const sqlCreate = await request.post(
        getBackendUrl(`/spaces/${spaceId}/sql`),
        {
          data: {
            name: `E2E Screenshot Query ${runId}`,
            kind: "user-query",
            sql:
              `SELECT * FROM "${relation}" ORDER BY _ugoite_updated_at DESC, _ugoite_id LIMIT 10`,
            variables: [],
          },
        },
      );
      expect([200, 201]).toContain(sqlCreate.status());
      const savedSql = (await sqlCreate.json()) as { id: string };
      const sqlId = savedSql.id;
      const sqlDetailResponse = await request.get(
        getBackendUrl(`/spaces/${spaceId}/sql/${sqlId}`),
      );
      if (!sqlDetailResponse.ok()) {
        console.warn(
          `screenshot fixture saved SQL detail returned ${sqlDetailResponse.status()} for ${sqlId}`,
        );
      }

      const toolFormName = "ScreenshotToolAudit";
      const existingToolForm = forms.find((form) => form.name === toolFormName);
      if (existingToolForm) {
        if (
          existingToolForm.tool_package_profile !== 1 ||
          existingToolForm.fields?.Bundle?.type !== "string" ||
          existingToolForm.fields.Bundle.semantic_role !==
            "ugoite.tool.package"
        ) {
          throw new Error(
            `The ${toolFormName} screenshot fixture Form has an incompatible schema.`,
          );
        }
      } else {
        const toolFormResponse = await request.post(
          getBackendUrl(`/spaces/${spaceId}/forms`),
          {
            data: {
              name: toolFormName,
              version: 1,
              template: `# ${toolFormName}\n\n## Bundle\n\n## Name\n`,
              fields: {
                Bundle: {
                  type: "string",
                  required: true,
                  semantic_role: "ugoite.tool.package",
                },
                Name: { type: "string", required: true },
              },
              tool_package_profile: 1,
              allow_extra_attributes: "deny",
            },
          },
        );
        expect(toolFormResponse.status()).toBe(201);
      }

      await page.emulateMedia({ colorScheme: "light" });
      await page.goto(
        `/spaces/${spaceId}/entries/new?form=${
          encodeURIComponent(toolFormName)
        }`,
        { waitUntil: "domcontentloaded" },
      );
      await expect(page.getByRole("heading", { name: "New Entry" }))
        .toBeVisible();
      await expect(page.locator(".tool-package-field__text")).toBeVisible();
      await page.locator(".tool-package-field__text").fill(
        `<!doctype html>\n<html>\n<head><meta name="ugoite-api" content="1"></head>\n<body>\n<main><h1>Expressive Tool fixture</h1><button id="open">Open notes</button></main>\n<script>tool.ui.on("click", "open", () => {});</script>\n</body>\n</html>`,
      );
      await page.getByLabel("Name", { exact: true }).fill(
        "Expressive Tool fixture",
      );
      await page.getByRole("button", { name: "Save", exact: true }).click();
      const openToolAction = page.getByRole("button", {
        name: "Open Tool",
        exact: true,
      });
      await expect(openToolAction).toBeVisible({ timeout: 30_000 });
      const toolEntriesResponse = await request.get(
        getBackendUrl(`/spaces/${spaceId}/entries?limit=100`),
      );
      expect(toolEntriesResponse.ok()).toBeTruthy();
      const toolEntries = await toolEntriesResponse.json() as Array<{
        id: string;
        form?: string;
      }>;
      const toolEntry = toolEntries.find((item) => item.form === toolFormName);
      expect(toolEntry).toBeDefined();
      const toolEntryId = toolEntry!.id;

      const specs = (await loadUiPageSpecs()).filter((spec) =>
        spec.implementation === "implemented" && spec.screenshot !== false
      );
      const anonymousContext = await browser.newContext({
        baseURL: process.env.FRONTEND_URL ?? "http://localhost:3000",
      });
      const anonymousPage = await anonymousContext.newPage();
      const diagnosticsByPage = new Map<Page, string[]>();
      for (const observedPage of [page, anonymousPage]) {
        const diagnostics: string[] = [];
        diagnosticsByPage.set(observedPage, diagnostics);
        observedPage.on("console", (message) => {
          if (message.type() === "error") {
            diagnostics.push(`console: ${message.text()}`);
          }
        });
        observedPage.on("pageerror", (error) => {
          diagnostics.push(`pageerror: ${error.message}`);
        });
        observedPage.on("requestfailed", (request) => {
          if (request.failure()?.errorText === "net::ERR_ABORTED") return;
          diagnostics.push(
            `requestfailed: ${request.url()} ${
              request.failure()?.errorText ?? ""
            }`,
          );
        });
      }
      await fs.rm(screenshotDir, { recursive: true, force: true });
      await fs.mkdir(screenshotDir, { recursive: true });
      await fs.mkdir(path.join(screenshotDir, "mobile"), { recursive: true });
      await fs.mkdir(path.join(screenshotDir, "mobile", "320"), {
        recursive: true,
      });
      await fs.mkdir(path.join(screenshotDir, "dark", "desktop"), {
        recursive: true,
      });
      await fs.mkdir(path.join(screenshotDir, "dark", "mobile"), {
        recursive: true,
      });

      await openToolAction.click();
      const toolDialog = page.locator(".tool-dialog");
      await expect(toolDialog).toBeVisible();
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.screenshot({
        path: path.join(screenshotDir, "tool-dialog-launch-desktop.png"),
        fullPage: false,
      });
      await toolDialog.getByRole("button", {
        name: "Open Tool",
        exact: true,
      }).click();
      const toolSurface = toolDialog.locator(".tool-dialog-surface");
      await expect(toolSurface).toContainText("Expressive Tool fixture");
      await page.screenshot({
        path: path.join(screenshotDir, "tool-dialog-running-desktop.png"),
        fullPage: false,
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.screenshot({
        path: path.join(screenshotDir, "tool-dialog-running-mobile.png"),
        fullPage: false,
      });
      await toolDialog.locator(".tool-dialog-close").click();
      await expect(toolDialog).toBeHidden();
      await page.emulateMedia({ colorScheme: "dark" });
      await openToolAction.click();
      await expect(toolDialog).toBeVisible();
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.screenshot({
        path: path.join(
          screenshotDir,
          "dark",
          "tool-dialog-launch-desktop.png",
        ),
        fullPage: false,
      });
      await toolDialog.getByRole("button", {
        name: "Open Tool",
        exact: true,
      }).click();
      await expect(toolSurface).toContainText("Expressive Tool fixture");
      await page.setViewportSize({ width: 390, height: 844 });
      await page.screenshot({
        path: path.join(
          screenshotDir,
          "dark",
          "tool-dialog-running-mobile.png",
        ),
        fullPage: false,
      });
      await toolDialog.locator(".tool-dialog-close").click();
      await expect(toolDialog).toBeHidden();

      const failedPages: string[] = [];
      let captured = 0;

      for (const mode of screenshotModes) {
        for (const viewport of mode.viewports) {
          await page.emulateMedia({ colorScheme: mode.colorScheme });
          await anonymousPage.emulateMedia({ colorScheme: mode.colorScheme });
          await page.setViewportSize({
            width: viewport.width,
            height: viewport.height,
          });
          await anonymousPage.setViewportSize({
            width: viewport.width,
            height: viewport.height,
          });

          for (const spec of specs) {
            const targetPage = spec.accessContext === "signed-out"
              ? anonymousPage
              : page;
            const browserDiagnostics = diagnosticsByPage.get(targetPage)!;
            browserDiagnostics.length = 0;
            const targetPath = resolveRoute(spec.route, {
              space_id: spaceId,
              entry_id: entry.id,
              sql_id: sqlId,
              form_ref: "Entry",
              revision_id: entry.revision_id,
              asset_id: assetReference.asset_id,
              link_id: "sample-link",
            });

            try {
              const response = await targetPage.goto(targetPath, {
                waitUntil: "domcontentloaded",
                timeout: 20_000,
              });
              await targetPage.locator("h1").first().waitFor({
                state: "attached",
                timeout: 8_000,
              });
              await targetPage.waitForTimeout(350);
              if (viewport.id !== "desktop") {
                const pageWidth = await targetPage.evaluate(() => ({
                  document: document.documentElement.scrollWidth,
                  viewport: document.documentElement.clientWidth,
                }));
                if (pageWidth.document > pageWidth.viewport + 1) {
                  failedPages.push(
                    `${mode.id}/${viewport.id}: ${spec.id} has horizontal overflow (${pageWidth.document}px in ${pageWidth.viewport}px)`,
                  );
                }
              }
              const heading = await targetPage.locator("h1").first().innerText()
                .catch(
                  () => "<no heading>",
                );
              const expectedStatus = spec.expectedStatus ?? 200;
              const statusMismatch = response?.status() !== expectedStatus;
              const expectedNotFoundPage = spec.expectedHeading ===
                "Page not found";
              const unexpectedNotFound = expectedStatus !== 404 &&
                (response?.status() === 404 ||
                  (heading === "Page not found" && !expectedNotFoundPage));
              const headingMissing = heading === "<no heading>" ||
                heading.trim().length === 0;
              const headingMismatch = spec.expectedHeading !== undefined &&
                heading.trim() !== spec.expectedHeading;
              if (statusMismatch || unexpectedNotFound) {
                failedPages.push(
                  `${mode.id}/${viewport.id}: ${spec.id} returned HTTP ${
                    response?.status() ?? "unknown"
                  }; expected ${expectedStatus} (${targetPath})`,
                );
                if (browserDiagnostics.length > 0) {
                  console.warn(
                    `browser diagnostics for ${spec.id}: ${
                      browserDiagnostics.join(" | ")
                    }`,
                  );
                }
              }
              if (headingMissing) {
                failedPages.push(
                  `${mode.id}/${viewport.id}: ${spec.id} rendered without a page heading (${targetPath})`,
                );
              }
              if (headingMismatch) {
                failedPages.push(
                  `${mode.id}/${viewport.id}: ${spec.id} heading was ${
                    JSON.stringify(heading.trim())
                  }; expected ${JSON.stringify(spec.expectedHeading)}`,
                );
              }
              if (browserDiagnostics.length > 0) {
                failedPages.push(
                  `${mode.id}/${viewport.id}: ${spec.id} browser errors: ${
                    browserDiagnostics.join(" | ")
                  }`,
                );
              }
              const targetFile = mode.id === "dark"
                ? path.join(
                  screenshotDir,
                  "dark",
                  viewport.id,
                  `${spec.id}.png`,
                )
                : viewport.id === "mobile-320"
                ? path.join(screenshotDir, "mobile", "320", `${spec.id}.png`)
                : viewport.id === "mobile"
                ? path.join(screenshotDir, "mobile", `${spec.id}.png`)
                : path.join(screenshotDir, `${spec.id}.png`);
              await fs.mkdir(path.dirname(targetFile), { recursive: true });
              await targetPage.screenshot({
                path: targetFile,
                fullPage: false,
              });
              if (
                !statusMismatch && !unexpectedNotFound && !headingMissing &&
                !headingMismatch && browserDiagnostics.length === 0
              ) {
                captured += 1;
              }
            } catch {
              failedPages.push(
                `${mode.id}/${viewport.id}: ${spec.id} (${targetPath})`,
              );
            }
          }
        }
      }

      await page.emulateMedia({
        colorScheme: "light",
        reducedMotion: "reduce",
      });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`/spaces/${spaceId}/dashboard`, {
        waitUntil: "domcontentloaded",
      });
      const reducedMotionAction = page.locator(
        ".dashboardHeroActions .ui-button-primary",
      );
      await expect(reducedMotionAction).toBeVisible();
      await reducedMotionAction.hover();
      await expect.poll(() =>
        reducedMotionAction.evaluate((element) =>
          getComputedStyle(element).transform
        )
      ).toBe("none");
      await fs.mkdir(path.join(screenshotDir, "reduced-motion"), {
        recursive: true,
      });
      await page.screenshot({
        path: path.join(
          screenshotDir,
          "reduced-motion",
          "dashboard-action-hover.png",
        ),
        fullPage: false,
      });
      await page.emulateMedia({
        colorScheme: "light",
        reducedMotion: "no-preference",
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`/spaces/${spaceId}/dashboard`, {
        waitUntil: "domcontentloaded",
      });
      const moreMenu = page.locator("details.moreMenu");
      await moreMenu.locator("summary").click();
      await expect(moreMenu).toHaveAttribute("open", "");
      await page.waitForTimeout(150);
      await page.screenshot({
        path: path.join(
          screenshotDir,
          "mobile",
          "space-mobile-more-menu-and-selector.png",
        ),
        fullPage: false,
      });
      await anonymousContext.close();

      await page.goto(
        `/spaces/${spaceId}/entries/${entry.id}/info`,
        { waitUntil: "domcontentloaded" },
      );
      await page.locator(".entry-info-advanced-details summary").click();
      await page.waitForTimeout(150);
      await page.screenshot({
        path: path.join(screenshotDir, "space-entry-info-advanced.png"),
        fullPage: false,
      });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.screenshot({
        path: path.join(screenshotDir, "space-entry-info-advanced-desktop.png"),
        fullPage: false,
      });

      await page.route("**/tool-host.html", async (route) => {
        const body = await fs.readFile(
          path.resolve(
            process.cwd(),
            "../crates/ugoite-cli/assets/tool-host/tool-host.html",
          ),
        );
        await route.fulfill({
          status: 200,
          contentType: "text/html; charset=utf-8",
          body,
        });
      });
      await page.route("**/tool-host.js", async (route) => {
        const body = await fs.readFile(
          path.resolve(
            process.cwd(),
            "../crates/ugoite-cli/assets/tool-host/tool-host.js",
          ),
        );
        await route.fulfill({
          status: 200,
          contentType: "text/javascript; charset=utf-8",
          body,
        });
      });
      await page.route("**/tool-host.css", async (route) => {
        const body = await fs.readFile(
          path.resolve(
            process.cwd(),
            "../crates/ugoite-cli/assets/tool-host/tool-host.css",
          ),
        );
        await route.fulfill({
          status: 200,
          contentType: "text/css; charset=utf-8",
          body,
        });
      });
      await page.route("**/tool-host.wasm", async (route) => {
        const body = await fs.readFile(
          path.resolve(
            process.cwd(),
            "../crates/ugoite-cli/assets/tool-host/tool-host.wasm.gz",
          ),
        );
        await route.fulfill({
          status: 200,
          contentType: "application/wasm",
          headers: { "content-encoding": "gzip" },
          body,
        });
      });
      await page.emulateMedia({ colorScheme: "light" });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto("/tool-host.html", { waitUntil: "domcontentloaded" });
      await expect(page.getByRole("heading", { name: "Tool", exact: true }))
        .toBeVisible();
      await expect(page.getByRole("alert")).toContainText(
        "Could not open Tool.",
      );
      await page.screenshot({
        path: path.join(screenshotDir, "cli-tool-host-failed-desktop.png"),
        fullPage: false,
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.screenshot({
        path: path.join(screenshotDir, "cli-tool-host-failed-mobile.png"),
        fullPage: false,
      });
      await page.emulateMedia({ colorScheme: "dark" });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.screenshot({
        path: path.join(
          screenshotDir,
          "dark",
          "cli-tool-host-failed-desktop.png",
        ),
        fullPage: false,
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.screenshot({
        path: path.join(
          screenshotDir,
          "dark",
          "cli-tool-host-failed-mobile.png",
        ),
        fullPage: false,
      });
      await page.unrouteAll();

      await request.delete(
        getBackendUrl(`/spaces/${spaceId}/entries/${entry.id}`),
      );
      await request.delete(
        getBackendUrl(`/spaces/${spaceId}/entries/${toolEntryId}`),
      );
      await request.delete(
        getBackendUrl(`/spaces/${spaceId}/entries/${assetEntry.id}`),
      );
      await request.delete(
        getBackendUrl(`/spaces/${spaceId}/assets/${assetReference.asset_id}`),
      );
      await request.delete(getBackendUrl(`/spaces/${spaceId}/sql/${sqlId}`));

      expect(
        failedPages,
        `UI pages failed to render cleanly:\n${failedPages.join("\n")}`,
      ).toEqual([]);
      const expectedCaptureCount = screenshotModes.reduce(
        (total, mode) => total + mode.viewports.length,
        0,
      ) * specs.length;
      expect(captured).toBe(expectedCaptureCount);
    },
  );
});

async function loadUiPageSpecs(): Promise<UiPageSpec[]> {
  const pagesDir = path.resolve(process.cwd(), "../docs/spec/ui/pages");
  const files = (await fs.readdir(pagesDir)).filter((file) =>
    file.endsWith(".yaml")
  );
  const specs: UiPageSpec[] = [];

  for (const file of files) {
    const raw = await fs.readFile(path.join(pagesDir, file), "utf-8");
    const idMatch = raw.match(/\n\s*id:\s*([a-z0-9-]+)/i);
    const routeMatch = raw.match(/\n\s*route:\s*([^\n]+)/i);
    const implementationMatch = raw.match(
      /\n\s*implementation:\s*(implemented|unimplemented)\s*$/im,
    );
    if (!idMatch || !routeMatch || !implementationMatch) continue;
    const accessContextMatch = raw.match(
      /\n\s*access_context:\s*(signed-in|signed-out)\s*$/im,
    );
    const expectedStatusMatch = raw.match(
      /\n\s*expected_status:\s*(\d+)\s*$/im,
    );
    const expectedHeadingMatch = raw.match(
      /\n\s*expected_heading:\s*([^\n]+)\s*$/im,
    );
    const screenshotMatch = raw.match(
      /\n\s*screenshot:\s*(true|false)\s*$/im,
    );
    specs.push({
      id: idMatch[1],
      route: routeMatch[1].trim(),
      implementation: implementationMatch[1] as UiPageSpec["implementation"],
      ...(accessContextMatch
        ? {
          accessContext: accessContextMatch[1] as UiPageSpec["accessContext"],
        }
        : {}),
      ...(expectedStatusMatch
        ? { expectedStatus: Number(expectedStatusMatch[1]) }
        : {}),
      ...(screenshotMatch ? { screenshot: screenshotMatch[1] === "true" } : {}),
      ...(expectedHeadingMatch
        ? {
          expectedHeading: expectedHeadingMatch[1].trim().replace(
            /^['"]|['"]$/g,
            "",
          ),
        }
        : {}),
    });
  }

  return specs.sort((a, b) => a.id.localeCompare(b.id));
}

function resolveRoute(
  route: string,
  variables: Record<string, string>,
): string {
  return route.replaceAll(
    /\{([^}]+)\}/g,
    (_, key: string) => variables[key] ?? "unknown",
  );
}
