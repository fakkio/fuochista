import type { Database } from "./db.ts";
import type { StoveMemory } from "./core/core.ts";

/** What the core remembers about each Stove, kept in SQLite so it survives restarts and redeploys. */
export function createStoveMemory(db: Database): StoveMemory {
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
  };
}
