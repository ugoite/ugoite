import { beforeEach, describe, expect, it, vi } from "vitest";
import errorHandler from "./error-handler";

describe("server error fallback", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("returns a compact Material 3 503 page without exposing diagnostics", async () => {
    const response = errorHandler(new Error("private failure details"), {
      request: new Request("http://localhost/"),
    } as never, { defaultHandler: vi.fn() });

    expect(response).toBeInstanceOf(Response);
    const resolved = await response;
    expect(resolved?.status).toBe(503);
    expect(resolved?.statusText).toBe("Service Unavailable");
    expect(resolved?.headers.get("Content-Type")).toBe(
      "text/html; charset=UTF-8",
    );
    expect(resolved?.headers.get("Cache-Control")).toBe(
      "no-cache, no-store, must-revalidate",
    );
    const html = await resolved?.text();
    expect(html).toContain("--md-sys-color-background: #f9f9ff");
    expect(html).toContain("@media (prefers-color-scheme: dark)");
    expect(html).toContain("font-weight: 500");
    expect(html).toContain("Service unavailable");
    expect(html).not.toContain("private failure details");
    expect(html).not.toContain("<pre>");
  });
});
