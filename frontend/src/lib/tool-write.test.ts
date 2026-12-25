import { beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "./i18n";
import { UgoiteApiError } from "./ugoite-client/protocol";
import {
  commitToolWrite,
  inspectToolWriteOutcome,
  prepareToolWriteProposal,
  ToolWriteOutcomeUnknownError,
} from "./tool-write";

const mocks = vi.hoisted(() => ({
  callToolReadApi: vi.fn(),
  inspect: vi.fn(),
  protocolFetch: vi.fn(),
}));

vi.mock("./tool-api", () => ({
  callToolReadApi: mocks.callToolReadApi,
}));

vi.mock("./change-api", () => ({
  changeApi: { inspect: mocks.inspect },
}));

vi.mock("./ugoite-client/protocol", async () => {
  const actual = await vi.importActual<
    typeof import("./ugoite-client/protocol")
  >(
    "./ugoite-client/protocol",
  );
  return { ...actual, protocolFetch: mocks.protocolFetch };
});

const formId = "11111111-1111-4111-8111-111111111111";
const revisionId = "22222222-2222-4222-8222-222222222222";
const nextRevisionId = "33333333-3333-4333-8333-333333333333";
const run = { spaceId: "space-1", capability: "opaque-capability" };
const form = {
  id: formId,
  name: "Expenses",
  version: 4,
  fields: {
    Amount: { id: 100, type: "number", required: true, label: "Amount" },
    Note: { id: 101, type: "string", required: false, label: "Description" },
  },
};
const historicalForm = {
  ...form,
  version: 3,
  fields: {
    OldAmount: { id: 100, type: "number", required: true, label: "Old amount" },
  },
};

const mockCreateReads = () => {
  mocks.callToolReadApi.mockResolvedValue(form);
};

const prepareCreate = async () => {
  mockCreateReads();
  return await prepareToolWriteProposal(run, {
    operation: "tool.entries.create",
    arguments: {
      form_id: formId,
      form_version: 4,
      fields: [{ field_id: 100, value: 25 }],
      tags: ["travel"],
    },
  });
};

describe("Tool write proposals", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    setLocale("en");
    vi.stubGlobal("crypto", { randomUUID: () => "test-change-id" });
  });

  it("freezes a host-owned create request and resolves stable Field IDs to labels", async () => {
    const proposal = await prepareCreate();

    expect(proposal.changeId).toBe("test-change-id");
    expect(proposal.review).toMatchObject({
      operation: "tool.entries.create",
      formName: "Expenses",
      changes: [
        { label: "Amount", beforePresent: false, after: 25 },
        { label: "Tags", beforePresent: false, after: ["travel"] },
      ],
    });
    expect(Object.isFrozen(proposal)).toBe(true);
    expect(Object.isFrozen(proposal.args)).toBe(true);
    expect(Object.isFrozen(proposal.review.changes)).toBe(true);
  });

  it("rejects Tool supplied Change IDs and unknown or repeated Fields", async () => {
    mockCreateReads();
    await expect(prepareToolWriteProposal(run, {
      operation: "tool.entries.create",
      arguments: {
        form_id: formId,
        form_version: 4,
        change_id: "tool-chosen-id",
      },
    })).rejects.toThrow("unsupported fields");

    await expect(prepareToolWriteProposal(run, {
      operation: "tool.entries.create",
      arguments: {
        form_id: formId,
        form_version: 4,
        fields: [
          { field_id: 100, value: 25 },
          { field_id: 100, value: 50 },
        ],
      },
    })).rejects.toThrow("Tool field ID is invalid");

    await expect(prepareToolWriteProposal(run, {
      operation: "tool.entries.create",
      arguments: {
        form_id: formId,
        form_version: 4,
        fields: [{ field_id: 999, value: "forged" }],
      },
    })).rejects.toThrow("not in the selected Form");
  });

  it("requires the current patch base revision and reviews before-to-after values", async () => {
    mocks.callToolReadApi
      .mockResolvedValueOnce(form)
      .mockResolvedValueOnce({
        id: "entry-1",
        revision_id: revisionId,
        form_id: formId,
        form_definition: historicalForm,
        fields: { OldAmount: 10 },
        tags: ["old"],
      });

    const proposal = await prepareToolWriteProposal(run, {
      operation: "tool.entries.patch",
      arguments: {
        form_id: formId,
        form_version: 4,
        entry_id: "entry-1",
        base_revision_id: revisionId,
        fields: [{ field_id: 100, value: 25 }],
        tags: ["new"],
      },
    });

    expect(proposal.review.changes).toEqual([
      { label: "Amount", beforePresent: true, before: 10, after: 25 },
      { label: "Tags", beforePresent: true, before: ["old"], after: ["new"] },
    ]);
    expect(proposal.review.entryLabel).toBe("Amount: 10");

    mocks.callToolReadApi
      .mockResolvedValueOnce(form)
      .mockResolvedValueOnce({
        id: "entry-1",
        revision_id: nextRevisionId,
        form_id: formId,
        form_definition: historicalForm,
        fields: { OldAmount: 10 },
        tags: [],
      });
    await expect(prepareToolWriteProposal(run, {
      operation: "tool.entries.patch",
      arguments: {
        form_id: formId,
        form_version: 4,
        entry_id: "entry-1",
        base_revision_id: revisionId,
        fields: [{ field_id: 100, value: 25 }],
      },
    })).rejects.toThrow("Entry changed");
  });

  it("dispatches only the frozen host-approved coordinates and receipt", async () => {
    const proposal = await prepareCreate();
    mocks.protocolFetch.mockResolvedValue({
      id: "entry-1",
      revision_id: revisionId,
      change_id: proposal.changeId,
    });

    await expect(commitToolWrite(run, proposal)).resolves.toEqual({
      id: "entry-1",
      revision_id: revisionId,
      change_id: proposal.changeId,
    });
    expect(mocks.protocolFetch).toHaveBeenCalledWith(
      "tool.entries.create",
      { space_id: run.spaceId },
      expect.objectContaining({
        capability: run.capability,
        change_id: proposal.changeId,
        form_id: formId,
        fields: [{ field_id: 100, value: 25 }],
      }),
    );
  });

  it("inspects an unknown write result without replaying the mutation", async () => {
    const proposal = await prepareCreate();
    mocks.protocolFetch.mockRejectedValue(
      new UgoiteApiError({
        kind: "transport",
        message: "connection lost",
        operation: "tool.entries.create",
      }),
    );
    mocks.inspect.mockResolvedValue({
      change_id: proposal.changeId,
      change: {
        actor_principal_id: "principal-1",
        message: "Ugoite Tool operation",
        reverts_change_id: null,
        run_id: null,
        created_at_micros: 1,
      },
      target_visibility: "complete",
      summary: null,
      targets: [{
        form_id: formId,
        entry_id: "entry-1",
        before_revision_id: null,
        after_revision_id: nextRevisionId,
        operation: "upsert",
        fields: [],
      }],
      next_cursor: null,
    });

    await expect(commitToolWrite(run, proposal)).resolves.toEqual({
      id: "entry-1",
      revision_id: nextRevisionId,
      change_id: proposal.changeId,
    });
    expect(mocks.protocolFetch).toHaveBeenCalledTimes(1);
    expect(mocks.inspect).toHaveBeenCalledWith(run.spaceId, proposal.changeId, {
      limit: 10,
    });
  });

  it("does not inspect a typed rejected write", async () => {
    const proposal = await prepareCreate();
    const rejected = new UgoiteApiError({
      kind: "conflict",
      message: "revision changed",
      operation: proposal.operation,
      status: 409,
      code: "REVISION_CONFLICT",
    });
    mocks.protocolFetch.mockRejectedValue(rejected);

    await expect(commitToolWrite(run, proposal)).rejects.toBe(rejected);
    expect(mocks.inspect).not.toHaveBeenCalled();
    expect(mocks.protocolFetch).toHaveBeenCalledTimes(1);
  });

  it("keeps an uninspectable outcome unknown and does not send again", async () => {
    const proposal = await prepareCreate();
    mocks.protocolFetch.mockRejectedValue(new Error("network lost"));
    mocks.inspect.mockRejectedValue(new Error("history unavailable"));

    await expect(commitToolWrite(run, proposal)).rejects.toBeInstanceOf(
      ToolWriteOutcomeUnknownError,
    );
    await expect(inspectToolWriteOutcome(run, proposal)).resolves.toBeNull();
    expect(mocks.protocolFetch).toHaveBeenCalledTimes(1);
  });
});
