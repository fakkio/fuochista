/**
 * Minimum gap between an ignition and a shutdown, in either order: the Stove's safety rule, which the core enforces on
 * every command and Programs are validated against.
 */
export const MIN_ON_OFF_GAP_MINUTES = 30;
export const MIN_ON_OFF_GAP_MS = MIN_ON_OFF_GAP_MINUTES * 60_000;
