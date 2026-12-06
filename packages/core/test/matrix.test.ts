import { describe, expect, it } from "vitest";
import { aboutMatrix } from "../src/browser/matrix.ts";

const persp = (fov: number, aspect: number, n: number, f: number) => {
  const s = 1 / Math.tan(fov / 2);
  return [s / aspect, 0, 0, 0, 0, s, 0, 0, 0, 0, (f + n) / (n - f), -1, 0, 0, (2 * f * n) / (n - f), 0];
};
const flip = (v: number[]) => v.map((_, i) => v[(i % 4) * 4 + Math.floor(i / 4)]!);
/** A camera at eye, turned by yaw: the view matrix, column by column. */
const view = (eye: number[], yaw: number) => {
  const [c, s] = [Math.cos(yaw), Math.sin(yaw)];
  const rows = [[c, 0, -s], [0, 1, 0], [s, 0, c]];
  const t = rows.map((r) => -r.reduce((n, x, i) => n + x * eye[i]!, 0));
  return [0, 1, 2].flatMap((k) => [rows[0]![k]!, rows[1]![k]!, rows[2]![k]!, 0]).concat([...t, 1]);
};

describe("what a matrix is", () => {
  it("a perspective projection, with its numbers, also one without an end", () => {
    expect(aboutMatrix(persp(Math.PI / 3, 16 / 9, 0.1, 100))).toBe("is a perspective projection (vertical field of view 60 degrees, near 0.1, far 100)");
    expect(aboutMatrix([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, -1, 0, 0, -0.2, 0])).toContain("far endless");
  });
  it("one with rows and columns swapped is named as that, and only that", () => {
    expect(aboutMatrix(flip(persp(1.2, 1.5, 0.1, 100)))).toMatch(/^is NOT a perspective projection as it stands, but its transpose is .*near 0\.1, far 100.*swapped/);
    expect(aboutMatrix(flip(view([3, 4, 5], 0.7)))).toContain("translation in the last row");
    expect(aboutMatrix([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, 3, 0, 0, 0.5, 0])).toBe("gives w = 3 * z; a perspective projection gives w = -z");
  });
  it("where a view matrix puts the camera", () => {
    expect(aboutMatrix(view([3, 4, 5], 0))).toBe("turns and moves without scaling; if it is a view matrix, the camera is at (3, 4, 5) and looks along (0, 0, -1), with up (0, 1, 0)");
    const turned = aboutMatrix(view([3, 4, 5], Math.PI / 2))!;
    expect(turned).toContain("camera is at (3, 4, 5) and looks along (-1, 0, 0)");
  });
  it("what is nothing, or nothing in particular", () => {
    expect(aboutMatrix([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])).toContain("identity");
    expect(aboutMatrix(new Array(16).fill(0))).toContain("all zeros");
    expect(aboutMatrix([Number.NaN, ...new Array(15).fill(1)])).toContain("not numbers");
    expect(aboutMatrix([2, 0, 0, 0, 0, 3, 0, 0, 0, 0, 1, 0, 5, 6, 7, 1])).toBeUndefined(); // scaled
    expect(aboutMatrix([1.2, 0.3, 0.1, 0.4, 0.2, 1.1, 0.5, 0.3, 0.1, 0.2, 0.9, 0.7, 1, 2, 3, 4])).toBeUndefined(); // a product
  });
});
