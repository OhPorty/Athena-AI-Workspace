// What this computer's hardware is doing, for the live view of a conversation: each NVIDIA GPU (through nvidia-smi,
// which comes with its driver), the processors' load and the memory in use. Read when asked, at most once a second
// however many viewers ask; a computer without nvidia-smi has no GPUs here and isn't asked again for a minute.

import { execFile } from "node:child_process";
import os from "node:os";

export interface GpuReading {
  name: string;
  /** Percent busy. */
  load?: number;
  memoryUsedMb?: number;
  memoryTotalMb?: number;
  temperatureC?: number;
  powerW?: number;
  powerLimitW?: number;
  fanPct?: number;
  clockMhz?: number;
}

export interface HardwareReading {
  at: number;
  gpus: GpuReading[];
  /** Percent of all processors busy since the reading before (undefined on the first). */
  cpuLoad?: number;
  cpuCount: number;
  memoryUsedMb: number;
  memoryTotalMb: number;
}

const GPU_FIELDS = ["name", "utilization.gpu", "memory.used", "memory.total", "temperature.gpu", "power.draw", "power.limit", "fan.speed", "clocks.sm"];

/** nvidia-smi's CSV, one GPU a line, fields as GPU_FIELDS. "[N/A]" and the like are left out. */
export function parseNvidiaSmi(csv: string): GpuReading[] {
  return csv
    .split("\n")
    .map((line) => line.split(",").map((f) => f.trim()))
    .filter((f) => f.length >= GPU_FIELDS.length && f[0])
    .map((f) => {
      const n = (i: number) => {
        const v = Number(f[i]);
        return f[i] !== "" && Number.isFinite(v) ? v : undefined;
      };
      return {
        name: f[0]!, load: n(1), memoryUsedMb: n(2), memoryTotalMb: n(3), temperatureC: n(4), powerW: n(5), powerLimitW: n(6), fanPct: n(7), clockMhz: n(8),
      };
    });
}

export class Hardware {
  private last?: { reading: HardwareReading; pending?: Promise<HardwareReading> };
  private cpuBefore = cpuTimes();
  private noGpuUntil = 0;

  constructor(private smi = "nvidia-smi") {}

  read(): Promise<HardwareReading> {
    if (this.last?.pending) return this.last.pending;
    if (this.last && Date.now() - this.last.reading.at < 1000) return Promise.resolve(this.last.reading);
    const pending = this.measure().then((reading) => {
      this.last = { reading };
      return reading;
    });
    this.last = { reading: this.last?.reading ?? { at: 0, gpus: [], cpuCount: 0, memoryUsedMb: 0, memoryTotalMb: 0 }, pending };
    return pending;
  }

  private async measure(): Promise<HardwareReading> {
    const gpus = await this.gpus();
    const now = cpuTimes();
    const busy = now.busy - this.cpuBefore.busy;
    const total = now.total - this.cpuBefore.total;
    this.cpuBefore = now;
    const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);
    return {
      at: Date.now(),
      gpus,
      cpuLoad: total > 0 ? Math.round((busy / total) * 100) : undefined,
      cpuCount: os.cpus().length,
      memoryUsedMb: mb(os.totalmem() - os.freemem()),
      memoryTotalMb: mb(os.totalmem()),
    };
  }

  private gpus(): Promise<GpuReading[]> {
    if (Date.now() < this.noGpuUntil) return Promise.resolve([]);
    return new Promise((resolve) => {
      execFile(this.smi, [`--query-gpu=${GPU_FIELDS.join(",")}`, "--format=csv,noheader,nounits"], { timeout: 3000, windowsHide: true }, (err, stdout) => {
        if (err) {
          this.noGpuUntil = Date.now() + 60_000;
          return resolve([]);
        }
        resolve(parseNvidiaSmi(stdout));
      });
    });
  }
}

function cpuTimes(): { busy: number; total: number } {
  let busy = 0;
  let total = 0;
  for (const c of os.cpus()) {
    const t = c.times;
    const all = t.user + t.nice + t.sys + t.idle + t.irq;
    total += all;
    busy += all - t.idle;
  }
  return { busy, total };
}
