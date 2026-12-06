// What a 4x4 matrix is, said in words. Models get lost working with sixteen numbers by hand; what they mean can be computed.

const num = (x: number) => (Math.abs(x) < 1e-5 ? "0" : String(Number(x.toPrecision(4))));
const near = (a: number, b: number, by = 1e-3) => Math.abs(a - b) <= by;

/** Row r, column c, of a matrix as the shader has it (stored column by column). */
type M = (r: number, c: number) => number;
const direct = (v: number[]): M => (r, c) => v[c * 4 + r] ?? 0;
const transposed = (v: number[]): M => (r, c) => v[r * 4 + c] ?? 0;

const lastRow = (m: M, want: number[]) => want.every((w, c) => near(m(3, c), w));

function perspective(m: M): string | undefined {
  if (!lastRow(m, [0, 0, -1, 0]) || ![0, 1].every((c) => near(m(2, c), 0)) || near(m(2, 3), 0, 1e-9) || m(0, 0) <= 0 || m(1, 1) <= 0) return undefined;
  const [a, b] = [m(2, 2), m(2, 3)];
  const [close, far] = [b / (a - 1), b / (a + 1)];
  if (!(close > 0)) return undefined;
  return `a perspective projection (vertical field of view ${num((2 * Math.atan(1 / m(1, 1)) * 180) / Math.PI)} degrees, near ${num(close)}, far ${far > close && Number.isFinite(far) ? num(far) : "endless"})`;
}

/** Turning without scaling: every row has length 1 and stands square on the others. */
function turns(m: M): boolean {
  for (let i = 0; i < 3; i++) for (let j = i; j < 3; j++) if (!near([0, 1, 2].reduce((n, c) => n + m(i, c) * m(j, c), 0), i === j ? 1 : 0, 2e-3)) return false;
  return true;
}

export function aboutMatrix(v: number[]): string | undefined {
  if (v.length !== 16) return undefined;
  if (!v.every(Number.isFinite)) return "holds values that are not numbers";
  if (v.every((x) => near(x, 0))) return "is all zeros (never set, or wiped out)";
  const m = direct(v);
  const t = transposed(v);
  if (v.every((x, i) => near(x, i % 5 ? 0 : 1))) return "is the identity (it changes nothing)";
  const p = perspective(m);
  if (p) return `is ${p}`;
  const q = perspective(t);
  if (q) return `is NOT a perspective projection as it stands, but its transpose is ${q}: rows and columns are swapped (values meant for [11] and [14] sit in each other's place)`;
  if (lastRow(m, [0, 0, 0, 1])) {
    if (!turns(m)) return undefined; // scale, or an orthographic projection: many things
    // The camera of a view matrix: -(R transposed) * translation; it looks along the third row, backwards.
    const eye = [0, 1, 2].map((c) => -[0, 1, 2].reduce((n, r) => n + m(r, c) * m(r, 3), 0));
    const at = eye.map(num).join(", ");
    return `turns and moves without scaling; if it is a view matrix, the camera is at (${at}) and looks along (${[0, 1, 2].map((c) => num(-m(2, c))).join(", ")}), with up (${[0, 1, 2].map((c) => num(m(1, c))).join(", ")})`;
  }
  if (lastRow(t, [0, 0, 0, 1]) && turns(t)) return "has its translation in the last row instead of the last column: rows and columns are swapped (stored, its translation belongs in [12], [13], [14])";
  if ([0, 1, 3].every((c) => near(m(3, c), 0))) return `gives w = ${num(m(3, 2))} * z; a perspective projection gives w = -z`;
  return undefined;
}
