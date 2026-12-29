import type { Form } from "~/lib/types";

export type ToolDraftFormIdentity = Pick<Form, "id" | "name" | "version"> & {
  id: string;
};

/** A Tool draft held only for a same-tab handoff to its exact New Entry Form. */
export interface ToolDraftTransfer {
  spaceId: string;
  form: ToolDraftFormIdentity;
  files: Map<string, Uint8Array>;
  entrypoint: string;
}

const transfers = new Map<string, ToolDraftTransfer>();

const identityKey = (spaceId: string, form: ToolDraftFormIdentity) =>
  JSON.stringify([spaceId, form.id, form.name, form.version]);

const copyFiles = (files: ReadonlyMap<string, Uint8Array>) =>
  new Map([...files].map(([path, bytes]) => [path, bytes.slice()]));

const formIdentity = (
  form: Pick<Form, "id" | "name" | "version">,
): ToolDraftFormIdentity | undefined => {
  if (
    typeof form.id !== "string" || !form.id ||
    typeof form.name !== "string" || !form.name ||
    !Number.isSafeInteger(form.version) || form.version < 1
  ) return undefined;
  return { id: form.id, name: form.name, version: form.version };
};

export function stageToolDraftTransfer(
  spaceId: string,
  form: Pick<Form, "id" | "name" | "version">,
  files: ReadonlyMap<string, Uint8Array>,
  entrypoint: string,
): boolean {
  const identity = formIdentity(form);
  if (!spaceId || !identity || !entrypoint || files.size === 0) return false;
  transfers.set(identityKey(spaceId, identity), {
    spaceId,
    form: identity,
    files: copyFiles(files),
    entrypoint,
  });
  return true;
}

/** Returns an isolated copy while leaving an unconsumed transfer available. */
export function peekToolDraftTransfer(
  spaceId: string,
  form: Pick<Form, "id" | "name" | "version">,
): ToolDraftTransfer | undefined {
  const identity = formIdentity(form);
  if (!identity) return undefined;
  const transfer = transfers.get(identityKey(spaceId, identity));
  return transfer
    ? {
      spaceId: transfer.spaceId,
      form: { ...transfer.form },
      files: copyFiles(transfer.files),
      entrypoint: transfer.entrypoint,
    }
    : undefined;
}

/** Consumes only a transfer for the exact Space and resolved Form identity. */
export function consumeToolDraftTransfer(
  spaceId: string,
  form: Pick<Form, "id" | "name" | "version">,
): ToolDraftTransfer | undefined {
  const identity = formIdentity(form);
  if (!identity) return undefined;
  const key = identityKey(spaceId, identity);
  const transfer = transfers.get(key);
  if (!transfer) return undefined;
  transfers.delete(key);
  return {
    spaceId: transfer.spaceId,
    form: { ...transfer.form },
    files: copyFiles(transfer.files),
    entrypoint: transfer.entrypoint,
  };
}

/** Discards an unconsumed transfer when the user closes its restored picker. */
export function discardToolDraftTransfer(
  spaceId: string,
  form: Pick<Form, "id" | "name" | "version">,
): void {
  const identity = formIdentity(form);
  if (!identity) return;
  transfers.delete(identityKey(spaceId, identity));
}
