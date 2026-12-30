import { createContext, useContext } from "solid-js";
import type { KonaseToolWork } from "~/lib/konase/tool-work";
import type { Space } from "~/lib/types";

export type SpaceShellContextValue = {
  bindToolWork(work: KonaseToolWork): () => void;
  openKonase(): void;
  spaces?: () => Space[];
};

export const SpaceShellContext = createContext<SpaceShellContextValue>();

export const useSpaceShellContext = () => useContext(SpaceShellContext);
