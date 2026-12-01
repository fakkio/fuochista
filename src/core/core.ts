import { inRange, type Cloud, type StoveChanges, type StoveRanges, type StoveReading, type StoveState, type ValueRange } from "../cloud/cloud.ts";
import { MIN_ON_OFF_GAP_MINUTES, type DayGroup } from "../programs/validate.ts";
import type { Clock } from "./clock.ts";
import { silentNotifier, type Notification, type Notifier } from "../notify/notifier.ts";
import { occurrencesBetween, type StepOccurrence } from "./steps.ts";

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
/** States in which the Stove counts as switched on, for the gap between ignition and shutdown. */
const BURNING_STATES = new Set<StoveState>(["starting", "on"]);
/** Ignition and shutdown must be at least this far apart, in both directions: the same gap Programs are validated against. */
export const MIN_ON_OFF_GAP_MS = MIN_ON_OFF_GAP_MINUTES * MIN;
/** At most this many writes reach the cloud in any rolling hour, across the account. */
export const MAX_WRITES_PER_HOUR = 20;
const HOUR = 60 * MIN;
/** A Step that can't be applied is tried again this often... */
export const STEP_RETRY_MS = 2 * MIN;
/** ...for this long after its time, then it is a Skipped Step. A "switch off" Step is tried until it succeeds. */
export const STEP_GRACE_MS = 15 * MIN;

export interface StoveView {
  id: string;
  name: string;
  /** The values Fuochista lets Programs and commands set on this Stove: its declared ranges, corrected. */
  ranges: StoveRanges;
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

/**
 * Fuochista's corrections to the ranges a Stove's register map declares: the map says fan min 1,
 * but 0 (fan off) is accepted by the cloud and the Stove, and wanted (docs/platform.md).
 */
const RANGE_OVERRIDES: { [K in keyof StoveRanges]?: Partial<ValueRange> } = { fan: { min: 0 } };

/** A Stove's declared ranges with Fuochista's corrections applied. */
function correctedRanges(declared: StoveRanges): StoveRanges {
  const corrected = (key: keyof StoveRanges) => ({ ...declared[key], ...RANGE_OVERRIDES[key] });
  return { power: corrected("power"), fan: corrected("fan"), waterTemperature: corrected("waterTemperature") };
}

/**
 * Why an untrusted field and value don't fit the Stove's ranges, or null when they do.
 * A field with no range (the Chrono's flag included, which only the core writes) is unknown.
 */
function rangeProblem(key: string, value: unknown, ranges: StoveRanges): string | null {
  const range = Object.hasOwn(ranges, key) ? ranges[key as keyof StoveRanges] : undefined;
  if (!range) return `unknown field ${key}`;
  return inRange(value, range) ? null : `${key} must be an integer from ${range.min} to ${range.max}`;
}

/** A command that would put a value out of the Stove's ranges, or that names nothing to change. */
export class InvalidCommandError extends Error {}

function validateChanges(changes: unknown, ranges: StoveRanges): StoveChanges {
  if (typeof changes !== "object" || changes === null || Array.isArray(changes)) throw new InvalidCommandError("invalid command");
  const entries = Object.entries(changes);
  if (entries.length === 0) throw new InvalidCommandError("empty command");
  for (const [key, value] of entries) {
    if (key === "on") {
      if (typeof value !== "boolean") throw new InvalidCommandError("on must be true or false");
      continue;
    }
    const problem = rangeProblem(key, value, ranges);
    if (problem) throw new InvalidCommandError(problem);
  }
  return { ...(changes as StoveChanges) };
}

export type RefusalReason = "too_soon" | "wrong_state" | "alarm" | "rate_limit";

/** A valid command that a Stove protection blocks; `message` tells the household why. */
export class CommandRefusedError extends Error {
  readonly reason: RefusalReason;
  constructor(reason: RefusalReason, message: string) {
    super(message);
    this.reason = reason;
  }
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

/** A Stove's Active Program, as far as running its Steps goes. */
export interface ActiveProgramState {
  program: { dayGroups: DayGroup[] };
  paused: boolean;
}

/** The Program port: which Program each Stove follows. Read at every Step, so edits apply at once. */
export interface ProgramSource {
  activeProgram(stoveId: string): ActiveProgramState | null;
}

const switchesOff = (o: StepOccurrence) => o.changes.on === false;

/** The memory port: what the core must remember about each Stove across restarts. */
export interface StoveMemory {
  /** Whether Fuochista has already switched this Stove's Chrono off once. */
  chronoSwitchedOff(stoveId: string): boolean;
  recordChronoSwitchedOff(stoveId: string): void;
  /** When this Stove was last switched on and off (epoch ms), so the gap between them survives a restart. */
  lastSwitches(stoveId: string): StoveSwitches;
  recordIgnition(stoveId: string, at: number): void;
  recordShutdown(stoveId: string, at: number): void;
}

export interface StoveSwitches {
  ignitionAt: number | null;
  shutdownAt: number | null;
}

/** Remembers in memory only: for tests, and a restart forgets it all. Share one across two cores to simulate a restart. */
export function inMemoryStoveMemory(): StoveMemory {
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

export interface CoreOptions {
  cloud: Cloud;
  clock: Clock;
  notifier?: Notifier;
  /** Where the Active Programs come from; without it the core runs no Steps. */
  programs?: ProgramSource;
  /** Where the core remembers each Stove across restarts; without it, it forgets them at every start. */
  memory?: StoveMemory;
  /** How long after a write its confirming read happens; the e2e run shortens it. */
  confirmDelayMs?: number;
  /** The gap between ignition and shutdown; only the e2e run on the fake cloud shortens it. */
  minOnOffGapMs?: number;
}

export class UnknownStoveError extends Error {}

/** A command being confirmed: what is still meant to change, whether it was retried, its next check. */
interface PendingCommand {
  changes: StoveChanges;
  retried: boolean;
  failedReads: number;
  timer: unknown;
}

/** A Step being applied. */
interface StepRun {
  occurrence: StepOccurrence;
  /** When it becomes a Skipped Step; never for a "switch off" Step. */
  deadline: number;
  /** The next attempt, while waiting to try again. */
  timer: unknown;
  /** The command it sent, while that is being confirmed. */
  command: PendingCommand | null;
}

interface StoveSlot {
  view: StoveView;
  timer: unknown;
  inFlight: Promise<StoveView> | null;
  /** Whether the household was told about the alarm the Stove is in now. */
  alarmNotified: boolean;
  /** The command being confirmed. */
  pendingCommand: PendingCommand | null;
  /** The Step being applied. */
  step: StepRun | null;
  /** When the Stove was last switched on or off, by Fuochista or (as a read revealed) from outside. */
  lastIgnitionAt: number | null;
  lastShutdownAt: number | null;
  /** Whether this run already wrote the Chrono off, so a switch-off that didn't take is not repeated until a restart. */
  chronoSwitchOffSent: boolean;
  /** Whether the household was told about the Chrono being on again now. */
  chronoNotified: boolean;
}

export function createCore({ cloud, clock, notifier = silentNotifier, programs, memory = inMemoryStoveMemory(), confirmDelayMs = CONFIRM_DELAY_MS, minOnOffGapMs = MIN_ON_OFF_GAP_MS }: CoreOptions) {
  const slots = new Map<string, StoveSlot>();
  let startTimer: unknown = null;
  let stopped = false;
  // Steps are looked for once a minute, in the interval since the previous look: none before start-up.
  let tickTimer: unknown = null;
  let lastTick: number | null = null;

  /** Notifications are best effort: a push failure never breaks a read. */
  const notify = (n: Notification) => void notifier.notify(n).catch(() => {});

  // The cloud is one per account: an outage is counted once, whichever Stove's read finds it.
  let lastCloudContact = clock.now();
  let outageNotified = false;

  // Writes are capped per account, since the account is what the cloud would block.
  let writeTimes: number[] = [];
  let capNotified = false;

  function writesLeft() {
    const now = clock.now();
    writeTimes = writeTimes.filter((t) => now - t < HOUR);
    if (writeTimes.length < MAX_WRITES_PER_HOUR) capNotified = false;
    return MAX_WRITES_PER_HOUR - writeTimes.length;
  }

  function capReached() {
    if (capNotified) return;
    capNotified = true;
    notify({
      kind: "write_cap",
      title: "Limite di comandi raggiunto",
      body: `Inviati ${MAX_WRITES_PER_HOUR} comandi nell'ultima ora: i prossimi sono bloccati finché non si libera spazio.`,
    });
  }

  /** Records an ignition or shutdown, in the slot and in the memory, so a restart still knows it. */
  function recordIgnition(slot: StoveSlot, at: number) {
    slot.lastIgnitionAt = at;
    memory.recordIgnition(slot.view.id, at);
  }

  function recordShutdown(slot: StoveSlot, at: number) {
    slot.lastShutdownAt = at;
    memory.recordShutdown(slot.view.id, at);
  }

  /** Records ignitions and shutdowns a read reveals, unless Fuochista sent them since the previous read. */
  function noticeSwitch(slot: StoveSlot, before: StoveReading | null, beforeAt: number | null) {
    const after = slot.view.reading;
    if (!after) return;
    const now = clock.now();
    if (!before || beforeAt === null) {
      // First read (start-up, restart): what happened while the service was down is unknown, so a Stove
      // caught mid-switch counts as having just switched, whatever the memory says.
      if (after.state === "starting") recordIgnition(slot, now);
      if (after.state === "shutting_down") recordShutdown(slot, now);
      return;
    }
    const wasBurning = BURNING_STATES.has(before.state);
    const isBurning = BURNING_STATES.has(after.state);
    if (!wasBurning && isBurning && (slot.lastIgnitionAt ?? -Infinity) < beforeAt) recordIgnition(slot, now);
    const isStopped = after.state === "off" || after.state === "shutting_down";
    if (wasBurning && isStopped && (slot.lastShutdownAt ?? -Infinity) < beforeAt) recordShutdown(slot, now);
  }

  /** Throws when a protection blocks writing `changes` now. */
  function guard(slot: StoveSlot, changes: StoveChanges) {
    const state = slot.view.reading?.state ?? null;
    const now = clock.now();
    const minutes = Math.round(minOnOffGapMs / MIN);
    if (state === "alarm" && !(changes.on === false && Object.keys(changes).length === 1)) {
      throw new CommandRefusedError("alarm", "La stufa è in allarme: è permesso solo lo spegnimento.");
    }
    if (changes.on === true) {
      if (state !== "off") throw new CommandRefusedError("wrong_state", "La stufa si può accendere solo quando è spenta.");
      if (slot.lastShutdownAt !== null && now - slot.lastShutdownAt < minOnOffGapMs) {
        throw new CommandRefusedError("too_soon", `Devono passare almeno ${minutes} minuti dallo spegnimento.`);
      }
    }
    if (changes.on === false && slot.lastIgnitionAt !== null && now - slot.lastIgnitionAt < minOnOffGapMs) {
      throw new CommandRefusedError("too_soon", `Devono passare almeno ${minutes} minuti dall'accensione.`);
    }
    if (writesLeft() <= 0) {
      capReached();
      throw new CommandRefusedError("rate_limit", `Limite di ${MAX_WRITES_PER_HOUR} comandi all'ora raggiunto: riprova più tardi.`);
    }
  }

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

  /**
   * Keeps the Chrono from competing with the Programs: switches it off the first time, then only watches it.
   * The switch-off counts as done, and is never written again, once a read shows the Chrono off.
   */
  async function noticeChrono(slot: StoveSlot) {
    const { reading, id, name } = slot.view;
    if (!reading) return;
    if (memory.chronoSwitchedOff(id)) {
      // Switched back on from the official app or the panel: the household decides, Fuochista only tells them.
      if (reading.chronoEnabled && !slot.chronoNotified) {
        notify({
          kind: "chrono_enabled",
          tag: `chrono:${id}`,
          title: "Chrono riattivato",
          body: `${name}: il Chrono della stufa è di nuovo acceso e si sovrappone ai Programmi. Spegnilo dall'app ufficiale o dal pannello.`,
        });
      }
      slot.chronoNotified = reading.chronoEnabled;
      return;
    }
    if (!reading.chronoEnabled) return memory.recordChronoSwitchedOff(id);
    // A command or Step under way keeps the Stove: the switch-off waits for a later read.
    if (slot.chronoSwitchOffSent || slot.pendingCommand || slot.step) return;
    let cmd: PendingCommand | null;
    try {
      cmd = begin(slot, { chronoEnabled: false });
    } catch (err) {
      if (err instanceof CommandRefusedError) return; // a protection holds it back: try again at a later read
      throw err;
    }
    slot.chronoSwitchOffSent = true;
    if (cmd) await dispatch(slot, cmd);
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
        const { reading: before, readAt: beforeAt } = slot.view;
        slot.view = { ...slot.view, reading, readAt: clock.now(), error: null };
        cloudAnswered();
        noticeSwitch(slot, before, beforeAt);
        noticeAlarm(slot);
        await noticeChrono(slot);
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

  /** Sends a write; a failure isn't fatal, since the confirming read finds the values missing and retries. Over the cap it sends nothing. */
  async function send(slot: StoveSlot, changes: StoveChanges) {
    if (writesLeft() <= 0) return capReached(); // a safety net: guard() already refused commands and retries over the cap
    writeTimes.push(clock.now());
    if (changes.on === true) recordIgnition(slot, clock.now());
    if (changes.on === false) recordShutdown(slot, clock.now());
    try {
      await cloud.write(slot.view.id, changes);
      cloudAnswered();
    } catch {
      cloudFailed();
    }
  }

  function settle(slot: StoveSlot, status: CommandStatus) {
    const command = slot.view.command;
    const pending = slot.pendingCommand;
    slot.pendingCommand = null;
    if (!command) return;
    slot.view = { ...slot.view, command: { ...command, status } };
    const run = slot.step;
    if (run && run.command === pending) {
      run.command = null;
      if (status === "confirmed") slot.step = null;
      else stepFailed(slot, run);
    }
    if (status === "failed") {
      // Fuochista's own Chrono switch-off says so: nobody in the household sent it.
      const chrono = command.changes.chronoEnabled === false;
      notify({
        kind: "command_unconfirmed",
        tag: `command:${slot.view.id}`,
        title: chrono ? "Chrono non spento" : "Comando non confermato",
        body: chrono
          ? `${slot.view.name}: il Chrono della stufa non si è spento. Spegnilo dall'app ufficiale o dal pannello.`
          : `${slot.view.name}: la stufa non ha confermato il comando. Controlla lo stato.`,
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
      // The confirming read may have found the Stove in alarm: a retry obeys the protections like a new command.
      try {
        guard(slot, retryable);
      } catch (err) {
        if (err instanceof CommandRefusedError) return settle(slot, "failed");
        throw err;
      }
      await send(slot, retryable);
      return checkLater(slot, confirmDelayMs);
    }
    if (!ignitionLeft) return settle(slot, "confirmed");
    if (now >= deadline) return settle(slot, "failed");
    checkLater(slot, Math.min(IGNITION_RECHECK_MS, deadline - now));
  }

  /**
   * Makes `changes` the Stove's command, writing only where it differs from the last reading.
   * Returns what must be sent, or null when the Stove is already there. Throws when a protection refuses it.
   */
  function begin(slot: StoveSlot, changes: StoveChanges): PendingCommand | null {
    const toWrite = remaining(slot.view.reading, changes, alreadyThere);
    // An ignition or shutdown sent after the last read makes that reading's on/off stale: don't trust it to skip one.
    const lastSwitch = Math.max(slot.lastIgnitionAt ?? -Infinity, slot.lastShutdownAt ?? -Infinity);
    if (changes.on !== undefined && slot.view.readAt !== null && lastSwitch >= slot.view.readAt) toWrite.on = changes.on;
    const nothingToDo = Object.keys(toWrite).length === 0;
    if (!nothingToDo) guard(slot, toWrite); // a refused command leaves the previous one being confirmed
    if (slot.pendingCommand?.timer) clock.clearTimeout(slot.pendingCommand.timer);
    // A Chrono switch-off left unconfirmed is tried again at a later read, so taking over never loses it.
    if (slot.pendingCommand?.changes.chronoEnabled === false) slot.chronoSwitchOffSent = false;
    slot.pendingCommand = null;
    slot.view = { ...slot.view, command: { changes, status: nothingToDo ? "confirmed" : "pending", issuedAt: clock.now() } };
    if (nothingToDo) return null;
    const cmd: PendingCommand = { changes: toWrite, retried: false, failedReads: 0, timer: null };
    slot.pendingCommand = cmd;
    return cmd;
  }

  /** Writes a command begun by `begin`, then waits to confirm it. */
  async function dispatch(slot: StoveSlot, cmd: PendingCommand) {
    await send(slot, cmd.changes);
    if (slot.pendingCommand === cmd) checkLater(slot, confirmDelayMs);
  }

  /** Applies a Step: reads the Stove first, so a change made at the panel since the last read is overwritten as written. */
  async function applyStep(slot: StoveSlot, run: StepRun) {
    run.timer = null;
    if (!followedProgram(slot)) return dropStep(slot); // paused or deactivated since the Step came due
    await read(slot);
    if (slot.step !== run) return;
    if (slot.view.error !== null) return stepFailed(slot, run);
    let cmd: PendingCommand | null;
    try {
      cmd = begin(slot, run.occurrence.changes);
    } catch (err) {
      if (err instanceof CommandRefusedError) return stepFailed(slot, run);
      throw err;
    }
    if (!cmd) {
      slot.step = null;
      return;
    }
    run.command = cmd;
    await dispatch(slot, cmd);
  }

  /** Tries a Step again later, or past its grace window gives it up as a Skipped Step. */
  function stepFailed(slot: StoveSlot, run: StepRun) {
    if (stopped) return;
    const now = clock.now();
    if (now >= run.deadline) {
      slot.step = null;
      return stepSkipped(slot, run.occurrence);
    }
    run.timer = clock.setTimeout(() => void applyStep(slot, run), Math.min(STEP_RETRY_MS, run.deadline - now));
  }

  function stepSkipped(slot: StoveSlot, occurrence: StepOccurrence, why?: string) {
    notify({
      kind: "skipped_step",
      tag: `step:${slot.view.id}`,
      title: "Passo saltato",
      body: `${slot.view.name}: il passo delle ${occurrence.time} non è stato applicato${why ? `: ${why}` : ""}.`,
    });
  }

  /** Whether a Step sets a value its Stove doesn't accept (its ranges changed since the Program was saved). */
  function outOfRange(slot: StoveSlot, occurrence: StepOccurrence) {
    return Object.entries(occurrence.changes).some(([key, value]) => key !== "on" && rangeProblem(key, value, slot.view.ranges) !== null);
  }

  /** The Program a Stove follows now, or null when it has none or it is paused. */
  function followedProgram(slot: StoveSlot) {
    const active = programs?.activeProgram(slot.view.id);
    return active && !active.paused ? active.program : null;
  }

  function dropStep(slot: StoveSlot) {
    if (slot.step?.timer) clock.clearTimeout(slot.step.timer);
    slot.step = null;
  }

  /** Starts the Steps that came due since the previous look, for every Stove that follows an unpaused Program. */
  function tick() {
    tickTimer = null;
    const now = clock.now();
    const from = lastTick ?? now;
    lastTick = now;
    for (const slot of slots.values()) {
      const program = followedProgram(slot);
      if (!program) continue;
      const before = slot.step;
      for (const occurrence of occurrencesBetween(program.dayGroups, from, now)) takeStep(slot, occurrence, now);
      // Only the last Step that came due is applied: after a clock jump, the earlier ones gave way to it.
      if (slot.step && slot.step !== before) void applyStep(slot, slot.step);
    }
    scheduleTick();
  }

  /** Makes a Step that came due the one the Stove is to be put in, or skips it. */
  function takeStep(slot: StoveSlot, occurrence: StepOccurrence, now: number) {
    // Retrying can't make it fit: given up at once, leaving any Step under way alone.
    if (outOfRange(slot, occurrence)) return stepSkipped(slot, occurrence, "valori fuori dai limiti della stufa");
    const previous = slot.step;
    // A Stove still being switched off by a Step only gives way to an ignition: values alone would leave it on.
    if (previous && switchesOff(previous.occurrence) && occurrence.changes.on !== true) return stepSkipped(slot, occurrence);
    const deadline = switchesOff(occurrence) ? Infinity : occurrence.at + STEP_GRACE_MS;
    if (now >= deadline) return stepSkipped(slot, occurrence); // came due long ago: the clock jumped
    // A Step still waiting to be applied gives way to the next one; one already sent is left to its confirmation.
    dropStep(slot);
    if (previous && !previous.command) stepSkipped(slot, previous.occurrence);
    slot.step = { occurrence, deadline, timer: null, command: null };
  }

  /** Looks for Steps again at the next minute boundary: Step times are whole minutes. */
  function scheduleTick() {
    if (stopped || !programs) return;
    lastTick ??= clock.now();
    tickTimer = clock.setTimeout(tick, MIN - (clock.now() % MIN));
  }

  async function start(): Promise<void> {
    if (tickTimer === null) scheduleTick();
    try {
      const stoves = await cloud.listStoves();
      cloudAnswered();
      for (const s of stoves) {
        if (slots.has(s.id)) continue;
        // The remembered switches come in with the slot, so no command is ever guarded without them.
        const { ignitionAt, shutdownAt } = memory.lastSwitches(s.id);
        slots.set(s.id, { view: { id: s.id, name: s.name, ranges: correctedRanges(s.ranges), reading: null, readAt: null, error: null, command: null }, timer: null, inFlight: null, alarmNotified: false, pendingCommand: null, step: null, lastIgnitionAt: ignitionAt, lastShutdownAt: shutdownAt, chronoSwitchOffSent: false, chronoNotified: false });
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
      if (tickTimer !== null) clock.clearTimeout(tickTimer);
      for (const slot of slots.values()) {
        if (slot.timer !== null) clock.clearTimeout(slot.timer);
        if (slot.pendingCommand?.timer) clock.clearTimeout(slot.pendingCommand.timer);
        dropStep(slot);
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
     * Sends a manual command: checked against the Stove's ranges, written only where it differs from the
     * last reading, then confirmed by a read (one retry; an ignition waits up to 5 minutes instead).
     * Resolves once the write was sent; the outcome shows up in the Stove's `command`.
     */
    async command(stoveId: string, changes: unknown): Promise<CommandView> {
      const slot = slots.get(stoveId);
      if (!slot) throw new UnknownStoveError(`unknown stove ${stoveId}`);
      const valid = validateChanges(changes, slot.view.ranges);
      const cmd = begin(slot, valid);
      // The household took over: a Step being retried gives way until the next one. A "switch off" Step
      // doesn't, so the Stove is never left on; if its command was being confirmed, it checks again later.
      const run = slot.step;
      if (run && !switchesOff(run.occurrence)) dropStep(slot);
      else if (run?.command) {
        run.command = null;
        stepFailed(slot, run);
      }
      if (cmd) await dispatch(slot, cmd);
      return slot.view.command!;
    },
  };
}

export type Core = ReturnType<typeof createCore>;
