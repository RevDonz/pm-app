"use client";

import { useEffect, useState } from "react";

/** The current time, refreshed every `everyMs` (countdowns on cards stay honest in a long-open tab). */
export function useNow(everyMs = 60_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(t);
  }, [everyMs]);
  return now;
}
