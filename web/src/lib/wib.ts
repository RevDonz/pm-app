// Calendar days in WIB (Asia/Jakarta, UTC+7, no DST), the zone of every date
// column in pm-app (due, start, cycle and module dates; api/internal/wib).
// Dates are "YYYY-MM-DD" strings; arithmetic on them runs in UTC so the
// machine's own zone never matters. Labels are Indonesian and fixed (not
// Intl id-ID, whose short month names differ between ICU versions).

const todayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jakarta", year: "numeric", month: "2-digit", day: "2-digit" });

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];
const WEEKDAYS = ["Min", "Sen", "Sel", "Rab", "Kam", "Jum", "Sab"]; // getUTCDay order: Sunday first

/** Today's date in WIB, "YYYY-MM-DD" (`now`: epoch ms, default Date.now()). */
export function todayWIB(now: number = Date.now()): string {
  const parts = todayFmt.formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function parse(date: string): Date {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function format(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** `date` plus `n` days (n may be negative). */
export function addDays(date: string, n: number): string {
  const d = parse(date);
  d.setUTCDate(d.getUTCDate() + n);
  return format(d);
}

/** This WIB week, Monday to Sunday. */
export function weekWIB(now: number = Date.now()): { from: string; to: string } {
  const today = todayWIB(now);
  const sinceMonday = (parse(today).getUTCDay() + 6) % 7;
  const from = addDays(today, -sinceMonday);
  return { from, to: addDays(from, 6) };
}

/** "3 Des" */
export function formatDayMonth(date: string): string {
  const d = parse(date);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}

/** "Sel" */
export function weekdayOf(date: string): string {
  return WEEKDAYS[parse(date).getUTCDay()];
}

/** "Sel, 22 Des" */
export function formatWeekdayDayMonth(date: string): string {
  return `${weekdayOf(date)}, ${formatDayMonth(date)}`;
}

/** "3 Des 2026" */
export function formatDayMonthYear(date: string): string {
  return `${formatDayMonth(date)} ${parse(date).getUTCFullYear()}`;
}
