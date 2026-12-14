// The Flow logo, from the owner's flow-symbol.svg and flow-combined.svg: the shapes are copied as they are. Inline
// SVG (no request, nothing for the CSP to allow); the wordmark takes the text colour, so it is readable in both themes.
import { DEFAULT_APP_NAME } from "@/lib/appName";
import { cn } from "@/components/ui/cn";

type Path = { d: string; fillRule?: "evenodd" };

const PURPLE = "#4C42F3";
const SYMBOL: Path[] = [
  { d: "M 298,419 C 282,425 292,400 299,381 C 320,323 328,277 365,233 C 416,170 482,137 560,137 H 761 C 794,137 814,155 814,179 C 814,219 777,259 735,259 H 544 C 478,259 424,290 376,342 C 348,372 324,411 298,419 Z" },
  { d: "M 196,605 C 155,605 138,590 142,561 C 150,517 194,474 247,459 C 293,447 329,425 356,393 C 412,327 466,302 525,302 H 652 C 683,302 705,319 705,345 C 705,384 670,419 628,419 H 505 C 437,419 389,456 351,518 C 318,571 280,605 232,605 Z" },
  { d: "M 339,603 C 323,612 321,588 329,568 C 351,510 400,455 470,455 H 548 C 578,455 597,472 597,496 C 597,533 567,570 524,570 H 462 C 417,570 374,583 339,603 Z" },
];
const WORDMARK: Path[] = [
  { d: "M 865,315 C 865,216 922,171 1007,171 H 1024 C 1051,171 1071,189 1071,212 C 1071,235 1053,253 1027,253 H 1001 C 971,253 959,267 959,294 V 315 H 1020 C 1040,315 1050,325 1050,346 V 367 C 1050,387 1040,398 1020,398 H 958 V 561 C 958,584 946,596 923,596 H 900 C 877,596 864,584 864,561 V 399 H 847 C 826,399 815,387 815,368 V 347 C 815,327 827,315 847,315 Z" },
  { d: "M 1088,221 C 1088,197 1102,182 1126,182 H 1144 C 1168,182 1181,197 1181,221 V 560 C 1181,583 1168,595 1144,595 H 1126 C 1102,595 1088,583 1088,560 Z" },
  { d: "M 1371,278 C 1466,278 1537,347 1537,440 C 1537,533 1466,604 1371,604 C 1275,604 1204,533 1204,440 C 1204,347 1275,278 1371,278 Z M 1371,362 C 1329,362 1298,395 1298,440 C 1298,485 1329,519 1371,519 C 1413,519 1443,485 1443,440 C 1443,395 1413,362 1371,362 Z", fillRule: "evenodd" },
  { d: "M 1560,284 H 1587 C 1607,284 1616,295 1623,314 L 1674,468 L 1729,322 C 1737,300 1749,288 1770,288 H 1792 C 1813,288 1826,300 1833,321 L 1880,468 L 1936,314 C 1943,295 1953,284 1973,284 H 2007 C 2032,284 2047,300 2037,325 L 1944,554 C 1932,585 1917,599 1890,599 H 1867 C 1844,599 1828,586 1818,558 L 1778,431 L 1726,558 C 1715,586 1700,599 1677,599 H 1654 C 1628,599 1611,585 1600,554 L 1528,324 C 1520,301 1534,284 1560,284 Z" },
];

const draw = (paths: Path[]) => paths.map((p) => <path key={p.d} d={p.d} fillRule={p.fillRule} />);

/** The symbol alone; decoration beside a name written as text. */
export function FlowSymbol({ className }: { className?: string }) {
  return (
    <svg aria-hidden="true" focusable="false" viewBox="82 -24 792 792" className={className}>
      <g fill={PURPLE}>{draw(SYMBOL)}</g>
    </svg>
  );
}

/**
 * The logo for the app called `name`: symbol and wordmark when it is "Flow", else (an APP_NAME of one's own,
 * which the wordmark does not spell) the symbol and the name as text. `className` sets the height.
 */
export function BrandLogo({ name, className }: { name: string; className?: string }) {
  if (name !== DEFAULT_APP_NAME) {
    return (
      <span className="inline-flex min-w-0 items-center gap-2">
        <FlowSymbol className={cn("aspect-square shrink-0", className)} />
        <span className="truncate">{name}</span>
      </span>
    );
  }
  return (
    <svg role="img" aria-label={name} viewBox="110 112 1960 520" className={cn("inline-block w-auto shrink-0", className)}>
      <g fill={PURPLE}>{draw(SYMBOL)}</g>
      <g fill="currentColor">{draw(WORDMARK)}</g>
    </svg>
  );
}
