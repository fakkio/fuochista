import type { Cloud, StoveChanges, StoveReading, StoveState } from "../cloud/cloud.ts";
import { RANGES } from "../programs/validate.ts";
import type { Clock } from "./clock.ts";
import { silentNotifier, type Notification, type Notifier } from "../notify/notifier.ts";

const MIN = 60_000;
/** Read cadence: sparing when the Stove is off, closer while it is doing something. */
export const READ_INTERVAL_OFF_MS = 5 * MIN;
export const READ_INTERVAL_ACTIVE_MS = 2 * MIN;
/** On-demand reads closer than this to the last one reuse it, so taps and open tabs don't hammer the cloud. */
export const MIN_ON_DEMAND_READ_GAP_MS = 30_000;
/** A cloud silent for longer than this is reported to the household. */
export const CLOUD_OUTAGE_NOTICE_MS = 20 * MIN;
/** A command is checked by a read this long after it was written. */
export const CONFIRM_DELAY_MS = 30_000;
/** An ignition is confirmed when the Stove leaves OFF within this window; it is never retried. */
export const IGNITION_CONFIRM_WINDOW_MS = 5 * MIN;
/** While an ignition is unconfirmed, the Stove is read again at most this often. */
const IGNITION_RECHECK_MS = 2 * MIN;
const ACTIVE_STATES = new Set<StoveState>(["starting", "on", "shutting_down"]);

export interface StoveView {
  id: string;
  name: string;
  /** The last successful reading, kept while the cloud is unreachable. */
  reading: StoveReading | null;
  /** When `reading` was taken (epoch ms). */
  readAt: number | null;
  /** Why the last read failed, or null when it succeeded. */
  error: string | null;
  /** The last command sent to the Stove, and whether a read confirmed it. */
  command: CommandView | null;
}

export type CommandStatus = "pending" | "confirmed" | "failed";

export interface CommandView {
  changes: StoveChanges;
  status: CommandStatus;
  /** When the command was issued (epoch ms). */
  issuedAt: number;
}

/** A command that would put a value out of Fuochista's ranges, or that names nothing to change. */
export class InvalidCommandError extends Error {}

const VALUE_RANGES = { power: RANGES.power, fan: RANGES.fan, waterSetpoint: RANGES.waterTemperature } as const;

function validateChanges(changes: unknown): StoveChanges {
  if (typeof changes !== "object" || changes === null || Array.isArray(changes)) throw new InvalidCommandError("invalid command");
  const entries = Object.entries(changes);
  if (entries.length === 0) throw new InvalidCommandError("empty command");
  for (const [key, value] of entries) {
    if (key === "on") {
      if (typeof value !== "boolean") throw new InvalidCommandError("on must be true or false");
      continue;
    }
    const range = Object.hasOwn(VALUE_RANGES, key) ? VALUE_RANGES[key as keyof typeof VALUE_RANGES] : undefined;
    if (!range) throw new InvalidCommandError(`unknown field ${key}`);
    if (!Number.isInteger(value) || (value as number) < range.min || (value as number) > range.max) {
      throw new InvalidCommandError(`${key} must be an integer from ${range.min} to ${range.max}`);
    }
  }
  return { ...(changes as StoveChanges) };
}

/** Whether a reading shows a change applied: an ignition once the Stove left OFF, a shutdown once it is shutting down or off. */
function applied(reading: StoveReading | null, key: keyof StoveChanges, value: StoveChanges[keyof StoveChanges]): boolean {
  if (!reading) return false;
  if (key === "on") return value ? reading.state !== "off" : reading.state === "off" || reading.state === "shutting_down";
  return reading[key] === value;
}

/** Whether a reading already shows the Stove where a change would take it, so nothing needs writing. */
function alreadyThere(reading: StoveReading | null, key: keyof StoveChanges, value: StoveChanges[keyof StoveChanges]): boolean {
  if (!reading) return false;
  if (key === "on") return value ? reading.state === "starting" || reading.state === "on" : reading.state === "off" || reading.state === "shutting_down";
  return reading[key] === value;
}

type ChangeTest = typeof applied;

/** The part of `changes` for which `test` doesn't hold on the reading. */
function remaining(reading: StoveReading | null, changes: StoveChanges, test: ChangeTest): StoveChanges {
  const left: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(changes)) {
    if (!test(reading, key as keyof StoveChanges, value)) left[key] = value;
  }
  return left as StoveChanges;
}

/** A command is failed after this many confirming reads that couldn't reach the cloud: a failed read proves nothing, so it never triggers the retry. */
const MAX_FAILED_CONFIRM_READS = 2;

export interface CoreOptions {
  cloud: Cloud;
  clock: Clock;
  notifier?: Notifier;
  /** How long after a write its confirming read happens; the e2e run shortens it. */
  confirmDelayMs?: number;
}

export class UnknownStoveError extends Error {}

interface StoveSlot {
  view: StoveView;
  timer: unknown;
  inFlight: Promise<StoveView> | null;
  /** Whether the household was told about the alarm the Stove is in now. */
  alarmNotified: boolean;
  /** The command being confirmed: what is still meant to change, whether it was retried, its next check. */
  pendingCommand: { changes: StoveChanges; retried: boolean; failedReads: number; timer: unknown } | null;
}

export function createCore({ cloud, clock, notifier = silentNotifier, confirmDelayMs = CONFIRM_DELAY_MS }: CoreOptions) {
  const slots = new Map<string, StoveSlot>();
  let startTimer: unknown = null;
  let stopped = false;

  /** Notifications are best effort: a push failure never breaks a read. */
  const notify = (n: Notification) => void notifier.notify(n).catch(() => {});

  // The cloud is one per account: an outage is counted once, whichever Stove's read finds it.
  let lastCloudContact = clock.now();
  let outageNotified = false;

  function cloudAnswered() {
    lastCloudContact = clock.now();
    if (outageNotified) notify({ kind: "cloud_back", title: "Cloud di nuovo raggiungibile", body: "Il cloud della stufa risponde di nuovo." });
    outageNotified = false;
  }

  function cloudFailed() {
    if (outageNotified || clock.now() - lastCloudContact <= CLOUD_OUTAGE_NOTICE_MS) return;
    outageNotified = true;
    notify({
      kind: "cloud_down",
      title: "Cloud non raggiungibile",
      body: `Il cloud della stufa non risponde da oltre ${CLOUD_OUTAGE_NOTICE_MS / MIN} minuti. Se dura, riconfigura il Wi-Fi del modulo dall'app ufficiale.`,
    });
  }

  function noticeAlarm(slot: StoveSlot) {
    const { reading, name, id } = slot.view;
    const inAlarm = reading?.state === "alarm";
    if (inAlarm && !slot.alarmNotified) {
      notify({ kind: "alarm", tag: `alarm:${id}`, title: "Stufa in allarme", body: `${name}: allarme (codice ${reading.alarmCode}, stato ${reading.statusCode}).` });
    }
    slot.alarmNotified = inAlarm;
  }

  function schedule(slot: StoveSlot) {
    if (stopped) return;
    if (slot.timer !== null) clock.clearTimeout(slot.timer);
    // Fast only while the Stove is burning; off, alarm and unknown states change rarely.
    const active = ACTIVE_STATES.has(slot.view.reading?.state ?? "off");
    slot.timer = clock.setTimeout(() => {
      slot.timer = null;
      void read(slot);
    }, active ? READ_INTERVAL_ACTIVE_MS : READ_INTERVAL_OFF_MS);
  }

  /** Reads one Stove; concurrent requests share the read already in flight. */
  function read(slot: StoveSlot): Promise<StoveView> {
    slot.inFlight ??= (async () => {
      try {
        const reading = await cloud.readStatus(slot.view.id);
        slot.view = { ...slot.view, reading, readAt: clock.now(), error: null };
        cloudAnswered();
        noticeAlarm(slot);
      } catch (err) {
        slot.view = { ...slot.view, error: (err as Error).message };
        cloudFailed();
      } finally {
        slot.inFlight = null;
        schedule(slot);
      }
      return slot.view;
    })();
    return slot.inFlight;
  }

  /** Sends a write; a failure isn't fatal, since the confirming read finds the values missing and retries. */
  async function send(slot: StoveSlot, changes: StoveChanges) {
    try {
      await cloud.write(slot.view.id, changes);
      cloudAnswered();
    } catch {
      cloudFailed();
    }
  }

  function settle(slot: StoveSlot, status: CommandStatus) {
    const command = slot.view.command;
    slot.pendingCommand = null;
    if (!command) return;
    slot.view = { ...slot.view, command: { ...command, status } };
    if (status === "failed") {
      notify({
        kind: "command_unconfirmed",
        tag: `command:${slot.view.id}`,
        title: "Comando non confermato",
        body: `${slot.view.name}: la stufa non ha confermato il comando. Controlla lo stato.`,
      });
    }
  }

  function checkLater(slot: StoveSlot, ms: number) {
    const cmd = slot.pendingCommand;
    if (!cmd || stopped) return;
    cmd.timer = clock.setTimeout(() => void check(slot), ms);
  }

  /** Reads the Stove, then confirms the command, retries it once, keeps waiting for an ignition, or fails it. */
  async function check(slot: StoveSlot) {
    const cmd = slot.pendingCommand;
    if (!cmd) return;
    cmd.timer = null;
    await read(slot);
    if (slot.pendingCommand !== cmd) return; // a newer command took over meanwhile
    const deadline = slot.view.command!.issuedAt + IGNITION_CONFIRM_WINDOW_MS;
    const now = clock.now();
    if (slot.view.error !== null) {
      cmd.failedReads++;
      const waitingIgnition = cmd.changes.on === true && now < deadline;
      if (!waitingIgnition && cmd.failedReads >= MAX_FAILED_CONFIRM_READS) return settle(slot, "failed");
      return checkLater(slot, waitingIgnition ? Math.min(IGNITION_RECHECK_MS, deadline - now) : confirmDelayMs);
    }
    // Ignitions are never retried; everything else, shutdowns included, gets one retry.
    const { on, ...rest } = remaining(slot.view.reading, cmd.changes, applied);
    const ignitionLeft = on === true;
    const retryable: StoveChanges = on === false ? { ...rest, on } : rest;
    if (Object.keys(retryable).length > 0) {
      if (cmd.retried) return settle(slot, "failed");
      cmd.retried = true;
      await send(slot, retryable);
      return checkLater(slot, confirmDelayMs);
    }
    if (!ignitionLeft) return settle(slot, "confirmed");
    if (now >= deadline) return settle(slot, "failed");
    checkLater(slot, Math.min(IGNITION_RECHECK_MS, deadline - now));
  }

  async function start(): Promise<void> {
    try {
      const stoves = await cloud.listStoves();
      cloudAnswered();
      for (const s of stoves) {
        if (slots.has(s.id)) continue;
        slots.set(s.id, { view: { id: s.id, name: s.name, reading: null, readAt: null, error: null, command: null }, timer: null, inFlight: null, alarmNotified: false, pendingCommand: null });
      }
      await Promise.all([...slots.values()].map(read));
    } catch {
      cloudFailed();
      // The cloud is down at start-up: try to discover the Stoves again later.
      if (!stopped) startTimer = clock.setTimeout(() => void start(), READ_INTERVAL_OFF_MS);
    }
  }

  return {
    /** Discovers the account's Stoves, reads each once, then keeps reading at the cadence. */
    start,

    stop() {
      stopped = true;
      if (startTimer !== null) clock.clearTimeout(startTimer);
      for (const slot of slots.values()) {
        if (slot.timer !== null) clock.clearTimeout(slot.timer);
        if (slot.pendingCommand?.timer) clock.clearTimeout(slot.pendingCommand.timer);
      }
    },

    stoves(): StoveView[] {
      return [...slots.values()].map((s) => s.view);
    },

    /** Reads a Stove now (app opened, "refresh" pressed) unless the last read is fresh; the cadence restarts from a new read. */
    refresh(stoveId: string, { force = false } = {}): Promise<StoveView> {
      const slot = slots.get(stoveId);
      if (!slot) return Promise.reject(new UnknownStoveError(`unknown stove ${stoveId}`));
      const { readAt, error } = slot.view;
      const fresh = !force && error === null && readAt !== null && clock.now() - readAt < MIN_ON_DEMAND_READ_GAP_MS;
      return fresh ? Promise.resolve(slot.view) : read(slot);
    },

    /**
     * Sends a manual command: checked against Fuochista's ranges, written only where it differs from the
     * last reading, then confirmed by a read (one retry; an ignition waits up to 5 minutes instead).
     * Resolves once the write was sent; the outcome shows up in the Stove's `command`.
     */
    async command(stoveId: string, changes: unknown): Promise<CommandView> {
      const valid = validateChanges(changes);
      const slot = slots.get(stoveId);
      if (!slot) throw new UnknownStoveError(`unknown stove ${stoveId}`);
      if (slot.pendingCommand?.timer) clock.clearTimeout(slot.pendingCommand.timer);
      slot.pendingCommand = null;
      const toWrite = remaining(slot.view.reading, valid, alreadyThere);
      const nothingToDo = Object.keys(toWrite).length === 0;
      slot.view = { ...slot.view, command: { changes: valid, status: nothingToDo ? "confirmed" : "pending", issuedAt: clock.now() } };
      if (nothingToDo) return slot.view.command!;
      const cmd = { changes: toWrite, retried: false, failedReads: 0, timer: null as unknown };
      slot.pendingCommand = cmd;
      await send(slot, toWrite);
      if (slot.pendingCommand === cmd) checkLater(slot, confirmDelayMs);
      return slot.view.command!;
    },
  };
}

export type Core = ReturnType<typeof createCore>;
