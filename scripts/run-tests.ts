import { availableParallelism } from "node:os";

const workers = Math.max(1, Math.min(8, availableParallelism()));
const args = Bun.argv.slice(2);
const hasParallel = args.some(
  (arg) => arg === "--parallel" || arg.startsWith("--parallel=")
);
const command = [
  process.execPath,
  "test",
  ...(hasParallel ? [] : [`--parallel=${workers}`]),
  ...args,
];

const child = Bun.spawn(command, {
  stderr: "inherit",
  stdin: "inherit",
  stdout: "inherit",
});
process.exitCode = await child.exited;
