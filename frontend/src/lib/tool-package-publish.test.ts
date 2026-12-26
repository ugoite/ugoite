import { beforeEach, describe, expect, it } from "vitest";
import {
  clearToolPackagePublishJournal,
  loadToolPackagePublishJournal,
  saveToolPackagePublishJournal,
  type ToolPackagePublishJournal,
} from "./tool-package";

const journal = (
  overrides: Partial<ToolPackagePublishJournal> = {},
): ToolPackagePublishJournal => ({
  version: 1,
  spaceId: "space-one",
  accountId: "account-one",
  formId: "form-one",
  formVersion: 3,
  packageFieldName: "Package",
  originEntryId: "entry-one",
  entryId: "entry-one",
  baseRevisionId: "revision-one",
  attemptId: "attempt-one",
  changeId: "change-one",
  rootDigest: `sha256:${"a".repeat(64)}`,
  expiresAtMicros: 123456,
  ...overrides,
});

describe("Tool Package publish journal", () => {
  beforeEach(() => sessionStorage.clear());

  it("round-trips the journal for its account, Space, Form, and origin Entry", () => {
    const value = journal();
    saveToolPackagePublishJournal(value);

    expect(
      loadToolPackagePublishJournal(
        value.accountId,
        value.spaceId,
        value.formId,
        value.originEntryId,
      ),
    ).toEqual(value);

    clearToolPackagePublishJournal(value);
    expect(
      loadToolPackagePublishJournal(
        value.accountId,
        value.spaceId,
        value.formId,
        value.originEntryId,
      ),
    ).toBeUndefined();
  });

  it("keeps accounts and new or existing Entry drafts in separate slots", () => {
    const firstAccount = journal();
    const secondAccount = journal({
      accountId: "account-two",
      attemptId: "attempt-two",
    });
    const newEntryDraft = journal({
      originEntryId: null,
      entryId: "new-entry",
      baseRevisionId: null,
      attemptId: "attempt-new-entry",
    });
    saveToolPackagePublishJournal(firstAccount);
    saveToolPackagePublishJournal(secondAccount);
    saveToolPackagePublishJournal(newEntryDraft);

    expect(sessionStorage.length).toBe(3);
    expect(
      loadToolPackagePublishJournal(
        firstAccount.accountId,
        firstAccount.spaceId,
        firstAccount.formId,
        firstAccount.originEntryId,
      ),
    ).toEqual(firstAccount);
    expect(
      loadToolPackagePublishJournal(
        secondAccount.accountId,
        secondAccount.spaceId,
        secondAccount.formId,
        secondAccount.originEntryId,
      ),
    ).toEqual(secondAccount);
    expect(
      loadToolPackagePublishJournal(
        newEntryDraft.accountId,
        newEntryDraft.spaceId,
        newEntryDraft.formId,
        newEntryDraft.originEntryId,
      ),
    ).toEqual(newEntryDraft);
  });

  it("rejects a malformed stored journal", () => {
    const value = journal();
    saveToolPackagePublishJournal(value);
    const key = sessionStorage.key(0);
    expect(key).not.toBeNull();
    sessionStorage.setItem(key!, JSON.stringify({ ...value, changeId: 12 }));

    expect(() =>
      loadToolPackagePublishJournal(
        value.accountId,
        value.spaceId,
        value.formId,
        value.originEntryId,
      )
    ).toThrow("Tool Package publication journal is invalid");
  });
});
