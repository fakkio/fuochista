import type { Database } from "./db.ts";
import type { StoveMemory } from "./core/core.ts";

/** What the core remembers about each Stove, kept in SQLite so it survives restarts and redeploys. */
export function createStoveMemory(db: Database): StoveMemory {
  /** Sets one switch time (epoch ms), creating the Stove's row the first time. */
  const recordSwitch = (column: "last_ignition_at" | "last_shutdown_at") => (stoveId: string, at: number) => {
    db.prepare(
      `INSERT INTO stove_memory (stove_id, ${column}) VALUES (?, ?)
       ON CONFLICT (stove_id) DO UPDATE SET ${column} = excluded.${column}`,
    ).run(stoveId, at);
  };

  return {
    chronoSwitchedOff(stoveId) {
      const row = db.prepare("SELECT chrono_switched_off_at FROM stove_memory WHERE stove_id = ?").get(stoveId) as
        | { chrono_switched_off_at: string | null }
        | undefined;
      return row?.chrono_switched_off_at != null;
    },
    recordChronoSwitchedOff(stoveId) {
      db.prepare(
        `INSERT INTO stove_memory (stove_id, chrono_switched_off_at) VALUES (?, datetime('now'))
         ON CONFLICT (stove_id) DO UPDATE SET chrono_switched_off_at = COALESCE(chrono_switched_off_at, excluded.chrono_switched_off_at)`,
      ).run(stoveId);
    },
    lastSwitches(stoveId) {
      const row = db.prepare("SELECT last_ignition_at, last_shutdown_at FROM stove_memory WHERE stove_id = ?").get(stoveId) as
        | { last_ignition_at: number | null; last_shutdown_at: number | null }
        | undefined;
      return { ignitionAt: row?.last_ignition_at ?? null, shutdownAt: row?.last_shutdown_at ?? null };
    },
    recordIgnition: recordSwitch("last_ignition_at"),
    recordShutdown: recordSwitch("last_shutdown_at"),
  };
}
