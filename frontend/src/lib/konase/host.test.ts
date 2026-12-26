import { describe, expect, it, vi } from "vitest";
import selectedContextFixture from "../../../../crates/ugoite-konase/fixtures/selected-context.json";
import * as protocol from "../ugoite-client/protocol";
import {
  type Capability,
  KonaseHost,
  KonaseMutationUnconfirmedError,
  KonaseWorkFailure,
  type WritePreview,
} from "./host";
import type { McpHost, McpRequest, McpResult } from "./mcp";
import type { ModelHost, ModelRequest, ModelResult } from "./model";
import { type KonaseToolWork, toolWorkFileUri } from "./tool-work";

const invokeKonaseOriginal = protocol.invokeKonase;

class ScriptedModel implements ModelHost {
  readonly requests: ModelRequest[] = [];

  constructor(private readonly responses: ModelResult[]) {}

  async callModel(request: ModelRequest): Promise<ModelResult> {
    this.requests.push(request);
    const response = this.responses.shift();
    if (!response) throw new Error("scripted model ran out of responses");
    return { ...response, request_id: request.request_id };
  }
}

class ScriptedMcp implements McpHost {
  readonly operations: string[] = [];
  readonly calls: Array<{ operation: string; workId: string }> = [];
  readonly requests: McpRequest[] = [];

  constructor(
    private readonly failSave = false,
    private readonly omitSaveReceipt = false,
    private readonly searchEffect: Capability["effect"] = "read",
    private readonly schemaReadResult?: {
      success: boolean;
      resource_contents: McpResult["resource_contents"];
    },
    private readonly schemaReadBarrier?: () => Promise<void>,
    private readonly onSchemaRead?: () => void,
  ) {}

  async capabilities(): Promise<Capability[]> {
    return [
      {
        name: "ugoite.search",
        description: "Search Ugoite entries",
        input_schema: {
          type: "object",
          properties: { q: { type: "string" } },
          required: ["q"],
        },
        effect: this.searchEffect,
      },
      {
        name: "resources/read",
        description: "Read an opaque resource",
        input_schema: {
          type: "object",
          properties: { uri: { type: "string" } },
          required: ["uri"],
          additionalProperties: false,
        },
        effect: "read",
      },
      {
        name: "ugoite.save",
        description: "Save an Entry",
        input_schema: {
          type: "object",
          properties: { content: { type: "string" } },
          required: ["content"],
          additionalProperties: false,
        },
        effect: "write",
      },
      {
        name: "ugoite.undo",
        description: "Undo Work changes",
        input_schema: {
          type: "object",
          additionalProperties: false,
        },
        effect: "write",
      },
    ];
  }

  async callMcp(request: McpRequest, workId: string): Promise<McpResult> {
    this.operations.push(request.operation);
    this.calls.push({ operation: request.operation, workId });
    this.requests.push(structuredClone(request));
    const search = request.operation === "ugoite.search";
    const schemaRead = request.operation === "resources/read" &&
      typeof request.arguments.uri === "string" &&
      request.arguments.uri.endsWith("/schema");
    if (schemaRead) {
      this.onSchemaRead?.();
      await this.schemaReadBarrier?.();
    }
    const success = !(this.failSave && request.operation === "ugoite.save");
    return {
      request_id: request.request_id,
      operation: request.operation,
      success: schemaRead ? this.schemaReadResult?.success ?? true : success,
      observation: search
        ? {
          id: "search-1",
          kind: "mcp",
          summary: "WebAssembly memo",
          facts: {},
          resource_references: [{
            uri: "ugoite://entry/1",
            label: "WebAssembly",
          }],
        }
        : undefined,
      resources: [],
      resource_contents: schemaRead
        ? this.schemaReadResult?.resource_contents ?? [{
          uri: String(request.arguments.uri),
          content: JSON.stringify({
            id: "form-7",
            name: "Safe Note",
            fields: {},
            _untrusted_content: true,
          }),
        }]
        : search
        ? []
        : [{ uri: "ugoite://entry/1", content: "WebAssembly memo body" }],
      structured_content: request.operation === "ugoite.save"
        ? this.omitSaveReceipt ? undefined : {
          id: "entry-1",
          uri: "ugoite://entry/entry-1",
          status: "created",
          _untrusted_content: true,
        }
        : request.operation === "ugoite.undo"
        ? {
          run_id: workId,
          reverted_change_count: 1,
          _untrusted_content: true,
        }
        : undefined,
      error: success ? undefined : "save failed",
    };
  }
}

class SelectedResourcesMcp extends ScriptedMcp {
  constructor(
    private readonly selected: Array<{
      requestedUri: string;
      returnedUri?: string;
      content: string | (() => string);
      success?: boolean | (() => boolean);
    }>,
    private readonly readBarrier?: () => Promise<void>,
  ) {
    super();
  }

  override async callMcp(
    request: McpRequest,
    workId: string,
  ): Promise<McpResult> {
    const uri = request.arguments.uri;
    const fixture = request.operation === "resources/read" &&
        typeof uri === "string"
      ? this.selected.find((item) => item.requestedUri === uri)
      : undefined;
    if (!fixture) return await super.callMcp(request, workId);
    this.operations.push(request.operation);
    this.calls.push({ operation: request.operation, workId });
    this.requests.push(structuredClone(request));
    await this.readBarrier?.();
    return {
      request_id: request.request_id,
      operation: request.operation,
      success: typeof fixture.success === "function"
        ? fixture.success()
        : fixture.success ?? true,
      resources: [],
      resource_contents: [{
        uri: fixture.returnedUri ?? fixture.requestedUri,
        content: typeof fixture.content === "function"
          ? fixture.content()
          : fixture.content,
      }],
    };
  }
}

class FailAfterSaveMcp extends ScriptedMcp {
  override async callMcp(
    request: McpRequest,
    workId: string,
  ): Promise<McpResult> {
    if (request.operation === "resources/read") {
      this.operations.push(request.operation);
      this.calls.push({ operation: request.operation, workId });
      this.requests.push(structuredClone(request));
      throw new Error("MCP authorization expired");
    }
    return await super.callMcp(request, workId);
  }
}

const toolWorkFixture = () => {
  const path = "runtime/index.html";
  const encoder = new TextEncoder();
  let snapshot = {
    version: 0,
    files: new Map([
      [path, encoder.encode("<p>Selected</p>")],
      ["source/other.md", encoder.encode("Unselected Work file")],
    ]) as ReadonlyMap<string, Uint8Array>,
  };
  const work: KonaseToolWork = {
    spaceId: "space-a",
    snapshot: () => snapshot,
    replaceFiles(version, files) {
      if (version !== snapshot.version) return false;
      snapshot = { version: version + 1, files };
      return true;
    },
  };
  return { path, work, encoder };
};

describe("Konase Tool authoring host", () => {
  it("requires Context send and one local file approval while keeping Knowledge unchanged", async () => {
    const { path, work } = toolWorkFixture();
    const model = new ScriptedModel([
      {
        request_id: "",
        tool_calls: [{ id: "read", name: "tool_work_read", arguments: { path } }],
      },
      {
        request_id: "",
        tool_calls: [{
          id: "edit",
          name: "tool_work_update",
          arguments: { path, content: "<p>Edited</p>" },
        }],
      },
      { request_id: "", text: "Work updated", tool_calls: [] },
    ]);
    const mcp = new ScriptedMcp();
    let resolvePreview!: (value: WritePreview) => void;
    const approval = new Promise<WritePreview>((resolve) => {
      resolvePreview = resolve;
    });
    const host = new KonaseHost({
      model, mcp, spaceId: "space-a", toolWork: work,
      onConfirmationRequired: resolvePreview,
    });
    await expect(host.submit("Edit")).rejects.toThrow(/review/i);
    const preview = await host.previewSelectedContext("Edit", [toolWorkFileUri(path)]);
    expect(preview.resources).toEqual([{ uri: toolWorkFileUri(path), content: "<p>Selected</p>" }]);
    expect(model.requests).toEqual([]);
    const pending = host.sendSelectedContext(preview.id);
    const proposal = await approval;
    expect(proposal.file).toEqual({
      action: "update", path, before: "<p>Selected</p>", after: "<p>Edited</p>",
    });
    expect(work.snapshot()?.version).toBe(0);
    expect(model.requests[0].tools.map(({ name }) => name).sort()).toEqual([
      "tool_work_create", "tool_work_delete", "tool_work_list", "tool_work_move",
      "tool_work_read", "tool_work_snapshot", "tool_work_update",
    ]);
    expect(JSON.stringify(model.requests[1])).toContain("<p>Selected</p>");
    expect(JSON.stringify(model.requests)).not.toContain("Unselected Work file");
    expect(host.resolveConfirmation(proposal.requestId, true)).toBe(true);
    expect(await pending).toMatchObject({ knowledge: "unchanged", undoAvailable: false });
    expect(work.snapshot()?.version).toBe(1);
    expect(mcp.calls).toEqual([]);
    expect(host.resolveConfirmation(proposal.requestId, true)).toBe(false);
  });

  it.each(["move", "delete"] as const)(
    "holds a proposed %s until approved and preserves the file when denied",
    async (action) => {
      const { path, work } = toolWorkFixture();
      const destination = "runtime/renamed.html";
      const mcp = new ScriptedMcp();
      let reviewed: {
        proposal: WritePreview;
        pathPresent: boolean;
        destinationPresent: boolean;
      } | undefined;
      const host = new KonaseHost({
        model: new ScriptedModel([{
          request_id: "",
          tool_calls: [{
            id: action,
            name: `tool_work_${action}`,
            arguments: action === "move" ? { path, destination } : { path },
          }],
        }, { request_id: "", text: "Work updated", tool_calls: [] }]),
        mcp,
        spaceId: "space-a",
        toolWork: work,
        onConfirmationRequired(proposal) {
          reviewed = {
            proposal,
            pathPresent: work.snapshot()?.files.has(path) === true,
            destinationPresent: work.snapshot()?.files.has(destination) === true,
          };
          host.resolveConfirmation(proposal.requestId, action === "move");
        },
      });
      const preview = await host.previewSelectedContext("Edit", [toolWorkFileUri(path)]);
      if (action === "move") {
        await expect(host.sendSelectedContext(preview.id)).resolves.toMatchObject({
          knowledge: "unchanged",
        });
        expect(work.snapshot()?.files.has(path)).toBe(false);
        expect(work.snapshot()?.files.has(destination)).toBe(true);
      } else {
        await expect(host.sendSelectedContext(preview.id)).rejects.toThrow(/not approved/i);
        expect(work.snapshot()?.files.has(path)).toBe(true);
      }
      expect(reviewed).toMatchObject({
        proposal: { file: { action, path } },
        pathPresent: true,
        destinationPresent: false,
      });
      expect(mcp.requests).toEqual([]);
    },
  );

  it("rejects changed Work before sending and rejects a stale proposal after approval", async () => {
    const { path, work, encoder } = toolWorkFixture();
    const model = new ScriptedModel([{
      request_id: "",
      tool_calls: [{
        id: "edit",
        name: "tool_work_update",
        arguments: { path, content: "<p>AI</p>" },
      }],
    }]);
    let resolvePreview!: (value: WritePreview) => void;
    const approval = new Promise<WritePreview>((resolve) => {
      resolvePreview = resolve;
    });
    const host = new KonaseHost({
      model, mcp: new ScriptedMcp(), spaceId: "space-a", toolWork: work,
      onConfirmationRequired: resolvePreview,
    });
    const edit = (value: string) => {
      const snapshot = work.snapshot()!;
      const next = new Map(snapshot.files);
      next.set(path, encoder.encode(value));
      expect(work.replaceFiles(snapshot.version, next)).toBe(true);
    };
    const stale = await host.previewSelectedContext("Edit", [toolWorkFileUri(path)]);
    edit("<p>Human 1</p>");
    await expect(host.sendSelectedContext(stale.id)).rejects.toThrow(/work changed/i);
    expect(model.requests).toEqual([]);
    const fresh = await host.previewSelectedContext("Edit", [toolWorkFileUri(path)]);
    const pending = host.sendSelectedContext(fresh.id);
    const proposal = await approval;
    edit("<p>Human 2</p>");
    expect(host.resolveConfirmation(proposal.requestId, true)).toBe(true);
    await expect(pending).rejects.toThrow(/work changed/i);
    expect(new TextDecoder().decode(work.snapshot()?.files.get(path))).toBe("<p>Human 2</p>");
  });
});

describe("Konase browser host", () => {
  it("previews only selected portable Context and starts the model only after confirmation", async () => {
    const [form, entry] = selectedContextFixture.selected;
    const formUri = form.uri;
    const entryUri = entry.uri;
    const model = new ScriptedModel([
      { request_id: "", text: "Selected resources summarized", tool_calls: [] },
    ]);
    const mcp = new SelectedResourcesMcp([
      {
        requestedUri: formUri,
        content: form.content,
      },
      {
        requestedUri: entryUri,
        content: entry.content,
      },
    ]);
    const host = new KonaseHost({ model, mcp, spaceId: "space-a" });

    const preview = await host.previewSelectedContext(
      "Explain the selected Form and Entry",
      [formUri, formUri, entryUri],
    );

    expect(mcp.requests.map((request) => request.arguments.uri)).toEqual([
      formUri,
      entryUri,
    ]);
    expect(preview.resources.map((resource) => resource.uri)).toEqual([
      formUri,
      entryUri,
    ]);
    expect(preview.resources[0].content).toContain("Expense");
    expect(preview.resources[1].content).toContain("amount: 125");
    expect(model.requests).toHaveLength(0);

    const turn = await host.sendSelectedContext(preview.id);
    expect(turn.outcome.summary).toBe("Selected resources summarized");
    expect(mcp.requests.map((request) => request.arguments.uri)).toEqual([
      formUri,
      entryUri,
      formUri,
      entryUri,
    ]);
    expect(model.requests[0].prompt).toContain(formUri);
    expect(model.requests[0].prompt).toContain(entryUri);
    expect(model.requests[0].prompt).toContain("amount: 125");
    expect(model.requests[0].prompt).not.toContain("unselected-entry");
  });

  it("counts supplied duplicate selections before de-duplicating their URIs", async () => {
    const resource = selectedContextFixture.selected[0];
    const model = new ScriptedModel([]);
    const acceptedMcp = new SelectedResourcesMcp([{
      requestedUri: resource.uri,
      content: resource.content,
    }]);
    const acceptedHost = new KonaseHost({
      model,
      mcp: acceptedMcp,
      spaceId: "space-a",
    });
    const preview = await acceptedHost.previewSelectedContext(
      "Explain this resource",
      Array(4).fill(resource.uri),
    );

    expect(preview.selectedUris).toEqual([resource.uri]);
    expect(acceptedMcp.requests).toHaveLength(1);

    const rejectedMcp = new SelectedResourcesMcp([]);
    const rejectedHost = new KonaseHost({
      model: new ScriptedModel([]),
      mcp: rejectedMcp,
      spaceId: "space-a",
    });
    await expect(
      rejectedHost.previewSelectedContext(
        "Explain this resource",
        Array(5).fill(resource.uri),
      ),
    ).rejects.toThrow("duplicate URIs count toward the limit");
    expect(rejectedMcp.requests).toHaveLength(0);
  });

  it("fails closed on a denied or mismatched selected resource before model dispatch", async () => {
    const id = "00000000-0000-0000-0000-0000000000c3";
    const uri = `ugoite://entry/${id}`;
    const projection = JSON.stringify({
      id,
      uri,
      form: "Note",
      content: "private selected content",
      _untrusted_content: true,
    });
    for (
      const fixture of [
        { requestedUri: uri, content: projection, success: false },
        {
          requestedUri: uri,
          returnedUri: "ugoite://entry/other",
          content: projection,
        },
        { requestedUri: uri, content: "not JSON" },
        {
          requestedUri: uri,
          content: JSON.stringify({
            id,
            uri,
            form: "Note",
            content: "private selected content",
            _untrusted_content: false,
          }),
        },
      ]
    ) {
      const model = new ScriptedModel([]);
      const host = new KonaseHost({
        model,
        mcp: new SelectedResourcesMcp([fixture]),
        spaceId: "space-a",
      });
      await expect(host.previewSelectedContext("Summarize", [uri])).rejects
        .toThrow();
      expect(model.requests).toHaveLength(0);
    }
  });

  it("drops a selected resource response after its Space generation is invalidated", async () => {
    const id = "00000000-0000-0000-0000-0000000000d4";
    const uri = `ugoite://entry/${id}`;
    let releaseRead!: () => void;
    const readBarrier = new Promise<void>((resolve) => releaseRead = resolve);
    const model = new ScriptedModel([]);
    const host = new KonaseHost({
      model,
      mcp: new SelectedResourcesMcp([{
        requestedUri: uri,
        content: JSON.stringify({
          id,
          uri,
          form: "Note",
          content: "stale Space content",
          _untrusted_content: true,
        }),
      }], () => readBarrier),
      spaceId: "space-a",
    });

    const preview = host.previewSelectedContext("Summarize", [uri]);
    await Promise.resolve();
    await Promise.resolve();
    host.cancelPending();
    releaseRead();
    await expect(preview).rejects.toThrow(/no longer active/i);
    expect(model.requests).toHaveLength(0);
  });

  it("does not send a prepared Context after its preview is invalidated", async () => {
    const id = "00000000-0000-0000-0000-0000000000e5";
    const uri = `ugoite://entry/${id}`;
    const model = new ScriptedModel([]);
    const host = new KonaseHost({
      model,
      mcp: new SelectedResourcesMcp([{
        requestedUri: uri,
        content: JSON.stringify({
          id,
          uri,
          form: "Note",
          content: "preview only",
          _untrusted_content: true,
        }),
      }]),
      spaceId: "space-a",
    });
    const preview = await host.previewSelectedContext("Summarize", [uri]);

    host.invalidateContextPreview();
    await expect(host.sendSelectedContext(preview.id)).rejects.toThrow(
      /no longer current/i,
    );
    expect(model.requests).toHaveLength(0);
  });

  it("rechecks MCP authorization before sending a confirmed Context", async () => {
    const id = "00000000-0000-0000-0000-0000000000f6";
    const uri = `ugoite://entry/${id}`;
    let reads = 0;
    const model = new ScriptedModel([]);
    const host = new KonaseHost({
      model,
      mcp: new SelectedResourcesMcp([{
        requestedUri: uri,
        content: JSON.stringify({
          id,
          uri,
          form: "Note",
          content: "authorized at preview time",
          _untrusted_content: true,
        }),
        success: () => ++reads === 1,
      }]),
      spaceId: "space-a",
    });
    const preview = await host.previewSelectedContext("Summarize", [uri]);

    await expect(host.sendSelectedContext(preview.id)).rejects.toThrow(
      /denied/i,
    );
    expect(reads).toBe(2);
    expect(model.requests).toHaveLength(0);
  });

  it("requires a fresh preview when selected resource content changes before send", async () => {
    const id = "00000000-0000-0000-0000-0000000000a7";
    const uri = `ugoite://entry/${id}`;
    let reads = 0;
    const model = new ScriptedModel([]);
    const host = new KonaseHost({
      model,
      mcp: new SelectedResourcesMcp([{
        requestedUri: uri,
        content: () =>
          JSON.stringify({
            id,
            uri,
            form: "Note",
            content: ++reads === 1 ? "preview content" : "changed content",
            _untrusted_content: true,
          }),
      }]),
      spaceId: "space-a",
    });
    const preview = await host.previewSelectedContext("Summarize", [uri]);

    await expect(host.sendSelectedContext(preview.id)).rejects.toThrow(
      /changed since preview/i,
    );
    expect(reads).toBe(2);
    expect(model.requests).toHaveLength(0);
  });

  it("completes the same search → resource read → answer path as the CLI", async () => {
    const progress: string[] = [];
    const model = new ScriptedModel([
      {
        request_id: "",
        tool_calls: [{
          id: "search-call",
          name: "ugoite.search",
          arguments: { q: "WebAssembly" },
        }],
      },
      {
        request_id: "",
        text: "1 memo found",
        tool_calls: [{
          id: "read-call",
          name: "resources/read",
          arguments: { uri: "ugoite://entry/1" },
        }],
      },
      { request_id: "", text: "WebAssembly memo confirmed", tool_calls: [] },
    ]);
    const mcp = new ScriptedMcp();
    const host = new KonaseHost({
      model,
      mcp,
      spaceId: "space-a",
      onProgress: (event) => {
        progress.push(
          event.kind === "mcp"
            ? `${event.kind}:${event.operation}`
            : event.kind,
        );
      },
    });

    const turn = await host.submit("Find and save the WebAssembly memo");

    expect(turn.outcome.summary).toBe("WebAssembly memo confirmed");
    expect(turn.knowledge).toBe("unchanged");
    expect(turn.undoAvailable).toBe(false);
    expect(mcp.operations).toEqual(["ugoite.search", "resources/read"]);
    expect(
      model.requests[0].tools.find((tool) => tool.name === "ugoite.search")
        ?.input_schema,
    ).toEqual({
      type: "object",
      properties: { q: { type: "string" } },
      required: ["q"],
    });
    expect(
      model.requests[0].tools.find((tool) => tool.name === "resources/read")
        ?.input_schema,
    ).toEqual({
      type: "object",
      properties: { uri: { type: "string" } },
      required: ["uri"],
      additionalProperties: false,
    });
    expect(progress).toEqual([
      "model",
      "mcp:ugoite.search",
      "model",
      "mcp:resources/read",
      "model",
      "complete",
      "knowledge",
    ]);
  });

  it("makes a successful save undoable and reuses its Work ID for undo", async () => {
    const model = new ScriptedModel([
      {
        request_id: "",
        tool_calls: [{
          id: "save-call",
          name: "ugoite.save",
          arguments: {
            form: "Entry",
            fields: { title: "Saved" },
          },
        }],
      },
      { request_id: "", text: "Entry saved", tool_calls: [] },
    ]);
    const mcp = new ScriptedMcp();
    const progress: string[] = [];
    const previews: WritePreview[] = [];
    const host = new KonaseHost({
      model,
      mcp,
      spaceId: "space-a",
      onConfirmationRequired: (preview) => {
        previews.push(preview);
        host.resolveConfirmation(preview.requestId, true);
      },
      onProgress: (event) => progress.push(event.kind),
    });

    const turn = await host.submit("Save this Entry");
    const undo = await host.undo(turn.workId);

    expect(turn.undoAvailable).toBe(true);
    expect(turn.knowledge).toBe("saved");
    expect(previews[0].action).toBe("create");
    expect(undo.success).toBe(true);
    expect(mcp.calls).toEqual([
      { operation: "ugoite.save", workId: turn.workId },
      { operation: "ugoite.undo", workId: turn.workId },
    ]);
    expect(progress).toContain("undo");
  });

  it("reports a failed save without offering undo", async () => {
    const model = new ScriptedModel([
      {
        request_id: "",
        tool_calls: [{
          id: "save-call",
          name: "ugoite.save",
          arguments: {
            form: "Entry",
            fields: { title: "Failed" },
          },
        }],
      },
      { request_id: "", text: "Save attempted", tool_calls: [] },
    ]);
    const host = new KonaseHost({
      model,
      mcp: new ScriptedMcp(true),
      spaceId: "space-a",
      onConfirmationRequired: (preview) => {
        queueMicrotask(() => host.resolveConfirmation(preview.requestId, true));
      },
    });

    const turn = await host.submit("Save this Entry");

    expect(turn.knowledge).toBe("write_failed");
    expect(turn.undoAvailable).toBe(false);
  });

  it("shows a safe per-call preview and dispatches the original arguments only after approval", async () => {
    const spaceId = "s".repeat(128);
    const argumentsValue = {
      form: "Note",
      fields: { title: "private note body", api_token: "secret-token-value" },
      tags: ["work"],
      extra_attributes: { source: "Konase" },
    };
    const model = new ScriptedModel([
      {
        request_id: "",
        tool_calls: [{
          id: "save-call",
          name: "ugoite.save",
          arguments: argumentsValue,
        }],
      },
      { request_id: "", text: "Entry saved", tool_calls: [] },
    ]);
    const mcp = new ScriptedMcp();
    let resolvePreview!: (preview: WritePreview) => void;
    const previewReady = new Promise<WritePreview>((resolve) => {
      resolvePreview = resolve;
    });
    const host = new KonaseHost({
      model,
      mcp,
      spaceId,
      onConfirmationRequired: resolvePreview,
    });

    const turnPromise = host.submit("Save the note");
    const preview = await previewReady;
    expect(mcp.calls).toHaveLength(0);
    expect(preview).toMatchObject({
      workId: expect.stringMatching(/^work-/),
      spaceId: `${"s".repeat(84)}… [omitted]`,
      operation: "ugoite.save",
      action: "create",
      form: "Note",
    });
    expect(preview.summary).toContain("title: text (17 chars)");
    expect(preview.summary).toContain("api_token: [hidden]");
    expect(preview.summary).not.toContain("private note body");
    expect(preview.summary).not.toContain("secret-token-value");

    expect(host.resolveConfirmation(preview.requestId, true)).toBe(true);
    const turn = await turnPromise;
    expect(turn.knowledge).toBe("saved");
    expect(turn.undoAvailable).toBe(true);
    expect(mcp.calls).toHaveLength(1);
    expect(mcp.requests[0]).toEqual({
      request_id: preview.requestId,
      server: "ugoite",
      operation: "ugoite.save",
      arguments: argumentsValue,
      effect: "write",
    });
    expect(host.resolveConfirmation(preview.requestId, true)).toBe(false);
  });

  it("denies a write without dispatch and consumes each approval once", async () => {
    const model = new ScriptedModel([
      {
        request_id: "",
        tool_calls: [{
          id: "save-call",
          name: "ugoite.save",
          arguments: { form: "Note", fields: { title: "x" } },
        }],
      },
      { request_id: "", text: "Entry saved", tool_calls: [] },
    ]);
    const mcp = new ScriptedMcp();
    let resolvePreview!: (preview: WritePreview) => void;
    const previewReady = new Promise<WritePreview>((resolve) => {
      resolvePreview = resolve;
    });
    const host = new KonaseHost({
      model,
      mcp,
      spaceId: "space-a",
      onConfirmationRequired: resolvePreview,
    });

    const turnPromise = host.submit("Save the note");
    const preview = await previewReady;
    expect(mcp.calls).toHaveLength(0);
    expect(host.resolveConfirmation("stale-request", true)).toBe(false);
    expect(host.resolveConfirmation(preview.requestId, false)).toBe(true);
    await expect(turnPromise).rejects.toThrow(/not approved/);
    expect(host.resolveConfirmation(preview.requestId, true)).toBe(false);
    expect(mcp.calls).toHaveLength(0);
  });

  it("denies a write when no confirmation UI is registered", async () => {
    const model = new ScriptedModel([{
      request_id: "",
      tool_calls: [{
        id: "save-call",
        name: "ugoite.save",
        arguments: { form: "Note", fields: { title: "x" } },
      }],
    }]);
    const mcp = new ScriptedMcp();
    const host = new KonaseHost({ model, mcp, spaceId: "space-a" });

    await expect(host.submit("Save the note")).rejects.toThrow(/not approved/);
    expect(mcp.calls).toHaveLength(0);
  });

  it("cancels a pending approval on disposal and ignores a late approve", async () => {
    const model = new ScriptedModel([
      {
        request_id: "",
        tool_calls: [{
          id: "save-call",
          name: "ugoite.save",
          arguments: { form: "Note", fields: { title: "x" } },
        }],
      },
    ]);
    const mcp = new ScriptedMcp();
    let resolvePreview!: (preview: WritePreview) => void;
    const previewReady = new Promise<WritePreview>((resolve) => {
      resolvePreview = resolve;
    });
    const host = new KonaseHost({
      model,
      mcp,
      spaceId: "space-a",
      onConfirmationRequired: resolvePreview,
    });
    const turnPromise = host.submit("Save the note");
    const preview = await previewReady;

    host.dispose();
    await expect(turnPromise).rejects.toThrow();
    expect(host.resolveConfirmation(preview.requestId, true)).toBe(false);
    expect(mcp.calls).toHaveLength(0);
  });

  it("does not dispatch an approved write when disposal races WASM effect authorization", async () => {
    let finishAuthorization!: (effect: unknown) => void;
    let markAuthorizationStarted!: () => void;
    const authorizationStarted = new Promise<void>((resolve) => {
      markAuthorizationStarted = resolve;
    });
    const authorization = new Promise<unknown>((resolve) => {
      finishAuthorization = resolve;
    });
    let effectCalls = 0;
    const invokeKonaseSpy = vi.spyOn(protocol, "invokeKonase")
      .mockImplementation(
        async <T>(
          action: Parameters<typeof protocol.invokeKonase>[0],
          value?: unknown,
        ): Promise<T> => {
          if (action === "konase.resolve_effect") {
            effectCalls += 1;
            if (effectCalls === 2) {
              markAuthorizationStarted();
              return await authorization as T;
            }
          }
          return await invokeKonaseOriginal<T>(action, value);
        },
      );

    try {
      const model = new ScriptedModel([{
        request_id: "",
        tool_calls: [{
          id: "save-call",
          name: "ugoite.save",
          arguments: { form: "Note", fields: { title: "x" } },
        }],
      }]);
      const mcp = new ScriptedMcp();
      const host = new KonaseHost({
        model,
        mcp,
        spaceId: "space-a",
        onConfirmationRequired: (preview) => {
          host.resolveConfirmation(preview.requestId, true);
        },
      });
      const turn = host.submit("Save the note");

      await authorizationStarted;
      host.dispose();
      finishAuthorization("write");

      await expect(turn).rejects.toThrow(/no longer active/);
      expect(effectCalls).toBe(2);
      expect(mcp.calls).toHaveLength(0);
    } finally {
      invokeKonaseSpy.mockRestore();
    }
  });

  it("does not dispatch a write if its progress listener disposes the Host", async () => {
    const model = new ScriptedModel([{
      request_id: "",
      tool_calls: [{
        id: "save-call",
        name: "ugoite.save",
        arguments: { form: "Note", fields: { title: "x" } },
      }],
    }]);
    const mcp = new ScriptedMcp();
    const host = new KonaseHost({
      model,
      mcp,
      spaceId: "space-a",
      onConfirmationRequired: (preview) => {
        host.resolveConfirmation(preview.requestId, true);
      },
    });
    host.subscribeProgress((progress) => {
      if (progress.kind === "mcp" && progress.operation === "ugoite.save") {
        host.dispose();
      }
    });

    await expect(host.submit("Save the note")).rejects.toThrow(
      /no longer active/,
    );
    expect(mcp.calls).toHaveLength(0);
  });

  it("fails closed for an unlisted model-requested capability", async () => {
    const model = new ScriptedModel([{
      request_id: "",
      tool_calls: [{ id: "other", name: "ugoite.unknown", arguments: {} }],
    }]);
    const mcp = new ScriptedMcp();
    const host = new KonaseHost({ model, mcp, spaceId: "space-a" });

    await expect(host.submit("Run an unknown tool")).rejects.toThrow(
      /unlisted/,
    );
    expect(mcp.calls).toHaveLength(0);
  });

  it("fails closed when tools/list does not declare search read-only", async () => {
    const model = new ScriptedModel([{
      request_id: "",
      tool_calls: [{
        id: "search",
        name: "ugoite.search",
        arguments: { q: "x" },
      }],
    }]);
    const mcp = new ScriptedMcp(false, false, "write");
    const host = new KonaseHost({ model, mcp, spaceId: "space-a" });

    await expect(host.submit("Search")).rejects.toThrow(/not read-only/);
    expect(mcp.calls).toHaveLength(0);
  });

  it("resolves an omitted Form name before approving a complete field-map replacement", async () => {
    const formName = "N".repeat(97);
    const schemaUri = "ugoite://entry/entry-7/schema";
    const argumentsValue = {
      id: "entry-7",
      fields: { title: "Replacement title" },
    };
    const model = new ScriptedModel([
      {
        request_id: "",
        tool_calls: [{
          id: "update-call",
          name: "ugoite.save",
          arguments: argumentsValue,
        }],
      },
      { request_id: "", text: "Entry updated", tool_calls: [] },
    ]);
    const mcp = new ScriptedMcp(false, false, "read", {
      success: true,
      resource_contents: [{
        uri: schemaUri,
        content: JSON.stringify({
          id: "form-7",
          name: formName,
          fields: {},
          _untrusted_content: true,
        }),
      }],
    });
    const previews: WritePreview[] = [];
    const host = new KonaseHost({
      model,
      mcp,
      spaceId: "space-a",
      onConfirmationRequired: (preview) => {
        previews.push(preview);
        host.resolveConfirmation(preview.requestId, true);
      },
    });

    const turn = await host.submit("Update this Entry");

    expect(previews[0]).toMatchObject({
      workId: turn.workId,
      action: "update",
      spaceId: "space-a",
      form: `${"N".repeat(84)}… [omitted]`,
      entryId: "entry-7",
    });
    expect(previews[0].summary).not.toContain("space-a");
    expect(previews[0].summary).not.toContain("entry-7");
    expect(previews[0].summary).toContain(
      "replace the complete structured field map",
    );
    expect(mcp.operations).toEqual(["resources/read", "ugoite.save"]);
    expect(mcp.requests[0]).toMatchObject({
      operation: "resources/read",
      arguments: { uri: "ugoite://entry/entry-7/schema" },
      effect: "read",
    });
    expect(mcp.requests[1].arguments).toEqual(argumentsValue);
  });

  it("does not request approval or save when the existing Form cannot be resolved", async () => {
    const model = new ScriptedModel([{
      request_id: "",
      tool_calls: [{
        id: "update-call",
        name: "ugoite.save",
        arguments: { id: "entry-7", fields: { title: "Replacement" } },
      }],
    }]);
    const uri = "ugoite://entry/entry-7/schema";
    const mcp = new ScriptedMcp(false, false, "read", {
      success: false,
      resource_contents: [{ uri, content: "{}" }],
    });
    let approvalCount = 0;
    const host = new KonaseHost({
      model,
      mcp,
      spaceId: "space-a",
      onConfirmationRequired: () => approvalCount++,
    });

    await expect(host.submit("Update Entry")).rejects.toThrow(
      /could not be safely resolved/,
    );
    expect(approvalCount).toBe(0);
    expect(mcp.operations).toEqual(["resources/read"]);
    expect(model.requests).toHaveLength(1);
  });

  it("rejects malformed schema projections before approval or save", async () => {
    const uri = "ugoite://entry/entry-7/schema";
    const malformedContents = [
      { uri, content: "{" },
      {
        uri,
        content: JSON.stringify({
          id: "form-7",
          name: "Note",
          _untrusted_content: true,
        }),
      },
      {
        uri,
        content: JSON.stringify({
          id: "",
          name: "Note",
          fields: {},
          _untrusted_content: true,
        }),
      },
      {
        uri,
        content: JSON.stringify({
          id: "form-7",
          name: "Note",
          fields: [],
          _untrusted_content: true,
        }),
      },
      {
        uri: "ugoite://entry/other/schema",
        content: JSON.stringify({
          id: "form-7",
          name: "Note",
          fields: {},
          _untrusted_content: true,
        }),
      },
    ];

    for (const content of malformedContents) {
      const model = new ScriptedModel([{
        request_id: "",
        tool_calls: [{
          id: "update-call",
          name: "ugoite.save",
          arguments: { id: "entry-7", fields: { title: "Replacement" } },
        }],
      }]);
      const mcp = new ScriptedMcp(false, false, "read", {
        success: true,
        resource_contents: [content],
      });
      let approvalCount = 0;
      const host = new KonaseHost({
        model,
        mcp,
        spaceId: "space-a",
        onConfirmationRequired: () => approvalCount++,
      });

      await expect(host.submit("Update Entry")).rejects.toThrow(
        /could not be safely resolved/,
      );
      expect(approvalCount).toBe(0);
      expect(mcp.operations).toEqual(["resources/read"]);
    }
  });

  it("discards a schema read that returns after the Host is disposed", async () => {
    let finishRead!: () => void;
    let markReadStarted!: () => void;
    const readStarted = new Promise<void>((resolve) => {
      markReadStarted = resolve;
    });
    const readBarrier = new Promise<void>((resolve) => {
      finishRead = resolve;
    });
    const model = new ScriptedModel([{
      request_id: "",
      tool_calls: [{
        id: "update-call",
        name: "ugoite.save",
        arguments: { id: "entry-7", fields: { title: "Replacement" } },
      }],
    }]);
    const mcp = new ScriptedMcp(
      false,
      false,
      "read",
      undefined,
      () => readBarrier,
      markReadStarted,
    );
    let approvalCount = 0;
    const host = new KonaseHost({
      model,
      mcp,
      spaceId: "space-a",
      onConfirmationRequired: () => approvalCount++,
    });
    const turn = host.submit("Update Entry");

    await readStarted;
    host.dispose();
    finishRead();
    await expect(turn).rejects.toThrow(/no longer active/);
    expect(approvalCount).toBe(0);
    expect(mcp.operations).toEqual(["resources/read"]);
  });

  it("preserves a confirmed save and its Undo when a later write is denied", async () => {
    const model = new ScriptedModel([
      {
        request_id: "",
        tool_calls: [{
          id: "save-a",
          name: "ugoite.save",
          arguments: { form: "Note", fields: { title: "A" } },
        }],
      },
      {
        request_id: "",
        tool_calls: [{
          id: "save-b",
          name: "ugoite.save",
          arguments: { form: "Note", fields: { title: "B" } },
        }],
      },
      { request_id: "", text: "Done", tool_calls: [] },
    ]);
    const mcp = new ScriptedMcp();
    let resolveSecondPreview!: (preview: WritePreview) => void;
    const secondPreviewReady = new Promise<WritePreview>((resolve) => {
      resolveSecondPreview = resolve;
    });
    let confirmationCount = 0;
    const host = new KonaseHost({
      model,
      mcp,
      spaceId: "space-a",
      onConfirmationRequired: (preview) => {
        confirmationCount += 1;
        if (confirmationCount === 1) {
          host.resolveConfirmation(preview.requestId, true);
        } else {
          resolveSecondPreview(preview);
        }
      },
    });
    const turnPromise = host.submit("Save two notes");
    const secondPreview = await secondPreviewReady;
    expect(mcp.calls.filter((call) => call.operation === "ugoite.save"))
      .toHaveLength(1);
    expect(mcp.calls[0].workId).toBe(secondPreview.workId);
    expect(host.resolveConfirmation(secondPreview.requestId, false)).toBe(true);
    const failure = await turnPromise.catch((cause) => cause);
    expect(failure).toBeInstanceOf(KonaseWorkFailure);
    expect(failure).toMatchObject({
      partial: {
        workId: secondPreview.workId,
        knowledge: "saved",
        undoAvailable: true,
      },
      reason: expect.objectContaining({
        message: "Konase write was not approved",
      }),
    });
    expect(mcp.calls.filter((call) => call.operation === "ugoite.save"))
      .toHaveLength(1);
  });

  it("preserves a confirmed save and its Undo when a later read loses authorization", async () => {
    const model = new ScriptedModel([
      {
        request_id: "",
        tool_calls: [{
          id: "save-call",
          name: "ugoite.save",
          arguments: { form: "Note", fields: { title: "Saved first" } },
        }],
      },
      {
        request_id: "",
        tool_calls: [{
          id: "read-call",
          name: "resources/read",
          arguments: {
            uri: "ugoite://entry/00000000-0000-0000-0000-000000000001",
          },
        }],
      },
    ]);
    const mcp = new FailAfterSaveMcp();
    const host = new KonaseHost({
      model,
      mcp,
      spaceId: "space-a",
      onConfirmationRequired: (preview) => {
        host.resolveConfirmation(preview.requestId, true);
      },
    });

    const failure = await host.submit("Save, then read the entry").catch(
      (cause) => cause,
    );

    expect(failure).toBeInstanceOf(KonaseWorkFailure);
    expect(failure).toMatchObject({
      partial: { knowledge: "saved", undoAvailable: true },
      reason: expect.objectContaining({ message: "MCP authorization expired" }),
    });
    expect(mcp.calls.map((call) => call.operation)).toEqual([
      "ugoite.save",
      "resources/read",
    ]);
  });

  it("does not report saved or undoable when a save receipt is missing", async () => {
    const model = new ScriptedModel([
      {
        request_id: "",
        tool_calls: [{
          id: "save-call",
          name: "ugoite.save",
          arguments: { form: "Note", fields: { title: "x" } },
        }],
      },
      { request_id: "", text: "Save attempted", tool_calls: [] },
    ]);
    const mcp = new ScriptedMcp(false, true);
    const host = new KonaseHost({
      model,
      mcp,
      spaceId: "space-a",
      onConfirmationRequired: (preview) => {
        host.resolveConfirmation(preview.requestId, true);
      },
    });

    const failure = await host.submit("Save the note").catch((cause) => cause);
    expect(failure).toBeInstanceOf(KonaseMutationUnconfirmedError);
    expect(failure).toMatchObject({
      mutationOutcome: "receipt_invalid",
      mutationCode: "MUTATION_RECEIPT_INVALID",
    });
    expect(mcp.calls.filter((call) => call.operation === "ugoite.save"))
      .toHaveLength(1);
  });

  it("marks a lost MCP write response as unknown", async () => {
    const model = new ScriptedModel([
      {
        request_id: "",
        tool_calls: [{
          id: "save-call",
          name: "ugoite.save",
          arguments: { form: "Note", fields: { title: "x" } },
        }],
      },
      { request_id: "", text: "Save attempted", tool_calls: [] },
    ]);
    const mcp = new ScriptedMcp();
    const callMcp = mcp.callMcp.bind(mcp);
    mcp.callMcp = async (request, workId) => {
      if (request.operation === "ugoite.save") {
        throw new Error("connection reset after request dispatch");
      }
      return await callMcp(request, workId);
    };
    const host = new KonaseHost({
      model,
      mcp,
      spaceId: "space-a",
      onConfirmationRequired: (preview) => {
        host.resolveConfirmation(preview.requestId, true);
      },
    });

    const failure = await host.submit("Save the note").catch((cause) => cause);
    expect(failure).toBeInstanceOf(KonaseMutationUnconfirmedError);
    expect(failure).toMatchObject({
      mutationOutcome: "unknown",
      mutationCode: "MUTATION_OUTCOME_UNKNOWN",
    });
  });

  it("requires separate approval for model Undo and clears Undo availability", async () => {
    const model = new ScriptedModel([
      {
        request_id: "",
        tool_calls: [{
          id: "save-call",
          name: "ugoite.save",
          arguments: { form: "Note", fields: { title: "x" } },
        }],
      },
      {
        request_id: "",
        tool_calls: [{ id: "undo-call", name: "ugoite.undo", arguments: {} }],
      },
      { request_id: "", text: "Change undone", tool_calls: [] },
    ]);
    const mcp = new ScriptedMcp();
    const previews: WritePreview[] = [];
    const host = new KonaseHost({
      model,
      mcp,
      spaceId: "space-a",
      onConfirmationRequired: (preview) => {
        previews.push(preview);
        host.resolveConfirmation(preview.requestId, true);
      },
    });

    const turn = await host.submit("Save then undo");
    expect(previews.map((preview) => preview.operation)).toEqual([
      "ugoite.save",
      "ugoite.undo",
    ]);
    expect(previews[1].workId).toBe(turn.workId);
    expect(previews[1].summary).not.toContain(turn.workId);
    expect(turn.knowledge).toBe("unchanged");
    expect(turn.undoAvailable).toBe(false);
    expect(mcp.calls.map((call) => call.operation)).toEqual([
      "ugoite.save",
      "ugoite.undo",
    ]);
  });
});
