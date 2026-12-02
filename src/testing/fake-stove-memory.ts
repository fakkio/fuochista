import type { StoveMemory, StoveSwitches } from "../core/core.ts";

/** Remembers in memory only, so a restart forgets it all. Share one across two cores to simulate a restart. */
export function createFakeStoveMemory(): StoveMemory {
  const chronoOff = new Set<string>();
  const switches = new Map<string, StoveSwitches>();
  const switchesOf = (id: string) => switches.get(id) ?? { ignitionAt: null, shutdownAt: null };
  return {
    chronoSwitchedOff: (id) => chronoOff.has(id),
    recordChronoSwitchedOff: (id) => void chronoOff.add(id),
    lastSwitches: (id) => ({ ...switchesOf(id) }),
    recordIgnition: (id, at) => void switches.set(id, { ...switchesOf(id), ignitionAt: at }),
    recordShutdown: (id, at) => void switches.set(id, { ...switchesOf(id), shutdownAt: at }),
  };
}
