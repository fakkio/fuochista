import { inRange, type Cloud, type StoveChanges, type StoveRanges, type StoveReading, type StoveState, type ValueRange } from "../cloud/cloud.ts";
import type { DayGroup } from "../programs/validate.ts";
import type { Clock } from "./clock.ts";
import { silentNotifier, type Notification, type Notifier } from "../notify/notifier.ts";
import { MIN_ON_OFF_GAP_MS } from "./on-off-gap.ts";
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
 * Why an untrusted field and value don't make a change the Stove accepts, or null when they do: `on` takes true or false,
 * every other field an integer in its range. A field with no range (the Chrono's flag included, which only the core writes) is unknown.
 */
function changeProblem(key: string, value: unknown, ranges: StoveRanges): string | null {
  if (key === "on") return typeof value === "boolean" ? null : "on must be true or false";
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
    const problem = changeProblem(key, value, ranges);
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

/** The part of `changes` a reading doesn't show: values that differ, a shutdown not begun, an ignition whose state isn't `ignited`. */
function notShown(reading: StoveReading | null, changes: StoveChanges, ignited: (state: StoveState) => boolean): StoveChanges {
  const isShown = (key: keyof StoveChanges, value: StoveChanges[keyof StoveChanges]) => {
    if (!reading) return false;
    if (key !== "on") return reading[key] === value;
    return value ? ignited(reading.state) : reading.state === "off" || reading.state === "shutting_down";
  };
  return Object.fromEntries(Object.entries(changes).filter(([key, value]) => !isShown(key as keyof StoveChanges, value)));
}

/** What a reading doesn't confirm of the changes sent: an ignition took once the Stove left OFF, whatever state it went on to. */
const unconfirmed = (reading: StoveReading | null, changes: StoveChanges) => notShown(reading, changes, (state) => state !== "off");

/** What must be written to bring the Stove from a reading to `changes`: an ignition unless it is already burning. */
const toBeWritten = (reading: StoveReading | null, changes: StoveChanges) => notShown(reading, changes, (state) => BURNING_STATES.has(state));

/** A command is failed after this many confirming reads that couldn't reach the cloud: a failed read proves nothing, so it never triggers the retry. */
const MAX_FAILED_CONFIRM_READS = 2;

/** A Stove's Active Program, as far as running its Steps goes. */
export interface ActiveProgram {
  program: { dayGroups: DayGroup[] };
  paused: boolean;
}

/** The Program port: which Program each Stove follows. Read at every Step, so edits apply at once. */
export interface ProgramSource {
  activeProgram(stoveId: string): ActiveProgram | null;
}

const switchesOff = (o: StepOccurrence) => o.changes.on === false;

/** The memory port: what the core must remember about each Stove across restarts. */
export interface StoveMemory {
  /** Whether Fuochista has already switched this Stove's Chrono off once. */
  chronoSwitchedOff(stoveId: string): boolean;
  recordChronoSwitchedOff(stoveId: string): void;
  /** When this Stove was last switched on and off (epoch ms), so the gap between them survives a restart. */
  lastSwitches(stoveId: string): StoveSwitches;
  /** Records the given switches; the one left out keeps its time. */
  recordSwitches(stoveId: string, switched: NewSwitches): void;
}

export interface StoveSwitches {
  ignitionAt: number | null;
  shutdownAt: number | null;
}

/** The switches that just happened (epoch ms). */
export type NewSwitches = Partial<Record<keyof StoveSwitches, number>>;

export interface CoreOptions {
  cloud: Cloud;
  clock: Clock;
  notifier?: Notifier;
  /** Where the Active Programs come from; without it the core runs no Steps. */
  programs?: ProgramSource;
  /** Where the core remembers each Stove across restarts, the ignition/shutdown gap included. */
  memory: StoveMemory;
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

interface TrackedStove {
  view: StoveView;
  timer: unknown;
  inFlight: Promise<StoveView> | null;
  /** Whether the household was told about the alarm the Stove is in now. */
  alarmNotified: boolean;
  /** The command being confirmed. */
  pendingCommand: PendingCommand | null;
  /** The Step being applied. */
  step: StepRun | null;
  /** When the Stove was last switched on and off, by Fuochista or (as a read revealed) from outside. */
  switches: StoveSwitches;
  /** Whether this run already wrote the Chrono off, so a switch-off that didn't take is not repeated until a restart. */
  chronoSwitchOffSent: boolean;
  /** Whether the household was told about the Chrono being on again now. */
  chronoNotified: boolean;
}

export function createCore({ cloud, clock, notifier = silentNotifier, programs, memory, confirmDelayMs = CONFIRM_DELAY_MS, minOnOffGapMs = MIN_ON_OFF_GAP_MS }: CoreOptions) {
  const tracked = new Map<string, TrackedStove>();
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

  /** Records an ignition or shutdown, in the core and in the memory, so a restart still knows it. */
  function recordSwitches(stove: TrackedStove, switched: NewSwitches) {
    stove.switches = { ...stove.switches, ...switched };
    memory.recordSwitches(stove.view.id, switched);
  }

  /** Records ignitions and shutdowns a read reveals, unless Fuochista sent them since the previous read. */
  function noticeSwitch(stove: TrackedStove, before: StoveReading | null, beforeAt: number | null) {
    const after = stove.view.reading;
    if (!after) return;
    const now = clock.now();
    if (!before || beforeAt === null) {
      // First read (start-up, restart): what happened while the service was down is unknown, so a Stove
      // caught mid-switch counts as having just switched, whatever the memory says.
      if (after.state === "starting") recordSwitches(stove, { ignitionAt: now });
      if (after.state === "shutting_down") recordSwitches(stove, { shutdownAt: now });
      return;
    }
    const wasBurning = BURNING_STATES.has(before.state);
    const isBurning = BURNING_STATES.has(after.state);
    if (!wasBurning && isBurning && (stove.switches.ignitionAt ?? -Infinity) < beforeAt) recordSwitches(stove, { ignitionAt: now });
    const isStopped = after.state === "off" || after.state === "shutting_down";
    if (wasBurning && isStopped && (stove.switches.shutdownAt ?? -Infinity) < beforeAt) recordSwitches(stove, { shutdownAt: now });
  }

  /** Throws when a protection blocks writing `changes` now. */
  function guard(stove: TrackedStove, changes: StoveChanges) {
    const state = stove.view.reading?.state ?? null;
    const now = clock.now();
    const minutes = Math.round(minOnOffGapMs / MIN);
    const { ignitionAt, shutdownAt } = stove.switches;
    if (state === "alarm" && !(changes.on === false && Object.keys(changes).length === 1)) {
      throw new CommandRefusedError("alarm", "La stufa è in allarme: è permesso solo lo spegnimento.");
    }
    if (changes.on === true) {
      if (state !== "off") throw new CommandRefusedError("wrong_state", "La stufa si può accendere solo quando è spenta.");
      if (shutdownAt !== null && now - shutdownAt < minOnOffGapMs) {
        throw new CommandRefusedError("too_soon", `Devono passare almeno ${minutes} minuti dallo spegnimento.`);
      }
    }
    if (changes.on === false && ignitionAt !== null && now - ignitionAt < minOnOffGapMs) {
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

  function noticeAlarm(stove: TrackedStove) {
    const { reading, name, id } = stove.view;
    const inAlarm = reading?.state === "alarm";
    if (inAlarm && !stove.alarmNotified) {
      notify({ kind: "alarm", tag: `alarm:${id}`, title: "Stufa in allarme", body: `${name}: allarme (codice ${reading.alarmCode}, stato ${reading.statusCode}).` });
    }
    stove.alarmNotified = inAlarm;
  }

  /**
   * Keeps the Chrono from competing with the Programs: switches it off the first time, then only watches it.
   * The switch-off counts as done, and is never written again, once a read shows the Chrono off.
   */
  async function noticeChrono(stove: TrackedStove) {
    const { reading, id, name } = stove.view;
    if (!reading) return;
    if (memory.chronoSwitchedOff(id)) {
      // Switched back on from the official app or the panel: the household decides, Fuochista only tells them.
      if (reading.chronoEnabled && !stove.chronoNotified) {
        notify({
          kind: "chrono_enabled",
          tag: `chrono:${id}`,
          title: "Chrono riattivato",
          body: `${name}: il Chrono della stufa è di nuovo acceso e si sovrappone ai Programmi. Spegnilo dall'app ufficiale o dal pannello.`,
        });
      }
      stove.chronoNotified = reading.chronoEnabled;
      return;
    }
    if (!reading.chronoEnabled) return memory.recordChronoSwitchedOff(id);
    // A command or Step under way keeps the Stove: the switch-off waits for a later read.
    if (stove.chronoSwitchOffSent || stove.pendingCommand || stove.step) return;
    let cmd: PendingCommand | null;
    try {
      cmd = begin(stove, { chronoEnabled: false });
    } catch (err) {
      if (err instanceof CommandRefusedError) return; // a protection holds it back: try again at a later read
      throw err;
    }
    stove.chronoSwitchOffSent = true;
    if (cmd) await dispatch(stove, cmd);
  }

  function schedule(stove: TrackedStove) {
    if (stopped) return;
    if (stove.timer !== null) clock.clearTimeout(stove.timer);
    // Fast only while the Stove is burning; off, alarm and unknown states change rarely.
    const active = ACTIVE_STATES.has(stove.view.reading?.state ?? "off");
    stove.timer = clock.setTimeout(() => {
      stove.timer = null;
      void read(stove);
    }, active ? READ_INTERVAL_ACTIVE_MS : READ_INTERVAL_OFF_MS);
  }

  /** Reads one Stove; concurrent requests share the read already in flight. */
  function read(stove: TrackedStove): Promise<StoveView> {
    stove.inFlight ??= (async () => {
      try {
        const reading = await cloud.readStatus(stove.view.id);
        const { reading: before, readAt: beforeAt } = stove.view;
        stove.view = { ...stove.view, reading, readAt: clock.now(), error: null };
        cloudAnswered();
        noticeSwitch(stove, before, beforeAt);
        noticeAlarm(stove);
        await noticeChrono(stove);
      } catch (err) {
        stove.view = { ...stove.view, error: (err as Error).message };
        cloudFailed();
      } finally {
        stove.inFlight = null;
        schedule(stove);
      }
      return stove.view;
    })();
    return stove.inFlight;
  }

  /** Sends a write; a failure isn't fatal, since the confirming read finds the values missing and retries. Over the cap it sends nothing. */
  async function send(stove: TrackedStove, changes: StoveChanges) {
    if (writesLeft() <= 0) return capReached(); // a safety net: guard() already refused commands and retries over the cap
    writeTimes.push(clock.now());
    if (changes.on === true) recordSwitches(stove, { ignitionAt: clock.now() });
    if (changes.on === false) recordSwitches(stove, { shutdownAt: clock.now() });
    try {
      await cloud.write(stove.view.id, changes);
      cloudAnswered();
    } catch {
      cloudFailed();
    }
  }

  function settle(stove: TrackedStove, status: CommandStatus) {
    const command = stove.view.command;
    const pending = stove.pendingCommand;
    stove.pendingCommand = null;
    if (!command) return;
    stove.view = { ...stove.view, command: { ...command, status } };
    const run = stove.step;
    if (run && run.command === pending) {
      run.command = null;
      if (status === "confirmed") stove.step = null;
      else stepFailed(stove, run);
    }
    if (status === "failed") {
      // Fuochista's own Chrono switch-off says so: nobody in the household sent it.
      const chrono = command.changes.chronoEnabled === false;
      notify({
        kind: "command_unconfirmed",
        tag: `command:${stove.view.id}`,
        title: chrono ? "Chrono non spento" : "Comando non confermato",
        body: chrono
          ? `${stove.view.name}: il Chrono della stufa non si è spento. Spegnilo dall'app ufficiale o dal pannello.`
          : `${stove.view.name}: la stufa non ha confermato il comando. Controlla lo stato.`,
      });
    }
  }

  function checkLater(stove: TrackedStove, ms: number) {
    const cmd = stove.pendingCommand;
    if (!cmd || stopped) return;
    cmd.timer = clock.setTimeout(() => void check(stove), ms);
  }

  /** Reads the Stove, then confirms the command, retries it once, keeps waiting for an ignition, or fails it. */
  async function check(stove: TrackedStove) {
    const cmd = stove.pendingCommand;
    if (!cmd) return;
    cmd.timer = null;
    await read(stove);
    if (stove.pendingCommand !== cmd) return; // a newer command took over meanwhile
    const deadline = stove.view.command!.issuedAt + IGNITION_CONFIRM_WINDOW_MS;
    const now = clock.now();
    if (stove.view.error !== null) {
      cmd.failedReads++;
      const waitingIgnition = cmd.changes.on === true && now < deadline;
      if (!waitingIgnition && cmd.failedReads >= MAX_FAILED_CONFIRM_READS) return settle(stove, "failed");
      return checkLater(stove, waitingIgnition ? Math.min(IGNITION_RECHECK_MS, deadline - now) : confirmDelayMs);
    }
    // Ignitions are never retried; everything else, shutdowns included, gets one retry.
    const { on, ...rest } = unconfirmed(stove.view.reading, cmd.changes);
    const ignitionLeft = on === true;
    const retryable: StoveChanges = on === false ? { ...rest, on } : rest;
    if (Object.keys(retryable).length > 0) {
      if (cmd.retried) return settle(stove, "failed");
      cmd.retried = true;
      // The confirming read may have found the Stove in alarm: a retry obeys the protections like a new command.
      try {
        guard(stove, retryable);
      } catch (err) {
        if (err instanceof CommandRefusedError) return settle(stove, "failed");
        throw err;
      }
      await send(stove, retryable);
      return checkLater(stove, confirmDelayMs);
    }
    if (!ignitionLeft) return settle(stove, "confirmed");
    if (now >= deadline) return settle(stove, "failed");
    checkLater(stove, Math.min(IGNITION_RECHECK_MS, deadline - now));
  }

  /**
   * Makes `changes` the Stove's command, writing only where it differs from the last reading.
   * Returns what must be sent, or null when the Stove is already there. Throws when a protection refuses it.
   */
  function begin(stove: TrackedStove, changes: StoveChanges): PendingCommand | null {
    const toWrite = toBeWritten(stove.view.reading, changes);
    // An ignition or shutdown sent after the last read makes that reading's on/off stale: don't trust it to skip one.
    const lastSwitch = Math.max(stove.switches.ignitionAt ?? -Infinity, stove.switches.shutdownAt ?? -Infinity);
    if (changes.on !== undefined && stove.view.readAt !== null && lastSwitch >= stove.view.readAt) toWrite.on = changes.on;
    const nothingToDo = Object.keys(toWrite).length === 0;
    if (!nothingToDo) guard(stove, toWrite); // a refused command leaves the previous one being confirmed
    if (stove.pendingCommand?.timer) clock.clearTimeout(stove.pendingCommand.timer);
    // A Chrono switch-off left unconfirmed is tried again at a later read, so taking over never loses it.
    if (stove.pendingCommand?.changes.chronoEnabled === false) stove.chronoSwitchOffSent = false;
    stove.pendingCommand = null;
    stove.view = { ...stove.view, command: { changes, status: nothingToDo ? "confirmed" : "pending", issuedAt: clock.now() } };
    if (nothingToDo) return null;
    const cmd: PendingCommand = { changes: toWrite, retried: false, failedReads: 0, timer: null };
    stove.pendingCommand = cmd;
    return cmd;
  }

  /** Writes a command begun by `begin`, then waits to confirm it. */
  async function dispatch(stove: TrackedStove, cmd: PendingCommand) {
    await send(stove, cmd.changes);
    if (stove.pendingCommand === cmd) checkLater(stove, confirmDelayMs);
  }

  /** Applies a Step: reads the Stove first, so a change made at the panel since the last read is overwritten as written. */
  async function applyStep(stove: TrackedStove, run: StepRun) {
    run.timer = null;
    if (!followedProgram(stove)) return dropStep(stove); // paused or deactivated since the Step came due
    await read(stove);
    if (stove.step !== run) return;
    if (stove.view.error !== null) return stepFailed(stove, run);
    let cmd: PendingCommand | null;
    try {
      cmd = begin(stove, run.occurrence.changes);
    } catch (err) {
      if (err instanceof CommandRefusedError) return stepFailed(stove, run);
      throw err;
    }
    if (!cmd) {
      stove.step = null;
      return;
    }
    run.command = cmd;
    await dispatch(stove, cmd);
  }

  /** Tries a Step again later, or past its grace window gives it up as a Skipped Step. */
  function stepFailed(stove: TrackedStove, run: StepRun) {
    if (stopped) return;
    const now = clock.now();
    if (now >= run.deadline) {
      stove.step = null;
      return stepSkipped(stove, run.occurrence);
    }
    run.timer = clock.setTimeout(() => void applyStep(stove, run), Math.min(STEP_RETRY_MS, run.deadline - now));
  }

  function stepSkipped(stove: TrackedStove, occurrence: StepOccurrence, why?: string) {
    notify({
      kind: "skipped_step",
      tag: `step:${stove.view.id}`,
      title: "Passo saltato",
      body: `${stove.view.name}: il passo delle ${occurrence.time} non è stato applicato${why ? `: ${why}` : ""}.`,
    });
  }

  /** Whether a Step sets a value its Stove doesn't accept (its ranges changed since the Program was saved). */
  function outOfRange(stove: TrackedStove, occurrence: StepOccurrence) {
    return Object.entries(occurrence.changes).some(([key, value]) => changeProblem(key, value, stove.view.ranges) !== null);
  }

  /** The Program a Stove follows now, or null when it has none or it is paused. */
  function followedProgram(stove: TrackedStove) {
    const active = programs?.activeProgram(stove.view.id);
    return active && !active.paused ? active.program : null;
  }

  function dropStep(stove: TrackedStove) {
    if (stove.step?.timer) clock.clearTimeout(stove.step.timer);
    stove.step = null;
  }

  /** Starts the Steps that came due since the previous look, for every Stove that follows an unpaused Program. */
  function tick() {
    tickTimer = null;
    const now = clock.now();
    const from = lastTick ?? now;
    lastTick = now;
    for (const stove of tracked.values()) {
      const program = followedProgram(stove);
      if (!program) continue;
      const before = stove.step;
      for (const occurrence of occurrencesBetween(program.dayGroups, from, now)) takeStep(stove, occurrence, now);
      // Only the last Step that came due is applied: after a clock jump, the earlier ones gave way to it.
      if (stove.step && stove.step !== before) void applyStep(stove, stove.step);
    }
    scheduleTick();
  }

  /** Makes a Step that came due the one the Stove is to be put in, or skips it. */
  function takeStep(stove: TrackedStove, occurrence: StepOccurrence, now: number) {
    // Retrying can't make it fit: given up at once, leaving any Step under way alone.
    if (outOfRange(stove, occurrence)) return stepSkipped(stove, occurrence, "valori fuori dai limiti della stufa");
    const previous = stove.step;
    // A Stove still being switched off by a Step only gives way to an ignition: values alone would leave it on.
    if (previous && switchesOff(previous.occurrence) && occurrence.changes.on !== true) return stepSkipped(stove, occurrence);
    const deadline = switchesOff(occurrence) ? Infinity : occurrence.at + STEP_GRACE_MS;
    if (now >= deadline) return stepSkipped(stove, occurrence); // came due long ago: the clock jumped
    // A Step still waiting to be applied gives way to the next one; one already sent is left to its confirmation.
    dropStep(stove);
    if (previous && !previous.command) stepSkipped(stove, previous.occurrence);
    stove.step = { occurrence, deadline, timer: null, command: null };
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
        if (tracked.has(s.id)) continue;
        // The remembered switches come in with the Stove, so no command is ever guarded without them.
        tracked.set(s.id, { view: { id: s.id, name: s.name, ranges: correctedRanges(s.ranges), reading: null, readAt: null, error: null, command: null }, timer: null, inFlight: null, alarmNotified: false, pendingCommand: null, step: null, switches: memory.lastSwitches(s.id), chronoSwitchOffSent: false, chronoNotified: false });
      }
      await Promise.all([...tracked.values()].map(read));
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
      for (const stove of tracked.values()) {
        if (stove.timer !== null) clock.clearTimeout(stove.timer);
        if (stove.pendingCommand?.timer) clock.clearTimeout(stove.pendingCommand.timer);
        dropStep(stove);
      }
    },

    stoves(): StoveView[] {
      return [...tracked.values()].map((s) => s.view);
    },

    /** Reads a Stove now (app opened, "refresh" pressed) unless the last read is fresh; the cadence restarts from a new read. */
    refresh(stoveId: string, { force = false } = {}): Promise<StoveView> {
      const stove = tracked.get(stoveId);
      if (!stove) return Promise.reject(new UnknownStoveError(`unknown stove ${stoveId}`));
      const { readAt, error } = stove.view;
      const fresh = !force && error === null && readAt !== null && clock.now() - readAt < MIN_ON_DEMAND_READ_GAP_MS;
      return fresh ? Promise.resolve(stove.view) : read(stove);
    },

    /**
     * Sends a manual command: checked against the Stove's ranges, written only where it differs from the
     * last reading, then confirmed by a read (one retry; an ignition waits up to 5 minutes instead).
     * Resolves once the write was sent; the outcome shows up in the Stove's `command`.
     */
    async command(stoveId: string, changes: unknown): Promise<CommandView> {
      const stove = tracked.get(stoveId);
      if (!stove) throw new UnknownStoveError(`unknown stove ${stoveId}`);
      const valid = validateChanges(changes, stove.view.ranges);
      const cmd = begin(stove, valid);
      // The household took over: a Step being retried gives way until the next one. A "switch off" Step
      // doesn't, so the Stove is never left on; if its command was being confirmed, it checks again later.
      const run = stove.step;
      if (run && !switchesOff(run.occurrence)) dropStep(stove);
      else if (run?.command) {
        run.command = null;
        stepFailed(stove, run);
      }
      if (cmd) await dispatch(stove, cmd);
      return stove.view.command!;
    },
  };
}

export type Core = ReturnType<typeof createCore>;
