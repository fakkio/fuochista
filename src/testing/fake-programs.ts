import type { ActiveProgramState, ProgramSource } from "../core/core.ts";
import type { DayGroup } from "../programs/validate.ts";

export interface FakePrograms extends ProgramSource {
  /** Makes a Program of these day groups the Stove's Active Program. */
  activate(stoveId: string, dayGroups: DayGroup[], options?: { paused?: boolean }): void;
  setPaused(stoveId: string, paused: boolean): void;
}

export function createFakePrograms(): FakePrograms {
  const active = new Map<string, ActiveProgramState>();
  return {
    activeProgram: (stoveId) => active.get(stoveId) ?? null,
    activate(stoveId, dayGroups, { paused = false } = {}) {
      active.set(stoveId, { program: { dayGroups }, paused });
    },
    setPaused(stoveId, paused) {
      const a = active.get(stoveId);
      if (a) a.paused = paused;
    },
  };
}
