import { createContext, useContext } from "solid-js";
import type { KonaseToolWork } from "~/lib/konase/tool-work";

export type SpaceShellContextValue = {
  bindToolWork(work: KonaseToolWork): () => void;
  openKonase(): void;
};

export const SpaceShellContext = createContext<SpaceShellContextValue>();

export const useSpaceShellContext = () => useContext(SpaceShellContext);
