import "@testing-library/jest-dom/vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@solidjs/testing-library";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "~/lib/i18n";
import type { WorkHostLike, WorkHostSnapshot } from "~/lib/work/host";
import type {
  QuestionResponse,
  WorkOutcome,
  WorkQuestion,
} from "~/lib/work/types";
import { WorkPanel } from "./WorkPanel";

vi.mock("@solidjs/router", () => ({
  A: (props: {
    href: string;
    class?: string;
    "aria-label"?: string;
    children?: unknown;
  }) => (
    <a href={props.href} class={props.class} aria-label={props["aria-label"]}>
      {props.children}
    </a>
  ),
}));

vi.mock("~/lib/ugoite-client", () => ({
  spaceApi: {
    get: vi.fn(async () => ({ name: "Field Space" })),
  },
}));

// The panel loads the production host lazily on submit; substitute a
// permit builder so the suite never needs the built WASM artifact.
vi.mock("~/lib/work/host", () => ({
  buildWorkPermit: (input: {
    targetKind?: string;
    formName?: string;
  }) => ({
    operations: input.targetKind === "form"
      ? ["form.upsert"]
      : ["entry.create", "entry.update"],
    forms: input.formName ? [input.formName] : [],
    readOperations: ["form.list", "entry.query"],
  }),
}));

const QUESTION: WorkQuestion = {
  runId: "run-1",
  questionId: "q1",
  revision: 1,
  targetId: "entry-1",
  reason: "intent",
  kind: "text",
  title: "Which title?",
  context: "The note needs a title.",
  affected: ["entry-1"],
  maxLength: 40,
  options: [],
  actions: ["answer", "later", "skip"],
};

const outcome = (overrides: Partial<WorkOutcome> = {}): WorkOutcome => ({
  schemaVersion: 1,
  runId: "run-1",
  status: "succeeded",
  confirmed: [],
  pending: [],
  skipped: [],
  unconfirmed: [],
  sources: [],
  ...overrides,
});

class FakeWorkHost implements WorkHostLike {
  snapshot: WorkHostSnapshot = {
    runId: "run-1",
    phase: "running",
    question: null,
    attempts: [],
  };
  readonly startCalls: Array<{ prompt: string }> = [];
  readonly answerCalls: QuestionResponse[] = [];
  stopCalls = 0;
  onStart: ((host: FakeWorkHost) => void) | undefined;
  onAnswer:
    | ((host: FakeWorkHost, response: QuestionResponse) => void)
    | undefined;
  private readonly listeners = new Set<(s: WorkHostSnapshot) => void>();

  subscribe(listener: (snapshot: WorkHostSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.snapshot);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): WorkHostSnapshot {
    return this.snapshot;
  }

  emit(patch: Partial<WorkHostSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) listener(this.snapshot);
  }

  async start(input: { prompt: string }): Promise<WorkOutcome> {
    this.startCalls.push(input);
    this.onStart?.(this);
    return this.snapshot.outcome ?? outcome();
  }

  async answer(response: QuestionResponse): Promise<WorkOutcome | undefined> {
    this.answerCalls.push(response);
    this.onAnswer?.(this, response);
    return this.snapshot.outcome;
  }

  async stop(): Promise<WorkOutcome | undefined> {
    this.stopCalls += 1;
    this.emit({
      phase: "finished",
      question: null,
      outcome: outcome({ status: "stopped" }),
      attempts: [{
        operation: "model",
        correlationId: "m1",
        status: "confirmed",
      }],
    });
    return this.snapshot.outcome;
  }

  async resume(): Promise<WorkOutcome> {
    return this.snapshot.outcome ?? outcome();
  }

  disposed = false;

  dispose(): void {
    this.disposed = true;
  }
}

const catalogLoader = vi.fn(async () => [
  {
    id: "gpt-4.1",
    label: "GPT-4.1",
    api: "openai-responses",
    efforts: [] as string[],
    maxOutputTokens: 32768,
    contextWindow: 1047576,
  },
  {
    id: "gpt-5.4-mini",
    label: "GPT-5.4 mini",
    api: "openai-responses",
    efforts: ["off", "low", "medium", "high", "xhigh"],
    maxOutputTokens: 128000,
    contextWindow: 400000,
  },
]);

const renderPanel = (host: FakeWorkHost, props: {
  initialTarget?: { kind: "entry" | "form" | "tool"; formName?: string };
} = {}) => {
  const factory = vi.fn(() => host as WorkHostLike);
  const utils = render(() => (
    <WorkPanel
      spaceId="default"
      catalogLoader={catalogLoader}
      hostFactory={factory}
      initialTarget={props.initialTarget}
    />
  ));
  return { ...utils, factory };
};

const submitPrompt = async (text: string) => {
  const textarea = screen.getByLabelText("Request", { selector: "textarea" });
  fireEvent.input(textarea, { target: { value: text } });
  fireEvent.click(screen.getByRole("button", { name: /Request/ }));
};

const confirmScopeIfShown = async () => {
  const button = await screen.findByRole("button", {
    name: "Start with this scope",
  }).catch(() => undefined);
  if (button) fireEvent.click(button);
};

describe("WorkPanel", () => {
  beforeEach(() => {
    setLocale("en");
    localStorage.clear();
    catalogLoader.mockClear();
  });

  it("shows the scope screen once, then starts and links confirmed changes to history", async () => {
    const host = new FakeWorkHost();
    host.onStart = (h) =>
      h.emit({
        phase: "finished",
        outcome: outcome({
          confirmed: [{
            changeId: "change-1",
            resource: "entry",
            id: "entry-1",
            revisionId: "rev-1",
            operation: "entry.create",
            actorKind: "",
            actorId: "",
          }],
        }),
        attempts: [
          {
            operation: "entry.create",
            correlationId: "run-1-op-1",
            status: "saved",
          },
        ],
      });
    renderPanel(host);

    await submitPrompt("Create a note about the sync");
    expect(await screen.findByText("Field Space")).toBeInTheDocument();
    expect(screen.getByText("Create entry")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Start with this scope" }),
    );

    expect(await screen.findByRole("heading", { name: "1 confirmed changes" }))
      .toBeInTheDocument();
    expect(host.startCalls).toHaveLength(1);
    expect(host.startCalls[0].prompt).toBe("Create a note about the sync");
    const detail = screen.getByRole("link", { name: "Details" });
    expect(detail).toHaveAttribute(
      "href",
      "/spaces/default/history?change=change-1",
    );
    expect(screen.getByText("Entry · entry.create")).toBeInTheDocument();
  });

  it("skips the scope screen when the saved scope matches", async () => {
    localStorage.setItem(
      "ugoite-work-scope:default:space",
      JSON.stringify({
        operations: ["entry.create", "entry.update"],
        forms: [],
      }),
    );
    const host = new FakeWorkHost();
    host.onStart = (h) => h.emit({ phase: "running", attempts: [] });
    renderPanel(host);

    await submitPrompt("Create a note");
    await waitFor(() => expect(host.startCalls).toHaveLength(1));
    expect(screen.queryByRole("button", { name: "Start with this scope" }))
      .not.toBeInTheDocument();
  });

  it("drives the effort slider: default until interaction, reset, and model switch", async () => {
    const host = new FakeWorkHost();
    renderPanel(host);

    fireEvent.click(screen.getByRole("button", { name: /Options/ }));
    const mini = await screen.findByRole("button", { name: "GPT-5.4 mini" });
    fireEvent.click(mini);

    const slider = await screen.findByLabelText("Reasoning and output");
    // Shown at the middle step, but still the provider default.
    expect(slider).toHaveAttribute(
      "aria-valuetext",
      "Default. Use arrow keys to choose.",
    );
    expect(screen.getByText("GPT-5.4 mini · Default · Confirm only"))
      .toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Back to default" }))
      .not.toBeInTheDocument();

    fireEvent.input(slider, { target: { value: "3" } });
    expect(slider).toHaveAttribute("aria-valuetext", "High");
    expect(screen.getByText("GPT-5.4 mini · High · Confirm only"))
      .toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Back to default" }));
    expect(slider).toHaveAttribute(
      "aria-valuetext",
      "Default. Use arrow keys to choose.",
    );

    // Enter on the slider makes the shown step (index 3) explicit.
    fireEvent.keyDown(slider, { key: "Enter" });
    expect(slider).toHaveAttribute("aria-valuetext", "High");

    // Switching models resets effort; a model without levels hides the slider.
    fireEvent.click(screen.getByRole("button", { name: "GPT-4.1" }));
    expect(screen.queryByLabelText("Reasoning and output"))
      .not.toBeInTheDocument();
    expect(
      screen.getByText("This model has no reasoning levels to choose."),
    ).toBeInTheDocument();
  });

  it("blocks submission with an out-of-range max token count", async () => {
    const host = new FakeWorkHost();
    renderPanel(host);
    fireEvent.click(screen.getByRole("button", { name: /Options/ }));
    fireEvent.click(
      await screen.findByRole("button", { name: "GPT-5.4 mini" }),
    );

    const tokens = screen.getByLabelText("Max output tokens");
    fireEvent.input(tokens, { target: { value: "999999" } });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Enter 16 to 128000.",
    );
    const textarea = screen.getByLabelText("Request", { selector: "textarea" });
    fireEvent.input(textarea, { target: { value: "Do the work" } });
    expect(screen.getByRole("button", { name: /Request/ })).toBeDisabled();
    expect(host.startCalls).toHaveLength(0);
  });

  it("answers a text question and shows the sourced read-only result", async () => {
    const host = new FakeWorkHost();
    host.onStart = (h) =>
      h.emit({
        phase: "waiting",
        question: QUESTION,
        attempts: [
          {
            operation: "entry.query",
            correlationId: "c1",
            status: "confirmed",
            resultCount: 2,
          },
        ],
      });
    host.onAnswer = (h, response) => {
      expect(response.action).toBe("answer");
      expect(response.value).toBe("Weekly review");
      h.emit({
        phase: "finished",
        question: null,
        outcome: outcome({
          answerText: "Two notes mention the sync.",
          sources: [{
            entryId: "entry-1",
            label: "Sync notes",
            summary: "Notes from the Monday sync.",
          } as never],
        }),
      });
    };
    const { container } = renderPanel(host);

    await submitPrompt("Summarize the sync notes");
    await confirmScopeIfShown();

    const title = await screen.findByRole("heading", { name: "Which title?" });
    expect(container.querySelector(".workQuestionPane")).not.toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(title));

    const answer = screen.getByRole("button", { name: "Answer and continue" });
    expect(answer).toBeDisabled();
    fireEvent.input(screen.getByLabelText(/Which title\?/), {
      target: { value: "  Weekly review  " },
    });
    expect(answer).toBeEnabled();
    fireEvent.click(answer);

    expect(await screen.findByRole("heading", { name: "Result" }))
      .toBeInTheDocument();
    expect(screen.getByText("Two notes mention the sync.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Sync notes" }));
    expect(screen.getByText("Notes from the Monday sync.")).toBeInTheDocument();
    const open = screen.getByRole("link", { name: "Open entry" });
    expect(open).toHaveAttribute("href", "/spaces/default/entries/entry-1");

    fireEvent.click(
      screen.getByRole("button", { name: "Request based on this result" }),
    );
    expect(screen.getByLabelText("Request", { selector: "textarea" }))
      .toHaveValue(
        "Two notes mention the sync.",
      );
  });

  it("keeps one-choice answers disabled until a choice is made", async () => {
    const host = new FakeWorkHost();
    host.onStart = (h) =>
      h.emit({
        phase: "waiting",
        question: {
          ...QUESTION,
          kind: "one",
          options: [
            { id: "short", label: "Short", detail: "One line" },
            { id: "long", label: "Detailed" },
          ],
        },
      });
    host.onAnswer = (h, response) => {
      expect(response.value).toBe("long");
      h.emit({
        phase: "finished",
        question: null,
        outcome: outcome({ answerText: "Done." }),
      });
    };
    renderPanel(host);

    await submitPrompt("Write it");
    await confirmScopeIfShown();
    await screen.findByRole("heading", { name: "Which title?" });
    const answer = screen.getByRole("button", { name: "Answer and continue" });
    expect(answer).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/Detailed/));
    expect(answer).toBeEnabled();
    fireEvent.click(answer);
    await waitFor(() => expect(host.answerCalls).toHaveLength(1));
  });

  it("pauses on later and reopens the same question", async () => {
    const host = new FakeWorkHost();
    host.onStart = (h) => h.emit({ phase: "waiting", question: QUESTION });
    host.onAnswer = (h, response) => {
      if (response.action === "later") {
        h.emit({
          phase: "waiting",
          question: { ...QUESTION, revision: 2 },
          outcome: outcome({ status: "waiting" }),
        });
        return;
      }
      h.emit({
        phase: "finished",
        question: null,
        outcome: outcome({ status: "partial", answerText: "Done anyway." }),
      });
    };
    renderPanel(host);

    await submitPrompt("Write it");
    await confirmScopeIfShown();
    await screen.findByRole("heading", { name: "Which title?" });

    fireEvent.click(screen.getByRole("button", { name: "Answer later" }));
    expect(await screen.findByRole("heading", { name: "Answer held" }))
      .toBeInTheDocument();
    expect(screen.getByText("Dependent steps are held")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Back to question" }));
    expect(await screen.findByRole("heading", { name: "Which title?" }))
      .toBeInTheDocument();

    fireEvent.input(screen.getByLabelText(/Which title\?/), {
      target: { value: "Later title" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Answer and continue" }),
    );
    await screen.findByRole("heading", { name: "Result" });
    expect(host.answerCalls.map((r) => [r.action, r.revision])).toEqual([
      ["later", 1],
      ["answer", 2],
    ]);
  });

  it("shows skipped questions in the finished view and stops on request", async () => {
    const host = new FakeWorkHost();
    host.onStart = (h) => h.emit({ phase: "waiting", question: QUESTION });
    host.onAnswer = (h, response) => {
      expect(response.action).toBe("skip");
      h.emit({
        phase: "finished",
        question: null,
        outcome: outcome({
          status: "partial",
          skipped: [{ questionId: "q1", revision: 2, targetId: "entry-1" }],
        }),
      });
    };
    renderPanel(host);

    await submitPrompt("Write it");
    await confirmScopeIfShown();
    await screen.findByRole("heading", { name: "Which title?" });
    fireEvent.click(screen.getByRole("button", { name: "Skip this one" }));

    expect(await screen.findByRole("heading", { name: "Skipped" }))
      .toBeInTheDocument();
  });

  it("stops the run from the running header", async () => {
    const host = new FakeWorkHost();
    host.onStart = (h) => h.emit({ phase: "running", attempts: [] });
    renderPanel(host);

    await submitPrompt("Long work");
    await confirmScopeIfShown();
    const stop = await screen.findByRole("button", { name: "Stop" });
    fireEvent.click(stop);
    await waitFor(() => expect(host.stopCalls).toBe(1));
  });

  it("positions the auto-selected first model at the middle effort step", async () => {
    // Catalog returns the reasoning model first: loading auto-selects
    // it without any user model click. The shown step must be the
    // middle level while the effort stays the provider default until
    // Enter commits the shown step.
    catalogLoader.mockResolvedValueOnce([
      {
        id: "gpt-5.4-mini",
        label: "GPT-5.4 mini",
        api: "openai-responses",
        efforts: ["off", "low", "medium", "high", "xhigh"],
        maxOutputTokens: 128000,
        contextWindow: 400000,
      },
      {
        id: "gpt-4.1",
        label: "GPT-4.1",
        api: "openai-responses",
        efforts: [],
        maxOutputTokens: 32768,
        contextWindow: 1047576,
      },
    ]);
    const host = new FakeWorkHost();
    renderPanel(host);

    fireEvent.click(screen.getByRole("button", { name: /Options/ }));
    const slider = await screen.findByLabelText("Reasoning and output");
    expect((slider as HTMLInputElement).value).toBe("2");
    expect(slider).toHaveAttribute(
      "aria-valuetext",
      "Default. Use arrow keys to choose.",
    );
    expect(screen.getByText("GPT-5.4 mini · Default · Confirm only"))
      .toBeInTheDocument();

    fireEvent.keyDown(slider, { key: "Enter" });
    expect(slider).toHaveAttribute("aria-valuetext", "Medium");
    expect(screen.getByText("GPT-5.4 mini · Medium · Confirm only"))
      .toBeInTheDocument();
  });

  it("recreates the host with new settings for a follow-up run", async () => {
    const contexts: Array<{ descriptor?: { id: string } }> = [];
    const created: FakeWorkHost[] = [];
    const factory = vi.fn(
      (context: { descriptor?: { id: string } }) => {
        contexts.push(context);
        const createdHost = new FakeWorkHost();
        const answer = created.length === 0 ? "First result" : "Second result";
        createdHost.onStart = (h) =>
          h.emit({
            phase: "finished",
            question: null,
            outcome: outcome({ answerText: answer }),
          });
        created.push(createdHost);
        return createdHost as unknown as WorkHostLike;
      },
    );
    render(() => (
      <WorkPanel
        spaceId="default"
        catalogLoader={catalogLoader}
        hostFactory={factory}
      />
    ));

    await submitPrompt("First ask");
    await confirmScopeIfShown();
    expect(await screen.findByText("First result")).toBeInTheDocument();
    expect(contexts).toHaveLength(1);
    expect(contexts[0].descriptor).toBeUndefined();

    fireEvent.click(
      screen.getByRole("button", { name: "Request based on this result" }),
    );
    fireEvent.click(screen.getByRole("button", { name: /Options/ }));
    fireEvent.click(
      await screen.findByRole("button", { name: "GPT-5.4 mini" }),
    );
    fireEvent.click(screen.getByRole("button", { name: /Request/ }));

    expect(await screen.findByText("Second result")).toBeInTheDocument();
    expect(factory).toHaveBeenCalledTimes(2);
    expect(contexts[1].descriptor?.id).toBe("gpt-5.4-mini");
    expect(created).toHaveLength(2);
    expect(created[0].disposed).toBe(true);
    expect(created[0].startCalls).toHaveLength(1);
    expect(created[1].startCalls).toHaveLength(1);
    expect(created[1].startCalls[0].prompt).toBe("First result");
  });

  it("sizes the desktop options popover against the viewport, not the anchor", () => {
    const css = readFileSync(join(process.cwd(), "src/app.css"), "utf8");
    expect(css).toMatch(
      /\.workOptionsPopover\s*\{[^}]*width:\s*min\(420px,\s*calc\(100vw - 32px\)\)/,
    );
    expect(css).toMatch(
      /\.workOptionsPopover\s*\{[^}]*max-width:\s*calc\(100vw - 32px\)/,
    );
    // Start-aligned: end alignment would push the 420px popover past
    // the viewport's left edge (trigger sits ~372px from the left).
    const desktopRule = css.match(/\.workOptionsPopover\s*\{([^}]*)\}/)?.[1] ??
      "";
    expect(desktopRule).toMatch(/inset-inline-start:\s*0;/);
    expect(desktopRule).not.toMatch(/inset-inline-end/);
  });
});
