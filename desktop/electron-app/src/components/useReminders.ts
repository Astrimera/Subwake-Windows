import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { desktopBridge } from "../lib/ipc";
import {
  type Commitment, type ReminderDelivery, isReminder, listDeliveries, listReminders, reminderApi,
  reminderError, unreadDelivery,
} from "../lib/commitments";

interface Overview {
  revision: number;
  items: Map<string, Commitment>;
  deliveries: ReminderDelivery[];
  loading: boolean;
  error: string;
}

const initial: Overview = { revision: 0, items: new Map(), deliveries: [], loading: true, error: "" };

// A notification identifies a delivery, not a title or a recurring series.
// Focusing its card never acknowledges it.
export function useDeliveryFocus(seq?: number, requested?: number, reached?: (seq: number) => void) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!seq || seq !== requested || !reached) return;
    const frame = requestAnimationFrame(() => {
      const card = ref.current;
      if (!card || !card.offsetWidth || card.closest("[inert], .is-hidden")) return;
      card.scrollIntoView({ block: "center", behavior: "instant" });
      card.focus({ preventScroll: true });
      if (document.activeElement === card) reached(seq);
    });
    return () => cancelAnimationFrame(frame);
  }, [seq, requested, reached]);
  return ref;
}

// A work panel can be mounted off-screen, scrolled past the card, or displaying
// history. Suppress the popup only when this specific delivery is in view.
function viewingDelivery(seq: number): boolean {
  if (!document.hasFocus() || document.visibilityState !== "visible") return false;
  for (const card of document.querySelectorAll(`[data-reminder-delivery="${seq}"]`)) {
    const bounds = card.getBoundingClientRect();
    if (bounds.width && bounds.height &&
        card.contains(document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2))) {
      return true;
    }
  }
  return false;
}

// One subscription per desktop, shared by the chat, work inspector and full work page.
// A delivery is durable. Showing a notification never acknowledges the card.
export function useReminders(enabled: boolean, panelVisible: boolean, work: boolean, recurring: boolean, revision = 0) {
  const { locale } = useI18n();
  const [data, setData] = useState(initial);
  const current = useRef<AbortController | null>(null);
  const refresh = useCallback(async () => {
    if (!enabled) return;
    current.current?.abort();
    const ticket = new AbortController();
    current.current = ticket;
    try {
      // Only scan past deliveries on demand. A quiet desktop just monitors pending reminders and unread cards.
      const [items, deliveries] = await Promise.all([
        listReminders(panelVisible, ticket.signal),
        listDeliveries(panelVisible, ticket.signal),
      ]);
      if (ticket.signal.aborted) return;
      const supported = (row: Pick<ReminderDelivery, "kind">) =>
        isReminder(row) || (work && row.kind === "work") || (recurring && row.kind === "recurring");
      setData({
        revision,
        items: new Map(items.filter(supported).map(item => [item.id, item])),
        deliveries: deliveries.filter(supported).reverse(),
        loading: false,
        error: "",
      });
    } catch (error) {
      if (!ticket.signal.aborted) setData(old => ({ ...old, error: reminderError(error), loading: false }));
    }
  }, [enabled, panelVisible, work, recurring, revision]);

  useEffect(() => {
    if (!enabled) { setData(initial); return; }
    void refresh();
    let pending: ReturnType<typeof setTimeout>;
    const schedule = () => {
      clearTimeout(pending);
      pending = setTimeout(() => void refresh(), 90);
    };
    const off = desktopBridge.onV1Event(event => {
      if (/^(commitment\.|chat\.messages_|chat\.rewound)/.test(event.kind)) schedule();
    });
    const offStatus = desktopBridge.onV1StreamStatus(({ state }) => {
      if (state === "connected" || state === "resync") schedule();
    });
    window.addEventListener("focus", schedule);
    const timer = setInterval(schedule, 45_000);
    return () => {
      current.current?.abort();
      off();
      offStatus();
      clearTimeout(pending);
      clearInterval(timer);
      window.removeEventListener("focus", schedule);
    };
  }, [enabled, refresh]);

  const claiming = useRef(new Set<number>());
  useEffect(() => {
    if (!enabled) return;
    for (const card of data.deliveries) {
      if (!unreadDelivery(card) || card.muted || card.popup_claimed_at != null ||
          claiming.current.has(card.seq)) continue;
      claiming.current.add(card.seq);
      // The service rechecks ACK, revision and mute state while atomically claiming this single popup.
      void reminderApi.claim(card).then(({ claimed }) => {
        if (!claimed || viewingDelivery(card.seq)) return;
        const label = isReminder(card) ? (locale === "zh-CN" ? "本机提醒" : "Local reminder")
          : card.kind === "recurring" ? (locale === "zh-CN" ? "周期进展" : "Recurring update")
          : (locale === "zh-CN" ? "跟进进展" : "Follow-up");
        return desktopBridge.sendNotification({
          title: `Subwake · ${label}`,
          body: card.title,
          deliverySeq: card.seq,
          page: "automations",
        });
      }).catch(() => {
        // A rejected popup doesn't affect the durable card. A future sync may reclaim only
        // if the backend did not already commit the claim.
      }).finally(() => claiming.current.delete(card.seq));
    }
  }, [enabled, data.deliveries, locale]);

  return { ...data, unread: data.deliveries.filter(unreadDelivery), refresh };
}

export type ReminderOverview = ReturnType<typeof useReminders>;
