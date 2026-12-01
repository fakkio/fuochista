/** The cloud port the core depends on: high level, no raw registers. */

export type StoveState = "off" | "starting" | "on" | "shutting_down" | "alarm" | "unknown";

export interface ValueRange {
  min: number;
  max: number;
}

/** Whether a value is an integer inside the range. */
export const inRange = (value: unknown, { min, max }: ValueRange): value is number =>
  Number.isInteger(value) && (value as number) >= min && (value as number) <= max;

/** The values a Stove accepts for each setpoint, inclusive. */
export interface StoveRanges {
  power: ValueRange;
  fan: ValueRange;
  waterTemperature: ValueRange;
}

export interface StoveInfo {
  id: string;
  name: string;
  /** The ranges the Stove's register map declares (`set_min`/`set_max`): not always right, so the core corrects them. */
  ranges: StoveRanges;
}

export interface StoveReading {
  state: StoveState;
  /** Raw `status_get`, kept for diagnosis. */
  statusCode: number;
  /** Raw `alarms_get`, 0 when there is no alarm. */
  alarmCode: number;
  power: number;
  fan: number;
  /** The Water temperature the Stove is set to hold (`temp_water_set`). */
  waterTemperature: number;
  /** The temperature the water actually is now (`temp_water_get`). */
  measuredWaterTemperature: number;
  /** Whether the Stove's built-in Chrono is switched on (`chrono_general_enable_set`). */
  chronoEnabled: boolean;
}

/** The values a write can change; absent fields are left alone. `on` switches the Stove on (true) or off (false). */
export interface StoveChanges {
  on?: boolean;
  power?: number;
  fan?: number;
  waterTemperature?: number;
  /** Switches the Stove's Chrono on or off. Only the core writes it, never a manual command or a Step. */
  chronoEnabled?: boolean;
}

export interface Cloud {
  listStoves(): Promise<StoveInfo[]>;
  readStatus(stoveId: string): Promise<StoveReading>;
  /** Writes the given fields and resolves once the cloud's write job completed (not once the Stove applied them). */
  write(stoveId: string, changes: StoveChanges): Promise<void>;
}

/** Maps `status_get` (py-agua-iot's table) and `alarms_get` to a Stove state. */
export function stateFromCodes(statusCode: number, alarmCode: number): StoveState {
  if (alarmCode !== 0) return "alarm";
  switch (statusCode) {
    case 0:
      return "off";
    case 1: // START
    case 2: // LOAD PELLETS
    case 3: // FLAME LIGHT
      return "starting";
    case 4: // ON
    case 5: // CLEANING FIRE-POT
    case 7: // ECO-STOP: paused on temperature, it relights by itself
      return "on";
    case 6: // CLEANING FINAL
      return "shutting_down";
    case 8: // PELLETS DEPLETED
    case 9: // IGNITION FAILED
    case 10: // ALARM
    case 11: // MEM.ALM
      return "alarm";
    default:
      return "unknown";
  }
}

/** A cloud call failed: unreachable, rejected, or a job that never completed. */
export class CloudError extends Error {}

/** The cloud could not be reached at all (network down, DNS, timeout). */
export class CloudUnreachableError extends CloudError {}
