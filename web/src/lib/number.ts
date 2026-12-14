/** 1204 → "1.204", 20.3 → "20,3" (one decimal at most). Fixed, like the dates: ICU versions differ. */
export function formatNumber(n: number): string {
  const [whole, part] = String(Math.round(n * 10) / 10).split(".");
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g, ".") + (part ? `,${part}` : "");
}
