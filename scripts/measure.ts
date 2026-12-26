#!/usr/bin/env node
// measure.ts — task 6.2. What measure.yml checks and records about the installers it measures.
//
//   node scripts/measure.ts run <measure.json> <run.json>          the GitHub API's answer for the run
//   node scripts/measure.ts verify <measure.json> <dir>            <dir>/<artifact name>/… as downloaded
//   node scripts/measure.ts manifest <measure.json> <dir> <out>    verifies, then writes the manifest
//   node scripts/measure.ts record <out> <app> <kind> <source sha> what the harness was run against
//
// An artifact's digest is the gate's own (`digestDir`, ralph/lib/util.mjs), because measure.json
// copies its values from the gate's accepted record.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { digestDir } from "../ralph/lib/util.mjs";
import { isMainModule } from "./fetch-sidecars.ts";

export interface Artifact {
  name: string;
  sha256: string;
  bytes: number;
}

export interface MeasureInput {
  producer: { run_id: string; sha: string; ref: string; workflow: string };
  artifacts: Artifact[];
}

export const INSTALLERS = "installers";
export const SUMS = "SHA256SUMS.txt";

export function readInput(file: string): MeasureInput {
  const input = JSON.parse(readFileSync(file, "utf8")) as MeasureInput;
  const { run_id, sha, ref, workflow } = input.producer ?? {};
  if (!/^\d+$/.test(run_id ?? "") || !/^[0-9a-f]{40}$/.test(sha ?? "") || !ref || !workflow) {
    throw new Error(`${file} does not name a producer run`);
  }
  const names = (input.artifacts ?? []).map((artifact) => artifact.name).sort();
  if (names.join() !== [INSTALLERS, SUMS].sort().join()) {
    throw new Error(`${file} must name the artifacts ${INSTALLERS} and ${SUMS}, not: ${names.join(", ")}`);
  }
  return input;
}

/** The run the GitHub API describes is the one measure.json names, and it succeeded. */
export function checkRun(input: MeasureInput, run: Record<string, unknown>): void {
  const wanted: [string, string][] = [
    ["id", input.producer.run_id],
    ["head_sha", input.producer.sha],
    ["head_branch", input.producer.ref],
    ["path", `.github/workflows/${input.producer.workflow}`],
    ["conclusion", "success"],
  ];
  for (const [field, value] of wanted) {
    if (String(run[field]) !== value) {
      throw new Error(`the producer run's ${field} is ${String(run[field])}, expected ${value}`);
    }
  }
}

const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

/** Every artifact folder under `dir` has measure.json's digest, and each installer the sum the
 * producer wrote for it. Returns the installers' own sums. */
export function verify(input: MeasureInput, dir: string): Record<string, string> {
  for (const artifact of input.artifacts) {
    const folder = join(dir, artifact.name);
    if (!existsSync(folder)) throw new Error(`artifact ${artifact.name} was not downloaded to ${folder}`);
    const found = digestDir(folder);
    if (found.sha256 !== artifact.sha256 || found.bytes !== artifact.bytes) {
      throw new Error(
        `artifact ${artifact.name} does not match: expected ${artifact.sha256} (${artifact.bytes} bytes), ` +
          `found ${found.sha256} (${found.bytes} bytes)`,
      );
    }
  }
  const lines = readFileSync(join(dir, SUMS, SUMS), "utf8").split("\n").filter(Boolean);
  const sums = Object.fromEntries(
    lines.map((line) => {
      const [, hex, name] = /^([0-9a-f]{64}) {2}(.+)$/.exec(line) ?? [];
      if (!name) throw new Error(`not a line of ${SUMS}: ${line}`);
      return [name, hex];
    }),
  );
  const files = readdirSync(join(dir, INSTALLERS)).sort();
  if (files.join() !== Object.keys(sums).sort().join()) {
    throw new Error(`${SUMS} names other files than the installers: ${files.join(", ")}`);
  }
  for (const name of files) {
    if (sha256(join(dir, INSTALLERS, name)) !== sums[name]) throw new Error(`${name} does not match ${SUMS}`);
  }
  return sums;
}

export function manifest(input: MeasureInput, dir: string, env: NodeJS.ProcessEnv = process.env) {
  const files = verify(input, dir);
  return {
    producer: input.producer,
    artifacts: input.artifacts,
    installers: files,
    measured_by: { run_id: env.GITHUB_RUN_ID ?? null, sha: env.GITHUB_SHA ?? null },
  };
}

function write(out: string, value: unknown): void {
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(value, null, 2) + "\n");
}

function main([command, ...args]: string[]): void {
  if (command === "run" && args.length === 2) {
    checkRun(readInput(args[0]), JSON.parse(readFileSync(args[1], "utf8")) as Record<string, unknown>);
    console.log("measure: the producer run is the one measure.json names");
  } else if (command === "verify" && args.length === 2) {
    for (const [name, hex] of Object.entries(verify(readInput(args[0]), args[1]))) console.log(`${hex}  ${name}`);
    console.log("measure: every artifact matches measure.json");
  } else if (command === "manifest" && args.length === 3) {
    write(args[2], manifest(readInput(args[0]), args[1]));
  } else if (command === "record" && args.length === 4) {
    const [out, app, kind, source] = args;
    write(out, {
      os: process.platform,
      arch: process.arch,
      app: { kind, path: app, sha256: sha256(app), source_sha: source },
    });
  } else {
    throw new Error("usage: measure.ts run|verify|manifest|record …");
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(`measure: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
