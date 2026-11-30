import type { Notification, Notifier } from "../notify/notifier.ts";

export interface FakeNotifier extends Notifier {
  sent: Notification[];
}

export function createFakeNotifier(): FakeNotifier {
  const sent: Notification[] = [];
  return { sent, notify: async (n) => void sent.push(n) };
}
