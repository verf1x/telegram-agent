import { getHeapStatistics } from "node:v8";
import { readFileSync, statfsSync } from "node:fs";
import { dirname } from "node:path";
import type { BotConfig } from "./contracts.ts";

export interface Resources {
  memory: number;
  disk: number;
  cpuBusy: boolean;
}

function available(path: string): number {
  const fs = statfsSync(path);
  return fs.files && !fs.ffree ? 0 : fs.bavail * fs.bsize;
}

export function hostResources(config: BotConfig): Resources {
  // PSI measures time runnable processes spent waiting for CPU, even on a busy multi-core host.
  let cpuBusy = false;
  try {
    const pressure = readFileSync("/proc/pressure/cpu", "utf8");
    cpuBusy = Number(/^some avg10=([\d.]+)/.exec(pressure)?.[1]) >= 50;
  } catch { /* Linux without PSI */ }
  return {
    memory: process.availableMemory(),
    disk: Math.min(available(dirname(config.databasePath)), available(config.databasePath + ".files"), available(config.runtimeDir)),
    cpuBusy,
  };
}

export const GiB = 1024 ** 3;

export function canStart(host: Resources, starting: number): boolean {
  // Reserve the Docker budget for bursts before kernel counters reflect new containers.
  return !host.cpuBusy && host.memory >= (starting + 1) * GiB && host.disk > 0;
}

export function diskFull(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const {code,errcode} = error as NodeJS.ErrnoException & {errcode?:number};
  return code === "ENOSPC" || code === "EDQUOT" || (code === "ERR_SQLITE_ERROR" && errcode === 13);
}

// Leave room for fragments, joined UTF-16 strings, parsed JSON, base64 and other turns.
export function frameBudget():number {
  const heap=getHeapStatistics();
  return Math.floor(Math.min(process.availableMemory(),heap.heap_size_limit-heap.used_heap_size)/16);
}
