import { config as base } from "./wdio.conf.js";

// Task 6.2, measure.yml: the shell harness against a binary it is given (an installed build, or on
// macOS a debug build of the producer's commit) instead of this checkout's target/debug. The caller
// picks the specs with `--spec`; `ESSAYDOWN_MEASURE_OUT` is where the two measure specs write.
const appBinaryPath = process.env.ESSAYDOWN_APP_BINARY;
if (!appBinaryPath) throw new Error("ESSAYDOWN_APP_BINARY must name the app to measure");

export const config: WebdriverIO.Config = {
  ...base,
  specs: ["./test/one-workflow.spec.ts", "./measure/*.spec.ts"],
  services: base.services?.map((entry) => {
    const [name, options] = entry as [string, Record<string, unknown>];
    return [name, { ...options, appBinaryPath }] as [string, Record<string, unknown>];
  }),
};
