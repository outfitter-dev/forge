import { renderCheckRun } from "./check-run.ts";
import { nextBackstop } from "./coordinator-backstop.ts";
import {
  affects,
  alarmFor,
  emptyState,
  markWork,
  MAX_REMEMBERED_WAITS,
  pendingDecision,
  retainedWork,
  shownWhileWaiting,
  spareWork,
  without,
} from "./coordinator-state.ts";
import type {
  CandidateRecord,
  CoordinatorState,
  CoordinatorStore,
  PendingWork,
} from "./coordinator-state.ts";
import type { Decided } from "./gate-reading.ts";
import { appAvailable, evaluateCommit } from "./gate.ts";
import type { GateDeps, GateJob } from "./gate.ts";
import { appJwt, createCheckRun, installationToken } from "./github-app.ts";
import {
  configuredRepositories,
  resolveRepositoryEnv,
} from "./repositories.ts";

export type {
  CoordinatorState,
  CoordinatorStore,
} from "./coordinator-state.ts";
export const MAX_PENDING_COMMITS = 100;

/** One repository/branch owns one durable outbox and one publication sequence. */
export class GateCoordinator {
  private tail: Promise<void> = Promise.resolve();
  private readonly store: CoordinatorStore;
  private readonly deps: GateDeps;
  private knownRepository: string | null = null;
  /**
   * The waiting check this instance last wrote for a commit. It is kept in
   * memory only, so a restart or a new deployment starts with none and writes
   * again instead of trusting a record another version may have outdated.
   */
  private readonly waiting = new Map<string, { id: number; shown: string }>();
  /**
   * When the armed five-second retry is due. A save before that time keeps
   * it, so deliveries for other commits cannot keep moving a retry away.
   */
  private retryAt: number | null = null;

  constructor(store: CoordinatorStore, deps: GateDeps) {
    this.store = store;
    this.deps = deps;
  }

  private currentRepository(): string {
    try {
      const repo = this.store.read()?.repository;
      if (repo !== undefined) {
        this.knownRepository = repo;
        return repo;
      }
    } catch {
      // Storage read failed during error reporting; fall back to cached or default repo.
    }
    return this.knownRepository ?? this.deps.env.FORGE_REPOSITORY;
  }

  private read(): CoordinatorState {
    const state = this.store.read() ?? emptyState();
    if (state.version !== 1) {
      throw new Error("Unsupported Forge coordinator state");
    }
    if (state.repository !== undefined) {
      this.knownRepository = state.repository;
    }
    return state;
  }

  private async save(state: CoordinatorState): Promise<void> {
    if (state.repository !== undefined) {
      this.knownRepository = state.repository;
    }
    const { alarmAt, retryAt } = alarmFor(state, this.deps.now(), this.retryAt);
    await this.store.save(state, alarmAt);
    this.retryAt = retryAt;
  }

  private isExplicitlyDisabled(state: CoordinatorState): boolean {
    const configured = configuredRepositories(this.deps.env);
    if (configured === null) {
      return false;
    }
    const repository = state.repository ?? this.deps.env.FORGE_REPOSITORY;
    return !configured.has(repository);
  }

  /** Called during object construction only when no alarm already exists. */
  recover(): Promise<void> {
    const state = this.read();
    if (this.isExplicitlyDisabled(state)) {
      return this.store.save(state, null);
    }
    return this.save(state);
  }

  private scopedDeps(): GateDeps {
    const repository = this.read().repository ?? this.deps.env.FORGE_REPOSITORY;
    const scopedEnv = resolveRepositoryEnv(this.deps.env, repository);
    if (scopedEnv === null) {
      throw new Error("Repository is not configured for Forge gate");
    }
    return scopedEnv === this.deps.env
      ? this.deps
      : { ...this.deps, env: scopedEnv };
  }

  async receive(job: GateJob): Promise<void> {
    const state = this.read();
    const targetRepository = job.repository ?? this.deps.env.FORGE_REPOSITORY;
    if (resolveRepositoryEnv(this.deps.env, targetRepository) === null) {
      throw new Error("Repository is not configured for Forge gate");
    }
    const existingRepository =
      state.repository ??
      (state.generation > 0 ||
      Object.keys(state.work).length > 0 ||
      Object.keys(state.candidates).length > 0
        ? this.deps.env.FORGE_REPOSITORY
        : undefined);
    if (
      existingRepository !== undefined &&
      existingRepository !== targetRepository
    ) {
      throw new Error("Forge coordinator repository mismatch");
    }
    state.repository = targetRepository;
    const affected = Object.entries(state.candidates).filter(
      ([sha, candidate]) => affects(job, sha, candidate)
    );
    let full =
      state.work[job.sha] === undefined &&
      Object.keys(state.work).length >= MAX_PENDING_COMMITS;
    const spare = full ? spareWork(state) : undefined;
    if (spare !== undefined) {
      state.work = without(state.work, spare);
      full = false;
    }
    if (full && affected.length === 0) {
      throw new Error("Forge coordinator is full; retry this delivery");
    }
    state.generation += 1;
    for (const [, candidate] of affected) {
      candidate.dirty = true;
      candidate.generation = state.generation;
    }
    // Known candidate invalidations have a separate durable slot and cannot
    // be crowded out by unrelated ordinary PR refreshes.
    if (!full) {
      const previous = state.work[job.sha]?.job;
      state.work[job.sha] = {
        generation: state.generation,
        job: { ...job, options: { ...previous?.options, ...job.options } },
      };
    }
    await this.save(state);
  }

  /**
   * Serializes external publications without blocking incoming invalidations.
   * A delivery names its commit so that commit is read first; an alarm names
   * none and takes the oldest retained work.
   */
  drain(delivered?: string): Promise<void> {
    const running = this.tail.then(() => this.run(delivered));
    // oxlint-disable-next-line promise/prefer-await-to-callbacks -- The next publication must proceed even if this tail failed.
    this.tail = running.catch((error: unknown) => {
      this.deps.log({
        error: String(error),
        event: "gate.coordinator-storage-failed",
        repository: this.currentRepository(),
      });
    });
    return running;
  }

  private async publish(
    generation: number,
    sha: string,
    decision: Decided,
    write: (value: Decided) => Promise<number>
  ): Promise<number> {
    let state = this.read();
    if (decision.candidate === true) {
      const previous = state.candidates[sha];
      const candidate: CandidateRecord = {
        ...previous,
        decision,
        dirty: true,
        generation: state.candidates[sha]?.generation ?? generation,
        invalidated: false,
        retired: false,
      };
      const relevant = Object.values(state.work)
        .filter((work) => affects(work.job, sha, candidate))
        .map((work) => work.generation);
      candidate.generation = Math.max(candidate.generation, ...relevant);
      state.candidates[sha] = candidate;
      // The candidate-to-PR mapping and a retry alarm exist before green can
      // leave this object, including when the process dies during the write.
      await this.save(state);
    }
    state = this.read();
    const revision =
      state.candidates[sha]?.generation ??
      state.work[sha]?.generation ??
      generation;
    const current =
      revision <= generation ? decision : pendingDecision(decision);
    const id = await this.writeOnce(sha, current, write);
    state = this.read();
    const work = state.work[sha];
    if (work !== undefined && work.generation <= generation) {
      markWork(work, current, this.deps.now());
    }
    const candidate = state.candidates[sha];
    if (candidate !== undefined) {
      candidate.decision = current;
      candidate.dirty =
        candidate.generation > generation ||
        current.verdict.conclusion === "pending" ||
        (current.candidateReconciliation === true &&
          current.retiredCandidate !== true);
      candidate.invalidated = current.verdict.conclusion !== "success";
      candidate.retired = current.retiredCandidate === true && !candidate.dirty;
      if (current.candidateReconciliation === true) {
        candidate.confirmationAttempts =
          (candidate.confirmationAttempts ?? 0) + 1;
      } else if (current.verdict.conclusion === "success") {
        candidate.passed = current;
        candidate.confirmationAttempts = 0;
      } else {
        delete candidate.passed;
      }
    }
    await this.save(state);
    return id;
  }

  /**
   * Writes a check unless the same waiting check is already the last one this
   * instance wrote for the commit. A failed write leaves no record, so the
   * next attempt writes again.
   */
  private async writeOnce(
    sha: string,
    decision: Decided,
    write: (value: Decided) => Promise<number>
  ): Promise<number> {
    const waits = decision.verdict.conclusion === "pending";
    const shown = shownWhileWaiting(decision);
    const last = this.waiting.get(sha);
    if (waits && last?.shown === shown) {
      return last.id;
    }
    this.waiting.delete(sha);
    const id = await write(decision);
    if (waits) {
      const [oldest] = this.waiting.keys();
      if (oldest !== undefined && this.waiting.size >= MAX_REMEMBERED_WAITS) {
        this.waiting.delete(oldest);
      }
      this.waiting.set(sha, { id, shown });
    }
    return id;
  }

  private evaluationDeps(generation: number): GateDeps {
    return {
      ...this.scopedDeps(),
      invalidateCandidates: (keep) => this.invalidateCandidatePolicy(keep),
      knownCandidate: (sha) => {
        const candidate = this.read().candidates[sha];
        return candidate === undefined
          ? undefined
          : {
              decision: candidate.decision,
              ...(candidate.passed === undefined
                ? {}
                : { passed: candidate.passed }),
              confirmationAttempts: candidate.confirmationAttempts ?? 0,
            };
      },
      publish: (sha, decision, write) =>
        this.publish(generation, sha, decision, write),
    };
  }

  private async invalidateCandidatePolicy(
    keep?: ReadonlySet<string>
  ): Promise<void> {
    const state = this.read();
    const candidates = Object.entries(state.candidates)
      .filter(([sha]) => keep?.has(sha) !== true)
      .map(([, candidate]) => candidate)
      .filter(
        (candidate) =>
          !candidate.retired &&
          !candidate.dirty &&
          candidate.decision.verdict.conclusion === "success"
      );
    if (candidates.length > 0) {
      for (const candidate of candidates) {
        candidate.dirty = true;
      }
      await this.save(state);
    }
    await this.invalidateKnown();
  }

  private async invalidateKnown(): Promise<void> {
    const records = Object.entries(this.read().candidates).filter(
      ([, candidate]) =>
        candidate.dirty && !candidate.invalidated && !candidate.retired
    );
    if (records.length === 0) {
      return;
    }
    const { env } = this.scopedDeps();
    if (!appAvailable(env)) {
      throw new Error("GitHub App is unavailable for candidate invalidation");
    }
    const jwt = await appJwt(
      env.GITHUB_APP_PRIVATE_KEY,
      env.GITHUB_APP_CLIENT_ID,
      this.deps.now()
    );
    const token = await installationToken(
      this.deps.fetch,
      jwt,
      env.FORGE_REPOSITORY
    );
    for (const [sha, record] of records) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- Candidate writes share one publication order.
        await this.invalidateOne(sha, record, token, env);
      } catch (error) {
        this.deps.log({
          error: String(error),
          event: "gate.coordinator-retry",
          repository: env.FORGE_REPOSITORY,
          sha,
        });
      }
    }
  }

  private async invalidateOne(
    sha: string,
    record: CandidateRecord,
    token: string,
    env: GateDeps["env"]
  ): Promise<void> {
    const revoked = pendingDecision(record.decision);
    await this.writeOnce(sha, revoked, (decision) =>
      createCheckRun(
        this.deps.fetch,
        token,
        env.FORGE_REPOSITORY,
        renderCheckRun({
          context: env.BUILDKITE_STATUS_CONTEXT,
          holdLabel: env.FORGE_HOLD_LABEL,
          now: this.deps.now(),
          sha,
          status: decision.status,
          verdict: decision.verdict,
        })
      )
    );
    const state = this.read();
    const current = state.candidates[sha];
    if (current !== undefined) {
      current.invalidated = true;
      await this.save(state);
    }
  }

  private async evaluate(
    sha: string,
    generation: number,
    job?: GateJob,
    delivered = false
  ): Promise<void> {
    if (delivered && job?.source.startsWith("github:check_run.") === true) {
      // A person asked for the check again, so it is written again, once.
      this.waiting.delete(sha);
    }
    const result = await evaluateCommit(
      this.evaluationDeps(generation),
      sha,
      job?.options
    );
    this.deps.log({
      ...result,
      event: "gate.evaluated",
      generation,
      repository: this.read().repository ?? this.deps.env.FORGE_REPOSITORY,
      sha,
      source: job?.source ?? "coordinator:retry",
    });
    const state = this.read();
    if (result.outcome === "skipped") {
      if (state.candidates[sha]?.dirty === true) {
        throw new Error("Candidate refresh has incomplete evidence");
      }
      const work = state.work[sha];
      if (
        work !== undefined &&
        work.generation <= generation &&
        (work.pending === true || work.backstop !== undefined)
      ) {
        work.pending = false;
        delete work.backstop;
        await this.save(state);
      }
    }
  }

  private async run(delivered?: string): Promise<void> {
    const initial = this.read();
    if (this.isExplicitlyDisabled(initial)) {
      this.deps.log({
        event: "gate.coordinator-disabled",
        repository: initial.repository ?? this.deps.env.FORGE_REPOSITORY,
      });
      await this.store.save(initial, null);
      return;
    }
    try {
      await this.invalidateKnown();
      const snapshot = this.read();
      const { generation } = snapshot;
      const own =
        delivered === undefined ? undefined : snapshot.work[delivered];
      const selected: [string, PendingWork] | undefined =
        delivered === undefined || own === undefined
          ? retainedWork(snapshot, this.deps.now())
          : [delivered, own];
      let selectedDone = false;
      if (selected !== undefined) {
        selectedDone = await this.attempt(
          selected[0],
          generation,
          await this.jobFor(selected[0], selected[1]),
          own !== undefined
        );
      }
      await this.invalidateKnown();
      const dirty = Object.entries(this.read().candidates).filter(
        ([sha, candidate]) =>
          candidate.dirty && (sha !== selected?.[0] || !selectedDone)
      );
      for (const [sha] of dirty) {
        // oxlint-disable-next-line no-await-in-loop -- All candidate publications use this single sequence.
        await this.attempt(sha, generation);
      }
      await this.invalidateKnown();
      const state = this.read();
      if (
        selected !== undefined &&
        state.work[selected[0]]?.generation === selected[1].generation
      ) {
        const current = state.work[selected[0]];
        state.work = without(state.work, selected[0]);
        if (
          !selectedDone ||
          current?.pending === true ||
          current?.backstop !== undefined
        ) {
          state.work[selected[0]] = current ?? selected[1];
        }
      }
      state.candidates = Object.fromEntries(
        Object.entries(state.candidates).filter(
          ([, candidate]) => !candidate.retired || candidate.dirty
        )
      );
      await this.save(state);
    } catch (error) {
      this.deps.log({
        error: error instanceof Error ? error.message : String(error),
        event: "gate.coordinator-retry",
        repository: initial.repository ?? this.deps.env.FORGE_REPOSITORY,
      });
      await this.save(this.read());
    }
  }

  /**
   * The job to run for selected work. A slow read moves its schedule on
   * before it reads, so a failed read keeps the slow pace, and its last read
   * gives up the work first. It does not wait for a lagging API.
   */
  private async jobFor(sha: string, work: PendingWork): Promise<GateJob> {
    if (work.backstop === undefined) {
      return work.job;
    }
    const state = this.read();
    const current = state.work[sha];
    if (current?.backstop !== undefined) {
      const next = nextBackstop(current.backstop, this.deps.now());
      if (next === undefined) {
        state.work = without(state.work, sha);
      } else {
        current.backstop = next;
      }
      await this.save(state);
    }
    return {
      ...work.job,
      options: { ...work.job.options, awaitFinal: false },
      source: "coordinator:backstop",
    };
  }

  private async attempt(
    sha: string,
    generation: number,
    job?: GateJob,
    delivered = false
  ): Promise<boolean> {
    try {
      await this.evaluate(sha, generation, job, delivered);
      return true;
    } catch (error) {
      this.deps.log({
        error: error instanceof Error ? error.message : String(error),
        event: "gate.coordinator-retry",
        repository: this.currentRepository(),
        sha,
      });
      return false;
    }
  }
}
