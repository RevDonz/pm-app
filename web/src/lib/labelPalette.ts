// Label colours. This mirrors `labelPalette` in
// api/internal/importer/trello/import.go so imported and manual labels share
// the same colours; labelPalette.test.ts parses that Go file and fails when
// the two drift apart. Change both together.

export interface LabelColor {
  /** Trello colour name, the key in the Go map. */
  trello: string;
  /** Indonesian name, the accessible name of the swatch. */
  name: string;
  hex: string;
}

export const LABEL_PALETTE: readonly LabelColor[] = [
  { trello: "green", name: "Hijau", hex: "#047857" },
  { trello: "yellow", name: "Kuning", hex: "#9a5506" },
  { trello: "orange", name: "Jingga", hex: "#c2410c" },
  { trello: "red", name: "Merah", hex: "#b42318" },
  { trello: "purple", name: "Ungu", hex: "#7a2e98" },
  { trello: "blue", name: "Biru", hex: "#1760b8" },
  { trello: "sky", name: "Langit", hex: "#0e7490" },
  { trello: "lime", name: "Limau", hex: "#4d7c0f" },
  { trello: "pink", name: "Merah muda", hex: "#c0284f" },
  { trello: "black", name: "Hitam", hex: "#334155" },
];

export const LABEL_COLORS: readonly string[] = LABEL_PALETTE.map((c) => c.hex);

export const DEFAULT_LABEL_COLOR = LABEL_PALETTE[0].hex;

export function colorName(hex: string): string | undefined {
  return LABEL_PALETTE.find((c) => c.hex.toLowerCase() === hex.toLowerCase())?.name;
}
