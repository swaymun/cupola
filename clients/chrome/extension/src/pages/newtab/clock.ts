/**
 * The new tab's clock: the time in the person's locale (and its 12 or 24 hour setting), and the
 * date. One timer, set for the start of the next minute, and none while the page is hidden.
 */
import { useEffect, useState } from "react";

const TIME = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const DATE = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric" });

export function formatTime(now: Date): string {
  return TIME.format(now);
}

export function formatDate(now: Date): string {
  return DATE.format(now);
}

/** Milliseconds from `now` to the start of the next minute (never 0). */
export function untilNextMinute(now: Date): number {
  return 60_000 - (now.getTime() % 60_000);
}

/** The current time, updated at the start of each minute while the page is visible. */
export function useMinuteClock(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      const current = new Date();
      setNow(current);
      timer = setTimeout(tick, untilNextMinute(current));
    };
    const stop = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    };
    const onVisibility = () => {
      stop();
      if (document.visibilityState === "visible") tick();
    };
    if (document.visibilityState === "visible") timer = setTimeout(tick, untilNextMinute(new Date()));
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);
  return now;
}
