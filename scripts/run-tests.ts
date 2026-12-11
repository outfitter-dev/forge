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
let interrupted: NodeJS.Signals | null = null;
const forward = (signal: NodeJS.Signals) => {
  interrupted ??= signal;
  child.kill(signal);
};
process.on("SIGINT", forward);
process.on("SIGTERM", forward);
try {
  const code = await child.exited;
  process.exitCode =
    interrupted === null ? code : 128 + (interrupted === "SIGINT" ? 2 : 15);
} finally {
  process.off("SIGINT", forward);
  process.off("SIGTERM", forward);
}
