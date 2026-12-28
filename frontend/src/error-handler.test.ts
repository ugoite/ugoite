import { beforeEach, describe, expect, it, vi } from "vitest";
import { setResponseHeader, setResponseStatus } from "vinxi/http";
import errorHandler from "./error-handler";

vi.mock("vinxi/http", () => ({
  setResponseHeader: vi.fn(),
  setResponseStatus: vi.fn(),
}));

describe("server error fallback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("returns a compact Material 3 503 page without exposing diagnostics", () => {
    const response = {
      headersSent: false,
      writableEnded: false,
      end: vi.fn(),
    };
    const event = { node: { res: response } };

    errorHandler(new Error("private failure details"), event);

    expect(setResponseStatus).toHaveBeenCalledWith(
      event,
      503,
      "Service Unavailable",
    );
    expect(setResponseHeader).toHaveBeenCalledWith(
      event,
      "Content-Type",
      "text/html; charset=UTF-8",
    );
    const html = response.end.mock.calls[0]?.[0];
    expect(html).toContain("--md-sys-color-background: #f9f9ff");
    expect(html).toContain("@media (prefers-color-scheme: dark)");
    expect(html).toContain("font-weight: 500");
    expect(html).toContain("Service unavailable");
    expect(html).not.toContain("private failure details");
    expect(html).not.toContain("<pre>");
  });
});
