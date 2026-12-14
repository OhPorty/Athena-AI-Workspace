import { describe, expect, it } from "vitest";
import { Hardware, parseNvidiaSmi } from "../src/hardware.ts";

describe("hardware readings", () => {
  it("reads nvidia-smi's lines, leaving out what a card doesn't report", () => {
    expect(parseNvidiaSmi("NVIDIA GeForce RTX 2060, 37, 4981, 6144, 64, 28.63, [N/A], [N/A], 1110\n")).toEqual([
      { name: "NVIDIA GeForce RTX 2060", load: 37, memoryUsedMb: 4981, memoryTotalMb: 6144, temperatureC: 64, powerW: 28.63, powerLimitW: undefined, fanPct: undefined, clockMhz: 1110 },
    ]);
    expect(parseNvidiaSmi("")).toEqual([]);
  });

  it("without nvidia-smi there are no GPUs, and the processors and memory are still read", async () => {
    const h = await new Hardware("athena-no-such-command").read();
    expect(h.gpus).toEqual([]);
    expect(h.memoryTotalMb).toBeGreaterThan(0);
    expect(h.cpuCount).toBeGreaterThan(0);
  });
});
