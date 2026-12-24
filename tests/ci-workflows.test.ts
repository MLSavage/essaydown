// ci-workflows.test.ts — task 6.24 (DECISIONS #075). The CI machines are named exactly, a Windows
// job installs `unzip` before it needs it, one run shows every failing test step, a job that made
// no artifact does not fail `merge-logs`, `collect` names a missing installer, and every artifact
// keeps its name. Every file in .github/workflows is read, so a new one is covered.
// Task 6.27 (DECISIONS #076): when `launch-windows`, `verify-dmg` and `publish` start.
// Task 6.28 (DECISIONS #077, #078): `launch-macos` starts by the same rule.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseYaml } from "./workflow-yaml.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const folder = join(root, ".github/workflows");

type Step = {
  name?: string;
  id?: string;
  uses?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
  "continue-on-error"?: string;
};
type Row = Record<string, string>;
type Job = {
  "runs-on"?: string;
  uses?: string;
  if?: string;
  needs?: string | string[];
  steps?: Step[];
  strategy?: { matrix?: Record<string, unknown> };
  "continue-on-error"?: string;
  permissions?: Row;
};

const files = readdirSync(folder).filter((name) => /\.ya?ml$/.test(name));
const text = (file: string) => readFileSync(join(folder, file), "utf8");
const jobsIn = (yaml: string) => Object.entries((parseYaml(yaml) as unknown as { jobs: Record<string, Job> }).jobs);
const job = (file: string, name: string): Job => Object.fromEntries(jobsIn(text(file)))[name];

/** One row for each run of a job: its matrix's lists multiplied out, or its `include` entries. */
function rows(of: Job): Row[] {
  const matrix = of.strategy?.matrix;
  if (!matrix) return [{}];
  const { include, ...lists } = matrix as { include?: Row[] } & Record<string, string[]>;
  if (include) {
    if (Object.keys(lists).length > 0) throw new Error("a matrix with lists and include is not read here");
    return include;
  }
  return Object.entries(lists).reduce<Row[]>(
    (all, [key, values]) => all.flatMap((row) => values.map((value) => ({ ...row, [key]: value }))),
    [{}],
  );
}

function expand(template: string, row: Row): string {
  const out = template.replace(/\$\{\{\s*matrix\.([\w-]+)\s*\}\}/g, (all, key: string) => row[key] ?? all);
  if (out.includes("${{")) throw new Error(`cannot tell what this is: ${template}`);
  return out;
}

/** The machines a job can run on. A job that only calls another workflow has none of its own. */
function machines(of: Job): string[] {
  if (of.uses) return [];
  const runsOn = of["runs-on"];
  if (typeof runsOn !== "string") throw new Error(`runs-on is not one name: ${JSON.stringify(runsOn)}`);
  return rows(of).map((row) => expand(runsOn, row));
}

const PINNED = ["ubuntu-24.04", "macos-26", "windows-2025", "ubuntu-22.04"];
const unpinned = (yaml: string) =>
  jobsIn(yaml).flatMap(([name, of]) =>
    machines(of)
      .filter((machine) => !PINNED.includes(machine))
      .map((machine) => `${name}: ${machine}`),
  );

describe("the machines", () => {
  it.each(files)("are the pinned ones, none of them -latest (%s)", (file) => {
    expect(unpinned(text(file))).toEqual([]);
    const found = jobsIn(text(file)).filter(([, of]) => !of.uses);
    expect(found.length).toBe(text(file).match(/^ {4}runs-on:/gm)?.length);
  });

  it("refuse a -latest name written in place, in a matrix list and in an include entry", () => {
    const workflow = [
      "jobs:",
      "  a:",
      "    runs-on: ubuntu-latest",
      "  b:",
      "    strategy:",
      "      matrix:",
      "        os: [macos-26, macos-latest]",
      "    runs-on: ${{ matrix.os }}",
      "  c:",
      "    strategy:",
      "      matrix:",
      "        include:",
      "          - os: windows-latest",
      "    runs-on: ${{ matrix.os }}",
    ].join("\n");
    expect(unpinned(workflow)).toEqual(["a: ubuntu-latest", "b: macos-latest", "c: windows-latest"]);
  });

  it("keep the oldest supported Ubuntu for the Linux installers, with its reason", () => {
    expect(rows(job("build-installers.yml", "build")).find((row) => row.name === "linux")?.os).toBe("ubuntu-22.04");
    expect(text("build-installers.yml")).toMatch(/# The oldest Ubuntu with webkit2gtk-4\.1.*\n.*\n\s+- name: linux/);
    for (const name of ["launch-appimage", "launch-deb"]) {
      expect(machines(job("release-candidate.yml", name))).toEqual(["ubuntu-22.04"]);
    }
  });

  it.each(["test", "e2e-shell"])("run the %s job on all three, Windows recorded and not required", (name) => {
    const of = job("ci.yml", name);
    expect(machines(of)).toEqual(["ubuntu-24.04", "macos-26", "windows-2025"]);
    expect(of["continue-on-error"]).toBe("${{ matrix.os == 'windows-2025' }}");
  });

  it("let no other job's failure pass", () => {
    const passing = files.flatMap((file) =>
      jobsIn(text(file))
        .filter(([, of]) => of["continue-on-error"] !== undefined)
        .map(([name]) => `${file}:${name}`),
    );
    expect(passing).toEqual(["ci.yml:test", "ci.yml:e2e-shell"]);
  });
});

const OSES = ["Linux", "macOS", "Windows"] as const;
type Os = (typeof OSES)[number];
const key = (step: Step) => step.name ?? step.uses ?? "";

/** An `if:` as GitHub reads it, for the functions and contexts these workflows use. */
function holds(condition: string, state: { os: Os; failed: boolean; cancelled: boolean; outcomes: Row }): boolean {
  let source = condition.replace(/^\$\{\{\s*|\s*\}\}$/g, "");
  // A condition with no status function of its own gets `success() &&` in front.
  if (!/\b(always|success|failure|cancelled)\(\)/.test(source)) source = `success() && (${source})`;
  source = source
    .replace(/always\(\)/g, "true")
    .replace(/cancelled\(\)/g, String(state.cancelled))
    .replace(/failure\(\)/g, String(state.failed))
    .replace(/success\(\)/g, String(!state.failed && !state.cancelled))
    .replace(/runner\.os/g, `'${state.os}'`)
    .replace(/steps\.([\w-]+)\.outcome/g, (_, id: string) => `'${state.outcomes[id] ?? ""}'`);
  if (!/^(?:\s|true|false|'[^']*'|==|!=|&&|\|\||!|\(|\))+$/.test(source)) throw new Error(`not read here: ${condition}`);
  return new Function(`return ${source};`)() as boolean;
}

/** The steps a job starts, when those in `fails` fail and the run is cancelled after `cancelAfter`. */
function startedSteps(of: Job, os: Os, fails: string[] = [], cancelAfter?: string): Step[] {
  const state = { os, failed: false, cancelled: false, outcomes: {} as Row };
  const out: Step[] = [];
  for (const step of of.steps ?? []) {
    const runs = holds(step.if ?? "success()", state);
    const outcome = !runs ? "skipped" : fails.includes(key(step)) ? "failure" : "success";
    if (runs) out.push(step);
    if (outcome === "failure") state.failed = true;
    if (step.id) state.outcomes[step.id] = outcome;
    if (key(step) === cancelAfter) state.cancelled = true;
  }
  return out;
}

const started = (...args: Parameters<typeof startedSteps>) => startedSteps(...args).map(key);

const PLAYWRIGHT = "Playwright (e2e/web)";
const CONFORMANCE = "Runner conformance suite (RUNNER-SPEC §12, ubuntu leg only)";
const INSTALL_LINUX = "Install Playwright browser (Linux)";
const INSTALL_OTHER = "Install Playwright browser (macOS, Windows)";
const SUITES = {
  test: {
    gate: "tool-versions",
    steps: ["Lint", "Test", "Export validation (essay-fixture, pinned sidecars)", "Cargo test", INSTALL_LINUX, INSTALL_OTHER, PLAYWRIGHT, CONFORMANCE],
    on: (os: Os) => (os === "Linux" ? [INSTALL_OTHER] : [INSTALL_LINUX, CONFORMANCE]),
  },
  "e2e-shell": {
    gate: "build-app",
    steps: ["WebdriverIO (e2e/shell, Linux)", "WebdriverIO (e2e/shell, macOS, Windows)"],
    on: (os: Os) => [os === "Linux" ? "WebdriverIO (e2e/shell, macOS, Windows)" : "WebdriverIO (e2e/shell, Linux)"],
  },
};

describe.each(Object.entries(SUITES))("the %s job's test steps", (name, suite) => {
  const of = job("ci.yml", name);
  const steps = of.steps ?? [];
  const named = suite.steps.map((title) => steps.find((step) => step.name === title));
  const gate = steps.findIndex((step) => step.id === suite.gate);
  const ran = (all: string[]) => all.filter((title) => suite.steps.includes(title));
  const wanted = (os: Os) => suite.steps.filter((title) => !suite.on(os).includes(title));

  it("are all there, after the setup, with a condition of their own and no pardon", () => {
    expect(named.every(Boolean)).toBe(true);
    expect(gate).toBeGreaterThan(0);
    for (const step of named as Step[]) {
      expect(steps.indexOf(step)).toBeGreaterThan(gate);
      expect(step.if).toContain("!cancelled()");
      expect(step.if).toContain("steps.");
    }
    expect(steps.filter((step) => step["continue-on-error"] !== undefined)).toEqual([]);
  });

  it.each(OSES)("run although an earlier one failed (%s)", (os) => {
    expect(ran(started(of, os))).toEqual(wanted(os));
    for (const title of wanted(os)) {
      // Playwright's browser is its setup: a failed install skips it and nothing else.
      const lost = title === INSTALL_LINUX || title === INSTALL_OTHER ? [PLAYWRIGHT] : [];
      expect(ran(started(of, os, [title]))).toEqual(wanted(os).filter((other) => !lost.includes(other)));
    }
  });

  it.each(OSES)("do not run when a setup step failed (%s)", (os) => {
    const setup = started(of, os).filter((title) => steps.findIndex((step) => key(step) === title) <= gate);
    expect(setup.length).toBeGreaterThan(5);
    for (const title of setup) expect(ran(started(of, os, [title]))).toEqual([]);
  });

  it.each(OSES)("do not run once the run is cancelled (%s)", (os) => {
    expect(ran(started(of, os, [], key(steps[gate])))).toEqual([]);
  });
});

it("every command of the test job after its setup is one of its test steps", () => {
  const steps = job("ci.yml", "test").steps ?? [];
  const after = steps.slice(steps.findIndex((step) => step.id === "tool-versions") + 1);
  expect(after.filter((step) => step.run).map(key)).toEqual(SUITES.test.steps);
});

describe.each(["test", "e2e-shell"] as const)("unzip on Windows (%s)", (name) => {
  it("is installed before the first step that runs it, and before the tests", () => {
    const steps = job("ci.yml", name).steps ?? [];
    const install = steps.findIndex((step) => /choco install unzip --version=6\.0\.0\.20250209 /.test(step.run ?? ""));
    const use = steps.findIndex((step, i) => i !== install && /\bunzip\b/.test(step.run ?? ""));
    expect(install).toBeGreaterThanOrEqual(0);
    expect(steps[install].if).toBe("runner.os == 'Windows'");
    expect(use).toBeGreaterThan(install);
    expect(steps.findIndex((step) => step.id === SUITES[name].gate)).toBeGreaterThan(install);
  });
});

/** A workflow's `run:` script as GitHub runs it, with `programs` first on the PATH. */
function bash(cwd: string, script: string, programs: Row, env: Row = {}) {
  mkdirSync(join(cwd, "bin"), { recursive: true });
  for (const [name, body] of Object.entries(programs)) {
    writeFileSync(join(cwd, "bin", name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(cwd, "bin", name), 0o755);
  }
  return spawnSync("bash", ["-e", "-c", script], {
    cwd,
    env: { ...process.env, ...env, PATH: [join(cwd, "bin"), process.env.PATH].join(delimiter) },
    encoding: "utf8",
  });
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "essaydown-workflows-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const KINDS = ["test-logs", "playwright-report", "e2e-shell", "tauri-build", "export-validation"];

// The two scripts below run on Linux machines only.
describe.skipIf(process.platform === "win32")("merge-logs", () => {
  const steps = job("ci.yml", "merge-logs").steps ?? [];
  const list = steps.find((step) => step.id === "made") as Step;
  const merges = steps.filter((step) => step.uses?.startsWith("actions/upload-artifact/merge@"));

  /** The merges allowed to fail when the run holds these artifacts. */
  function pardoned(artifacts: string[], gh = `printf '%s\\n' ${artifacts.map((n) => `'${n}'`).join(" ")}`): string[] {
    const output = join(dir, "output");
    writeFileSync(output, "");
    const result = bash(
      dir,
      list.run as string,
      { gh: `[ "$3" = "repos/o/r/actions/runs/42/artifacts" ] || exit 9\n${gh}` },
      { GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "42", GITHUB_OUTPUT: output },
    );
    const outputs = Object.fromEntries(readFileSync(output, "utf8").split("\n").filter(Boolean).map((l) => l.split("=")));
    expect(result.status === 0).toBe(Object.keys(outputs).length > 0);
    return merges
      .filter((step) => {
        const tested = /^\$\{\{ steps\.made\.outputs\.([\w-]+) == 'false' \}\}$/.exec(step["continue-on-error"] ?? "");
        return outputs[(tested as RegExpExecArray)[1]] === "false";
      })
      .map((step) => (step.with as Row).name);
  }

  it("merges the five, each whatever the others did", () => {
    expect(merges.map((step) => (step.with as Row).pattern)).toEqual(merges.map((step) => `${(step.with as Row).name}-*`));
    expect(merges.map((step) => (step.with as Row).name).sort()).toEqual([...KINDS].sort());
    for (const step of merges) expect(step.if).toBe("always()");
    expect(list.env?.GH_TOKEN).toBe("${{ github.token }}");
    expect(job("ci.yml", "merge-logs").permissions).toEqual({ actions: "read" });
  });

  it("may fail only the merges that have nothing to merge", () => {
    expect(pardoned(KINDS.map((kind) => `${kind}-ubuntu-latest`))).toEqual([]);
    for (const missing of KINDS) {
      // The other kinds are there, and a name without the machine is not one of this kind.
      const artifacts = [...KINDS.filter((kind) => kind !== missing).map((kind) => `${kind}-macos-latest`), missing];
      expect(pardoned(artifacts)).toEqual([missing]);
    }
    expect(pardoned([]).sort()).toEqual([...KINDS].sort());
  });

  it("may fail none of them when the list could not be read", () => {
    expect(pardoned([], "exit 1")).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")("release-candidate.yml's collect", () => {
  const collect = job("release-candidate.yml", "collect");
  const script = collect.steps?.find((step) => step.name?.startsWith("Write SHA256SUMS.txt"))?.run as string;
  const INSTALLERS = { dmg: "E_1_universal.dmg", msi: "E_1_x64.msi", deb: "E_1_amd64.deb", AppImage: "E_1_amd64.AppImage" };

  function sums(names: string[] | null) {
    mkdirSync(join(dir, "scripts"));
    for (const file of ["installers.ts", "fetch-sidecars.ts"]) {
      copyFileSync(join(root, "scripts", file), join(dir, "scripts", file));
    }
    if (names) {
      mkdirSync(join(dir, "installers"));
      for (const name of names) writeFileSync(join(dir, "installers", name), name);
    }
    return bash(dir, script, { sha256sum: "exit 0" });
  }

  it("runs after a failed build too", () => {
    expect(collect.if).toBe("${{ !cancelled() }}");
  });

  it("sums four installers", () => {
    const result = sums(Object.values(INSTALLERS));
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(readFileSync(join(dir, "SHA256SUMS.txt"), "utf8").trim().split("\n")).toHaveLength(4);
  });

  it.each(Object.keys(INSTALLERS))("says that the .%s is missing", (kind) => {
    const result = sums(Object.entries(INSTALLERS).filter(([k]) => k !== kind).map(([, name]) => name));
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(new RegExp(`found\\s+3; missing: \\.${kind}\n`));
  });

  it("names all four when nothing was downloaded", () => {
    const result = sums(null);
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/found\s+0; missing: \.dmg \.msi \.deb \.AppImage\n/);
  });

  it("refuses a fifth file", () => {
    const result = sums([...Object.values(INSTALLERS), "extra.txt"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/found\s+5; missing: none\n/);
  });
});

describe.skipIf(process.platform === "win32")("installer-linux", () => {
  const steps = job("build-installers.yml", "build").steps ?? [];
  const gather = steps.find((step) => step.id === "gather-linux") as Step;

  it.each([
    ["both", ["dist-deb/a.deb", "dist-appimage/a.AppImage"]],
    ["the .deb alone", ["dist-deb/a.deb"]],
    ["the AppImage alone", ["dist-appimage/a.AppImage"]],
  ])("holds %s, whichever was built", (_, built) => {
    for (const path of built) {
      mkdirSync(join(dir, dirname(path)), { recursive: true });
      writeFileSync(join(dir, path), path);
    }
    expect(bash(dir, gather.run as string, {}).status).toBe(0);
    expect(readdirSync(join(dir, "dist-linux")).sort()).toEqual(built.map((path) => path.split("/")[1]).sort());
  });
});

const osOf = (machine: string): Os =>
  machine.startsWith("ubuntu-") ? "Linux" : machine.startsWith("macos-") ? "macOS" : "Windows";

/** Every name a successful run of the workflow uploads or merges into, on each of its machines. */
function artifacts(file: string): string[] {
  return jobsIn(text(file)).flatMap(([, of]) => {
    const on = machines(of);
    return rows(of).flatMap((row, i) =>
      of.uses
        ? []
        : startedSteps(of, osOf(on[i]))
            .filter((step) => step.uses?.startsWith("actions/upload-artifact"))
            .map((step) => expand((step.with as Row).name, row)),
    );
  });
}

const onEach = (kinds: string[], on: string[]) => kinds.flatMap((kind) => on.map((os) => `${kind}-${os}`));
const THREE = ["ubuntu-latest", "macos-latest", "windows-latest"];

/** What each workflow uploaded at 3456f5f. */
const UPLOADED: Record<string, string[]> = {
  "ci.yml": [
    ...onEach(["test-logs", "export-validation", "playwright-report", "e2e-shell"], THREE),
    ...onEach(["tauri-build"], ["macos-latest", "windows-latest"]),
    "macos-debug-dmg",
    ...KINDS,
  ],
  "build-installers.yml": ["installer-macos", "installer-linux", "installer-windows"],
  "release-candidate.yml": ["installers", "SHA256SUMS.txt"],
  "release.yml": [],
};

describe("artifact names", () => {
  it.each(Object.keys(UPLOADED))("are all still uploaded (%s)", (file) => {
    const now = artifacts(file);
    expect(UPLOADED[file].filter((name) => !now.includes(name))).toEqual([]);
    expect(new Set(now).size).toBe(now.length);
  });

  it.each(["release-candidate.yml", "release.yml"])("are collected for the four installers and no other (%s)", (file) => {
    const patterns = jobsIn(text(file))
      .flatMap(([, of]) => of.steps ?? [])
      .flatMap((step) => step.with?.pattern ?? []);
    expect(patterns).toEqual(["installer-{macos,windows,deb,appimage}"]);
    for (const kind of ["macos", "windows", "deb", "appimage"]) {
      expect(artifacts("build-installers.yml")).toContain(`installer-${kind}`);
    }
  });
});

type Result = "success" | "failure" | "cancelled" | "skipped";

/**
 * How each job of a workflow ends when the jobs in `ends` end that way and the rest succeed, as
 * GitHub decides whether a job starts: success() and failure() look at every job it needs, directly
 * or through another, and a job that does not start ends `skipped`. `cancelled` is the run's.
 */
function results(file: string, ends: Record<string, Result> = {}, cancelled = false): Record<string, Result> {
  const all: Record<string, Job> = Object.fromEntries(jobsIn(text(file)));
  const out: Record<string, Result> = {};
  const above = (name: string): string[] =>
    [all[name].needs ?? []].flat().flatMap((needed) => [needed, ...above(needed)]);
  const end = (name: string): Result => {
    if (out[name]) return out[name];
    const before = above(name).map(end);
    const runs = holdsJob(all[name].if ?? "success()", {
      succeeded: !cancelled && before.every((result) => result === "success"),
      failed: before.includes("failure"),
      cancelled,
    });
    return (out[name] = runs ? (ends[name] ?? "success") : "skipped");
  };
  Object.keys(all).forEach(end);
  return out;
}

const starts = (file: string, name: string, ...args: [Record<string, Result>?, boolean?]) =>
  results(file, ...args)[name] !== "skipped";

/** A job's `if:`, for the status functions; anything else in it throws. */
function holdsJob(condition: string, state: { succeeded: boolean; failed: boolean; cancelled: boolean }): boolean {
  let source = condition.replace(/^\$\{\{\s*|\s*\}\}$/g, "");
  if (!/\b(always|success|failure|cancelled)\(\)/.test(source)) source = `success() && (${source})`;
  source = source
    .replace(/always\(\)/g, "true")
    .replace(/cancelled\(\)/g, String(state.cancelled))
    .replace(/failure\(\)/g, String(state.failed))
    .replace(/success\(\)/g, String(state.succeeded));
  if (!/^(?:\s|true|false|&&|\|\||!|\(|\))+$/.test(source)) throw new Error(`not read here: ${condition}`);
  return new Function(`return ${source};`)() as boolean;
}

/**
 * The `build` job calls build-installers.yml, whose one job builds on three machines. The caller sees
 * one result: `failure` when any of them failed, else `cancelled` when any was cancelled. A job's
 * `if:` cannot read the matrix, so a build is skipped only with the other two.
 */
const BUILDS = ["macos", "linux", "windows"] as const;
type Build = (typeof BUILDS)[number];
const BUILD_ENDS = ["failure", "cancelled", "skipped"] as const;
const buildCall = (ends: Partial<Record<Build, Result>>): Result =>
  BUILD_ENDS.find((result) => Object.values(ends).includes(result)) ?? "success";

const LAUNCHES = [
  { name: "launch-windows", own: "windows", file: ".msi", others: ["macos", "linux"], titles: ["macOS", "Linux"] },
  { name: "launch-macos", own: "macos", file: ".dmg", others: ["windows", "linux"], titles: ["Windows", "Linux"] },
] as const;

describe.each(LAUNCHES)("release-candidate.yml's $name (tasks 6.27, 6.28)", ({ name, own, file, others, titles }) => {
  const candidate = "release-candidate.yml";
  const launch = job(candidate, name);

  it("waits for the three builds", () => {
    expect(rows(job("build-installers.yml", "build")).map((row) => row.name)).toEqual(BUILDS);
    expect(launch.needs).toBe("build");
  });

  it.each(
    (["failure", "cancelled"] as const).flatMap((result) => [
      [`the ${titles[0]} build`, result, { [others[0]]: result }],
      [`the ${titles[1]} build`, result, { [others[1]]: result }],
      ["both", result, { [others[0]]: result, [others[1]]: result }],
    ] as const),
  )("starts when %s ended in %s", (_, result, ends) => {
    expect(buildCall(ends)).toBe(result);
    expect(starts(candidate, name, { build: buildCall(ends) })).toBe(true);
  });

  it("starts after a good build, and not once the run is cancelled", () => {
    expect(starts(candidate, name)).toBe(true);
    for (const result of ["success", "failure", "cancelled"] as const) {
      expect(starts(candidate, name, { build: result }, true)).toBe(false);
    }
  });

  it("has the condition the other three launch jobs have", () => {
    const launches = jobsIn(text(candidate)).filter(([other]) => other.startsWith("launch-") && other !== name);
    expect(launches).toHaveLength(3);
    for (const [, other] of launches) expect(launch.if).toBe(other.if);
  });

  it(`fails at the download when its ${file} is missing`, () => {
    const steps = launch.steps ?? [];
    const download = steps.findIndex((step) => step.uses?.startsWith("actions/download-artifact@"));
    // Downloaded by name, a missing artifact is an error; by pattern it is not.
    expect(steps[download].with).toEqual({ name: `installer-${own}`, path: "dist" });
    expect(steps[download].if).toBeUndefined();
    expect(steps.slice(0, download).map(key)).toEqual(["actions/checkout@v4"]);
  });
});

it("no job or step of the release candidate is excused", () => {
  for (const [, of] of jobsIn(text("release-candidate.yml"))) {
    expect(of["continue-on-error"]).toBeUndefined();
    expect((of.steps ?? []).filter((step) => step["continue-on-error"] !== undefined)).toEqual([]);
  }
});

describe("release.yml's verify-dmg and publish (task 6.27)", () => {
  const release = "release.yml";

  it("publish starts after good builds and a good .dmg check", () => {
    expect(starts(release, "publish")).toBe(true);
  });

  it.each(BUILDS.flatMap((build) => BUILD_ENDS.map((result) => [build, result] as const)))(
    "publish does not start when the %s build ended in %s",
    (build, result) => {
      const ends = { build: buildCall({ [build]: result }) };
      expect(starts(release, "verify-dmg", ends)).toBe(false);
      expect(starts(release, "publish", ends)).toBe(false);
    },
  );

  it.each(BUILD_ENDS)("publish does not start when verify-dmg ended in %s", (result) => {
    expect(starts(release, "publish", { "verify-dmg": result })).toBe(false);
  });

  it("need every build, with no condition of their own", () => {
    expect(job(release, "verify-dmg").needs).toBe("build");
    expect(job(release, "publish").needs).toEqual(["build", "verify-dmg"]);
    for (const name of ["verify-dmg", "publish"]) expect(job(release, name).if).toBeUndefined();
  });
});
