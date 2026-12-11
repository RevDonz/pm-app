"use client";

import { useEffect, useState } from "react";
import { todayWIB } from "./wib";

/** The current time, refreshed every `everyMs` (countdowns on cards stay honest in a long-open tab). */
export function useNow(everyMs = 60_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(t);
  }, [everyMs]);
  return now;
}

/** Today's WIB date (YYYY-MM-DD); re-renders only when the date changes (checked every minute). */
export function useTodayWIB(): string {
  const [today, setToday] = useState(() => todayWIB());
  useEffect(() => {
    const t = setInterval(() => setToday(todayWIB()), 60_000);
    return () => clearInterval(t);
  }, []);
  return today;
}
