/** The notifier port: tells every subscribed household device about an event. */

export type NotificationKind = "alarm" | "cloud_down" | "cloud_back" | "command_unconfirmed" | "write_cap" | "skipped_step" | "chrono_enabled";

export interface Notification {
  kind: NotificationKind;
  /** A newer notification with the same tag replaces the older one on the phone; defaults to the kind. */
  tag?: string;
  title: string;
  body: string;
}

export interface Notifier {
  notify(notification: Notification): Promise<void>;
}

/** Sends nothing: for when push isn't configured. */
export const silentNotifier: Notifier = { notify: async () => {} };
