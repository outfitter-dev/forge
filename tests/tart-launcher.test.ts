import { expect, test } from "bun:test";

import { launchTartProjectCheck } from "../qualification/tart-launcher.ts";
import type { TartBackend } from "../qualification/tart-launcher.ts";

const subject = {
  base: "b".repeat(40),
  head: "a".repeat(40),
  repository: "example/project",
};
const imageDigest = `sha256:${"d".repeat(64)}`;
const runner = "/protected/check";
const toolBin = "/protected/bin";
const args = [runner, subject.repository, subject.head, subject.base, toolBin];

const fixture = () => {
  const calls: [string, string][] = [];
  const controller = new AbortController();
  const bundle = new Blob(["fixture bundle"]).stream();
  const trusted = { ...subject, bundle, imageDigest, runner, toolBin };
  const outputs: Uint8Array[] = [];
  const backend: TartBackend = {
    boot(id) {
      calls.push(["boot", id]);
      return Promise.resolve();
    },
    clone(id, pin) {
      calls.push(["clone", id]);
      return Promise.resolve(pin);
    },
    deliver(id, input) {
      calls.push(["deliver", id]);
      expect(input).toBe(bundle);
      return Promise.resolve();
    },
    destroy(id) {
      calls.push(["destroy", id]);
      return Promise.resolve();
    },
    run(id, job, stdout) {
      calls.push(["run", id]);
      expect(job).toEqual(subject);
      stdout(new Uint8Array([0, 255, 10]));
      return Promise.resolve(17);
    },
  };
  const launch = (argv = args) =>
    launchTartProjectCheck(
      argv,
      trusted,
      backend,
      controller.signal,
      (bytes) => {
        outputs.push(bytes);
      }
    );
  return { backend, calls, controller, launch, outputs, trusted };
};

test("only the bundle and admitted subject reach the guest, once per fresh clone", async () => {
  const ids = new Set<string>();
  for (const f of [fixture(), fixture()]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- prove sequential jobs do not reuse a clone
    expect(await f.launch()).toEqual({ code: 17, status: "exited" });
    expect(f.outputs).toEqual([new Uint8Array([0, 255, 10])]);
    const id = f.calls[0]?.[1];
    if (id === undefined || id === "") {
      throw new Error("Expected a fresh clone ID");
    }
    ids.add(id);
    expect(f.calls).toEqual(
      ["clone", "boot", "deliver", "run", "destroy"].map((step) => [step, id])
    );
  }
  expect(ids.size).toBe(2);
});

test.each(
  [
    args.slice(1),
    [...args, "--dir"],
    ["/other/check", ...args.slice(1)],
    [runner, "other/project", ...args.slice(2)],
    [runner, subject.repository, subject.base, subject.head, toolBin],
    [...args.slice(0, 4), "/other/bin"],
  ].map((argv) => ({ argv }))
)("rejects arguments outside the protected launch", async ({ argv }) => {
  const f = fixture();
  expect(await f.launch(argv)).toEqual({
    reason: "invalid-input",
    status: "blocked",
  });
  expect(f.calls).toEqual([]);
});

test.each([
  "",
  "latest",
  "sha256:abc",
  imageDigest.toUpperCase(),
  `${imageDigest}\n`,
])("refuses an unpinned image %j before allocating a clone", async (pin) => {
  const f = fixture();
  f.trusted.imageDigest = pin;
  expect(await f.launch()).toEqual({
    reason: "invalid-input",
    status: "blocked",
  });
  expect(f.calls).toEqual([]);
});

test.each([null, `sha256:${"e".repeat(64)}`])(
  "never boots a missing or mismatched image",
  async (observed) => {
    const f = fixture();
    f.backend.clone = (id, pin) => {
      f.calls.push(["clone", id]);
      expect(pin).toBe(imageDigest);
      return Promise.resolve(observed);
    };
    expect(await f.launch()).toEqual({
      reason: "image-unavailable",
      status: "blocked",
    });
    expect(f.calls.map(([step]) => step)).toEqual(["clone", "destroy"]);
  }
);

test.each(["clone", "boot", "deliver", "run", "destroy"] as const)(
  "reports %s failure and attempts teardown exactly once, even after partial creation",
  async (step) => {
    const f = fixture();
    f.backend[step] = (id: string): Promise<never> => {
      f.calls.push([step, id]);
      return Promise.reject(new Error("sensitive provider detail"));
    };
    expect(await f.launch()).toEqual({
      reason: `${step}-failed`,
      status: "blocked",
    });
    const steps = ["clone", "boot", "deliver", "run"];
    expect(f.calls.map(([name]) => name)).toEqual([
      ...steps.slice(
        0,
        step === "destroy" ? steps.length : steps.indexOf(step) + 1
      ),
      "destroy",
    ]);
  }
);

test.each([-1, 1.5, 256, Number.NaN])(
  "rejects invalid runner exit %s",
  async (code) => {
    const f = fixture();
    f.backend.run = () => Promise.resolve(code);
    expect(await f.launch()).toEqual({
      reason: "run-failed",
      status: "blocked",
    });
    expect(f.calls.at(-1)?.[0]).toBe("destroy");
  }
);

test("rejects a bundle already in use before creating a clone", async () => {
  const f = fixture();
  const reader = f.trusted.bundle.getReader();
  try {
    expect(await f.launch()).toEqual({
      reason: "invalid-input",
      status: "blocked",
    });
    expect(f.calls).toEqual([]);
  } finally {
    reader.releaseLock();
  }
});

test("pre-cancellation has no effects", async () => {
  const f = fixture();
  f.controller.abort();
  expect(await f.launch()).toEqual({ reason: "canceled", status: "blocked" });
  expect(f.calls).toEqual([]);
});

test("a stuck transport cannot delay teardown or forward late output", async () => {
  const f = fixture();
  const running = Promise.withResolvers<(bytes: Uint8Array) => void>();
  const pending = Promise.withResolvers<number>();
  f.backend.run = (id, _job, stdout) => {
    f.calls.push(["run", id]);
    running.resolve(stdout);
    return pending.promise;
  };
  const result = f.launch();
  const send = await running.promise;
  f.controller.abort();
  expect(await result).toEqual({ reason: "canceled", status: "blocked" });
  expect(f.calls.at(-1)?.[0]).toBe("destroy");
  send(new Uint8Array([42]));
  pending.resolve(0);
  expect(f.outputs).toEqual([]);
});

test("cancellation during clone prevents a late boot", async () => {
  const f = fixture();
  const pending = Promise.withResolvers<string>();
  f.backend.clone = (id) => {
    f.calls.push(["clone", id]);
    return pending.promise;
  };
  const result = f.launch();
  f.controller.abort();
  expect(await result).toEqual({ reason: "canceled", status: "blocked" });
  pending.resolve(imageDigest);
  await pending.promise;
  expect(f.calls.map(([name]) => name)).toEqual(["clone", "destroy"]);
});

test.each(["boot", "deliver"] as const)(
  "cancel during %s prevents late completion from starting the next phase",
  async (step) => {
    const f = fixture();
    const started = Promise.withResolvers<undefined>();
    const pending = Promise.withResolvers<undefined>();
    f.backend[step] = (id: string) => {
      f.calls.push([step, id]);
      started.resolve(undefined);
      return pending.promise;
    };
    const result = f.launch();
    await started.promise;
    f.controller.abort();
    expect(await result).toEqual({ reason: "canceled", status: "blocked" });
    pending.resolve(undefined);
    await pending.promise;
    expect(f.calls.map(([name]) => name)).toEqual(
      step === "boot"
        ? ["clone", "boot", "destroy"]
        : ["clone", "boot", "deliver", "destroy"]
    );
    expect(f.outputs).toEqual([]);
  }
);

test("failed teardown takes precedence over an otherwise successful exit", async () => {
  const f = fixture();
  f.backend.run = () => Promise.resolve(0);
  f.backend.destroy = () => Promise.reject(new Error("teardown unavailable"));
  expect(await f.launch()).toEqual({
    reason: "destroy-failed",
    status: "blocked",
  });
});

test("a cancellation during teardown cannot turn into success", async () => {
  const f = fixture();
  f.backend.destroy = () => {
    f.controller.abort();
    return Promise.resolve();
  };
  expect(await f.launch()).toEqual({ reason: "canceled", status: "blocked" });
});
