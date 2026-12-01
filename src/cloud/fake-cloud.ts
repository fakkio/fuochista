import { CloudUnreachableError, CloudError, stateFromCodes, type Cloud, type StoveChanges, type StoveInfo, type StoveRanges, type StoveReading } from "./cloud.ts";

type RawState = Omit<StoveReading, "state">;

export interface FakeCloud extends Cloud {
  /** How many status reads a Stove has received. */
  reads(stoveId: string): number;
  /** Every write attempted on a Stove, in order, including ignored ones and those that found the cloud unreachable. */
  writes(stoveId: string): StoveChanges[];
  setState(stoveId: string, changes: Partial<RawState>): void;
  setReachable(reachable: boolean): void;
  /** Puts a Stove back to its initial state: off, power 3, fan 3, water setpoint 70, Chrono off. */
  reset(stoveId: string): void;
  /** When true, writes complete at the cloud but the Stove doesn't apply them. */
  setIgnoreWrites(ignore: boolean): void;
}

const INITIAL: RawState = { statusCode: 0, alarmCode: 0, power: 3, fan: 3, waterTemperature: 70, measuredWaterTemperature: 40, chronoEnabled: false };
const STATUS_START = 1;
const STATUS_CLEANING_FINAL = 6;

/** The ranges the household Stove's register map declares (fan min 1, though 0 works). */
export const DECLARED_RANGES: StoveRanges = { power: { min: 1, max: 5 }, fan: { min: 1, max: 6 }, waterTemperature: { min: 55, max: 80 } };

/** A fake Stove; without ranges, it declares the household Stove's. */
export type FakeStove = Omit<StoveInfo, "ranges"> & { ranges?: StoveRanges };

/**
 * An in-memory cloud for tests and local development. A write switches the Stove to START
 * (on) or CLEANING FINAL (off) and sets its values; later tickets grow the full state machine.
 */
export function createFakeCloud(fakeStoves: FakeStove[] = [{ id: "fake-1", name: "Stove" }]): FakeCloud {
  const stoves: StoveInfo[] = fakeStoves.map((s) => ({ ranges: DECLARED_RANGES, ...s }));
  const states = new Map(stoves.map((s) => [s.id, { ...INITIAL }]));
  const readCounts = new Map<string, number>();
  const writeLog = new Map<string, StoveChanges[]>();
  let reachable = true;
  let ignoreWrites = false;

  const ensureReachable = () => {
    if (!reachable) throw new CloudUnreachableError("cloud unreachable");
  };

  const stateOf = (id: string) => {
    const s = states.get(id);
    if (!s) throw new CloudError(`unknown stove ${id}`);
    return s;
  };

  return {
    async listStoves() {
      ensureReachable();
      return stoves.map((s) => structuredClone(s));
    },
    async readStatus(stoveId) {
      ensureReachable();
      const s = stateOf(stoveId);
      readCounts.set(stoveId, (readCounts.get(stoveId) ?? 0) + 1);
      return { state: stateFromCodes(s.statusCode, s.alarmCode), ...s };
    },
    async write(stoveId, changes) {
      writeLog.set(stoveId, [...(writeLog.get(stoveId) ?? []), { ...changes }]);
      ensureReachable();
      const s = stateOf(stoveId);
      if (ignoreWrites) return;
      const { on, ...values } = changes;
      Object.assign(s, values);
      if (on !== undefined) s.statusCode = on ? STATUS_START : STATUS_CLEANING_FINAL;
    },
    reads: (id) => readCounts.get(id) ?? 0,
    writes: (id) => writeLog.get(id) ?? [],
    setState(id, changes) {
      Object.assign(stateOf(id), changes);
    },
    reset(id) {
      Object.assign(stateOf(id), INITIAL);
    },
    setReachable(value) {
      reachable = value;
    },
    setIgnoreWrites(value) {
      ignoreWrites = value;
    },
  };
}
