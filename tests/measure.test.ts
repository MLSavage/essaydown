// measure.test.ts — task 6.2. ci-inputs/measure.json is the accepted record of the producer gate,
// scripts/measure.ts refuses anything that does not match it, and measure.yml installs nothing
// before that check has passed.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { digestDir } from "../ralph/lib/util.mjs";
import { checkRun, readInput, verify, type MeasureInput } from "../scripts/measure.ts";
import { parseYaml } from "./workflow-yaml.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const inputFile = join(root, "ci-inputs/measure.json");
const input = readInput(inputFile);

describe("ci-inputs/measure.json", () => {
  // The record is outside the repository (/logs in the container, absent on a CI machine), so a
  // copy of it is committed, and where the record itself is there the copy must be its bytes.
  const copy = join(root, "tests/fixtures/6.1.g2h-accepted.json");
  const record = "/logs/ci/6.1.g2h/accepted.json";
  const accepted = JSON.parse(readFileSync(copy, "utf8")) as MeasureInput["producer"] & {
    artifacts: MeasureInput["artifacts"];
  };

  it("names the accepted run, its commit and every artifact's digest", () => {
    const { run_id, sha, ref, workflow } = accepted;
    expect(input.producer).toEqual({ run_id, sha, ref, workflow });
    expect(input.artifacts).toEqual(accepted.artifacts);
    expect(input.artifacts.length).toBeGreaterThan(0);
  });

  it("was copied from the record itself, where the record is there to read", () => {
    const source = existsSync(record) ? record : copy;
    expect(readFileSync(copy, "utf8")).toBe(readFileSync(source, "utf8"));
  });
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "essaydown-measure-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const NAMES = ["E_1_universal.dmg", "E_1_x64.msi", "E_1_amd64.deb", "E_1_amd64.AppImage"];
const hex = (value: string) => createHash("sha256").update(value).digest("hex");

/** A download of stand-in installers under `<dir>/producer`, and the measure.json that names it. */
function download(sums = NAMES.map((name) => `${hex(name)}  ${name}\n`).join("")): MeasureInput {
  const folder = join(dir, "producer");
  mkdirSync(join(folder, "installers"), { recursive: true });
  mkdirSync(join(folder, "SHA256SUMS.txt"), { recursive: true });
  for (const name of NAMES) writeFileSync(join(folder, "installers", name), name);
  writeFileSync(join(folder, "SHA256SUMS.txt/SHA256SUMS.txt"), sums);
  const artifacts = ["installers", "SHA256SUMS.txt"].map((name) => {
    const { sha256, bytes } = digestDir(join(folder, name));
    return { name, sha256, bytes };
  });
  return { producer: input.producer, artifacts };
}

const wrong = (of: MeasureInput, name: string): MeasureInput => ({
  ...of,
  artifacts: of.artifacts.map((a) => (a.name === name ? { ...a, sha256: "0".repeat(64) } : a)),
});

describe("verify", () => {
  const folder = () => join(dir, "producer");

  it("passes a download that matches, and gives each installer's sum", () => {
    expect(Object.keys(verify(download(), folder())).sort()).toEqual([...NAMES].sort());
  });

  it.each(["installers", "SHA256SUMS.txt"])("refuses a wrong digest for %s", (name) => {
    expect(() => verify(wrong(download(), name), folder())).toThrow(`artifact ${name} does not match`);
  });

  it("refuses an installer changed after the digest was taken", () => {
    const of = download();
    writeFileSync(join(folder(), "installers", NAMES[0]), NAMES[0].toUpperCase());
    expect(() => verify(of, folder())).toThrow("artifact installers does not match");
  });

  it("refuses a size that differs", () => {
    const of = download();
    const artifacts = of.artifacts.map((a) => ({ ...a, bytes: a.bytes + 1 }));
    expect(() => verify({ ...of, artifacts }, folder())).toThrow("does not match");
  });

  it("refuses a download with an artifact missing", () => {
    const of = download();
    rmSync(join(folder(), "installers"), { recursive: true });
    expect(() => verify(of, folder())).toThrow("artifact installers was not downloaded");
  });

  it("refuses an installer the producer's sums disagree with", () => {
    const sums = NAMES.map((name, at) => `${hex(at === 1 ? "other" : name)}  ${name}\n`).join("");
    expect(() => verify(download(sums), folder())).toThrow(`${NAMES[1]} does not match SHA256SUMS.txt`);
  });

  it("refuses sums that leave an installer out", () => {
    const sums = NAMES.slice(1).map((name) => `${hex(name)}  ${name}\n`).join("");
    expect(() => verify(download(sums), folder())).toThrow("names other files than the installers");
  });

  it("refuses a sums line that is not one", () => {
    expect(() => verify(download("nothing\n"), folder())).toThrow("not a line of SHA256SUMS.txt");
  });
});

describe("readInput", () => {
  const read = (value: unknown) => {
    writeFileSync(join(dir, "measure.json"), JSON.stringify(value));
    return () => readInput(join(dir, "measure.json"));
  };

  it("refuses a file that does not name a run", () => {
    expect(read({ artifacts: input.artifacts })).toThrow("does not name a producer run");
    expect(read({ ...input, producer: { ...input.producer, sha: "main" } })).toThrow("does not name a producer run");
  });

  it("refuses a file that names fewer artifacts, so that none goes unchecked", () => {
    expect(read({ ...input, artifacts: [] })).toThrow("must name the artifacts");
    expect(read({ ...input, artifacts: input.artifacts.slice(0, 1) })).toThrow("must name the artifacts");
  });
});

describe("checkRun", () => {
  const run = {
    id: Number(input.producer.run_id),
    head_sha: input.producer.sha,
    head_branch: input.producer.ref,
    path: `.github/workflows/${input.producer.workflow}`,
    conclusion: "success",
  };

  it("passes the named run", () => {
    expect(() => checkRun(input, run)).not.toThrow();
  });

  it.each(Object.keys(run))("refuses a run with another %s", (field) => {
    expect(() => checkRun(input, { ...run, [field]: "other" })).toThrow(`the producer run's ${field} is other`);
  });
});

type Step = { name?: string; id?: string; uses?: string; if?: string; run?: string; "continue-on-error"?: string };
type Job = { needs?: string; if?: string; steps: Step[]; "continue-on-error"?: string };

describe("measure.yml and a hash that does not match", () => {
  const jobs = (parseYaml(readFileSync(join(root, ".github/workflows/measure.yml"), "utf8")) as unknown as {
    jobs: Record<string, Job>;
  }).jobs;
  const checks = [
    ["producer", "Verify the producer artifacts and write the manifest"],
    ["measure", "Verify the producer artifacts"],
  ];

  /** The job's own verify script, run as GitHub runs it beside a download and a measure.json. */
  function step(job: string, name: string, of: MeasureInput) {
    for (const path of ["scripts/measure.ts", "scripts/fetch-sidecars.ts", "ralph/lib/util.mjs"]) {
      cpSync(join(root, path), join(dir, path));
    }
    cpSync(join(root, "package.json"), join(dir, "package.json"));
    mkdirSync(join(dir, "ci-inputs"), { recursive: true });
    writeFileSync(join(dir, "ci-inputs/measure.json"), JSON.stringify(of));
    const script = jobs[job].steps.find((s) => s.name === name)?.run as string;
    return spawnSync("bash", ["-eo", "pipefail", "-c", script], { cwd: dir, encoding: "utf8" });
  }

  describe.skipIf(process.platform === "win32").each(checks)("the %s job", (job, name) => {
    it("passes a download that matches", () => {
      const result = step(job, name, download());
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
    });

    it.each(["installers", "SHA256SUMS.txt"])("fails on a wrong hash for %s", (artifact) => {
      const result = step(job, name, wrong(download(), artifact));
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`artifact ${artifact} does not match`);
    });
  });

  it.each(checks)("lets nothing in the %s job run past the failed check", (job, name) => {
    const { steps } = jobs[job];
    const at = steps.findIndex((s) => s.name === name);
    expect(at).toBeGreaterThan(0);
    expect(steps[at].if).toBeUndefined();
    expect(jobs[job]["continue-on-error"]).toBeUndefined();
    expect(steps.filter((s) => s["continue-on-error"] !== undefined)).toEqual([]);
    // Nothing before the check installs or runs what was downloaded.
    const before = steps.slice(0, at).map((s) => s.run ?? "");
    expect(before.filter((run) => /producer\/|apt-get|msiexec|hdiutil/.test(run))).toEqual([]);
    // After it, a step that runs all the same either hangs on `ready` (itself skipped once the
    // check failed) or only uploads.
    for (const later of steps.slice(at + 1)) {
      if (!/always\(\)|cancelled\(\)|failure\(\)/.test(later.if ?? "")) continue;
      const harness = later.if?.includes("steps.ready.outcome == 'success'");
      expect(harness || later.uses?.startsWith("actions/upload-artifact@")).toBe(true);
    }
  });

  it("does not measure when the producer job failed", () => {
    expect(jobs.measure.needs).toBe("producer");
    expect(jobs.measure.if).toBeUndefined();
  });
});

// DECISIONS #080: on Windows the installed app launches and exports before anything lets a test tool
// into it. These read the step's script; the container has no PowerShell to run it with.
describe("measure.yml and the installed Windows app", () => {
  const { measure } = (parseYaml(readFileSync(join(root, ".github/workflows/measure.yml"), "utf8")) as unknown as {
    jobs: Record<string, Job>;
  }).jobs;
  const { steps } = measure;
  const install = steps.findIndex((s) => /msiexec/.test(s.run ?? ""));
  const check = steps.findIndex((s) => s.name === "Launch the installed app and export a PDF (Windows)");
  const setting = steps.findIndex((s) => /AdditionalBrowserArguments/.test(s.run ?? ""));
  const script = steps[check]?.run ?? "";
  const launch = script.indexOf("--launch-marker");
  const exported = script.indexOf("node scripts/export-smoke.mjs");

  it("launches it and exports from it after the install and before the registry setting", () => {
    expect(install).toBeGreaterThan(-1);
    expect(check).toBeGreaterThan(install);
    expect(setting).toBeGreaterThan(check);
    expect(launch).toBeGreaterThan(-1);
    expect(exported).toBeGreaterThan(launch);
  });

  it("can neither skip nor ignore the launch or the export on Windows", () => {
    expect(steps[check].if).toBe("runner.os == 'Windows'");
    expect(steps[check]["continue-on-error"]).toBeUndefined();
    expect(measure["continue-on-error"]).toBeUndefined();
    expect(script).toContain("$ErrorActionPreference = 'Stop'");
    // A marker that is not there and an export that fails each throw, and the catch that logs the
    // reason throws it on.
    expect(script).toMatch(/if \(\$found -ne \$version\) \{ throw /);
    expect(script.slice(exported)).toMatch(/^[^\n]*\n\s*if \(\$LASTEXITCODE -ne 0\) \{ throw /);
    expect(script).toMatch(/\} catch \{\n\s*"\$_" \| Add-Content \$log\n\s*throw\n\}/);
    expect(script).toContain("Tee-Object -FilePath $log");
    expect(script).toContain("'measure-out/one-workflow'");
    expect(script).toContain("Join-Path $out 'installed-app.log'");
  });

  it("waits until the app and its WebView2 processes are gone, and fails if one stays", () => {
    const after = script.slice(exported);
    expect(after).toContain("Name = 'desktop.exe' OR Name = 'msedgewebview2.exe'");
    expect(after).toContain("--webview-exe-name=desktop\\.exe");
    expect(after).toContain("$conf.identifier");
    expect(after).toMatch(/foreach \(\$second in 1\.\.\d+\) \{[^]*Stop-Process[^]*Start-Sleep/);
    expect(after).toMatch(/\$left = @\(& \$running\)\nif \(\$left\.Count -ne 0\) \{\n\s*throw [^\n]*\n\}\n$/);
  });
});
