/**
 * Smoke Tests for Ugoite
 *
 * These tests verify that the basic infrastructure is working:
 * - Frontend serves pages
 * - API endpoints respond correctly
 */

import { expect, test } from "@playwright/test";
import {
  ensureDefaultForm,
  getBackendUrl,
  getDefaultSpaceId,
  waitForServers,
} from "./lib/client.ts";

test.describe("Smoke Tests", { tag: "@smoke" }, () => {
  let spaceId = "";

  test.beforeAll(async ({ request }) => {
    await waitForServers(request);
    spaceId = await getDefaultSpaceId(request);
    await ensureDefaultForm(request, spaceId);
  });

  test("GET / returns HTML with DOCTYPE", async ({ page }) => {
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    const body = await page.content();
    expect(body.toLowerCase()).toContain("<!doctype html>");
  });

  test("GET / has correct content-type", async ({ page }) => {
    const response = await page.goto("/");
    expect(response).not.toBeNull();
    const contentType = response?.headers()["content-type"] ?? "";
    expect(contentType).toContain("text/html");
  });

  test("GET /spaces returns HTML", async ({ page }) => {
    await page.goto("/spaces");
    await page.waitForLoadState("networkidle");
    const body = await page.content();
    expect(body.toLowerCase()).toContain("<!doctype html>");
  });

  test("GET /spaces/:space_id/entries/:id returns HTML", async ({ page, request }) => {
    const appDiagnostics: Promise<unknown>[] = [];
    page.on("console", (message) => {
      if (
        message.type() !== "error" ||
        !message.text().startsWith("[ugoite:app-error]")
      ) {
        return;
      }
      const diagnostic = message.args()[1];
      appDiagnostics.push(
        diagnostic?.jsonValue().catch(() => message.text()) ??
          Promise.resolve(message.text()),
      );
    });
    const createRes = await request.post(
      getBackendUrl(`/spaces/${spaceId}/entries`),
      {
        data: {
          form: "Entry",
          fields: { Body: `Created at ${new Date().toISOString()}` },
        },
      },
    );
    expect(createRes.status()).toBe(201);
    const created = (await createRes.json()) as { id: string };

    await page.goto(`/spaces/${spaceId}/entries/${created.id}`);
    await page.waitForLoadState("networkidle");
    const diagnostics = await Promise.all(appDiagnostics);
    expect(
      diagnostics,
      `Browser AppErrorBoundary diagnostics: ${JSON.stringify(diagnostics)}`,
    )
      .toEqual([]);
    const body = await page.content();
    expect(body.toLowerCase()).toContain("<!doctype html>");
    await expect(page.getByRole("link", { name: "Back to Form" }))
      .toHaveAttribute(
        "href",
        `/spaces/${spaceId}/forms/Entry/entries`,
      );

    await request.delete(
      getBackendUrl(`/spaces/${spaceId}/entries/${created.id}`),
    );
  });

  test("Form workspace starts an Entry with that Form selected", async ({ page }) => {
    await page.goto(`/spaces/${spaceId}/forms/Entry/entries`);
    await expect(page).toHaveURL(`/spaces/${spaceId}/forms/Entry/entries`);
    await expect(page.getByRole("heading", { name: "Entry" })).toBeVisible();
    await page.getByRole("button", { name: "New Entry" }).click();
    await expect(page).toHaveURL(
      `/spaces/${spaceId}/entries/new?form=Entry`,
    );
    await expect(page.getByLabel("Form", { exact: true })).toHaveValue("Entry");
  });

  test("GET /about returns HTML", async ({ page }) => {
    await page.goto("/about");
    await page.waitForLoadState("networkidle");
    const body = await page.content();
    expect(body.toLowerCase()).toContain("<!doctype html>");
  });


  test("REQ-OPS-015: Passkey login produces only an opaque HttpOnly session cookie", async ({ page, context }) => {
    await page.goto("/spaces");
    await expect(page.getByText("Available")).toBeVisible();
    const cookies = await context.cookies();
    const session = cookies.find((cookie) => cookie.name === "ugoite_session");
    expect(session).toBeDefined();
    expect(session?.httpOnly).toBe(true);
    expect(await page.evaluate(() => document.cookie)).not.toContain(
      "ugoite_session=",
    );
    expect(cookies.some((cookie) => cookie.name.includes("bearer"))).toBe(
      false,
    );
  });
});
