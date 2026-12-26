import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The folder the measure specs write into (task 6.2); made if it is not there. */
export function outFolder(): string {
  const folder = process.env.ESSAYDOWN_MEASURE_OUT;
  if (!folder) throw new Error("ESSAYDOWN_MEASURE_OUT must name the folder to write into");
  mkdirSync(folder, { recursive: true });
  return folder;
}

export function writeResult(name: string, value: unknown): void {
  writeFileSync(join(outFolder(), name), JSON.stringify(value, null, 2) + "\n");
}
