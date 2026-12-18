import { encode } from "uqr";

/** A QR code as one SVG path: `size` modules wide (border included), each dark module a 1 by 1 square of `path`. */
export type QrPath = { size: number; path: string };

/** The QR code of a text, drawn in the page with no network use. */
export function qrPath(text: string): QrPath {
  const { size, data } = encode(text, { ecc: "M", border: 2 });
  const squares: string[] = [];

  data.forEach((row, top) => {
    row.forEach((dark, left) => {
      if (dark) squares.push(`M${left} ${top}h1v1h-1z`);
    });
  });

  return { size, path: squares.join("") };
}
