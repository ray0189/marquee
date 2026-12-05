/**
 * Client-side recovery ladder: given a classified failure and what is possible right now, pick the next step.
 * Pure state machine (time is passed in), unit-tested in __tests__/recovery.test.ts.
 *
 * Order, cheapest and least disruptive first:
 *   recover -> refresh -> reconnect -> engine -> source -> quality -> transcode (last resort)
 * Each class of failure uses the subset that can help it (a 403 needs a fresh URL, not a new engine). A plan is a
 * priority list: the first step still allowed is taken, so retries of a step come before the next step.
 *
 * Bounds:
 *   - in-source retries (recover / refresh / reconnect): at most min(maxRetries, 2) each, per source
 *   - engine and transcode: once each per source (they are path changes, not retries)
 *   - automatic source switches: at most maxRetries per title/episode (0 = never switch automatically)
 *   - soft failures (stall, network, overload) inside the cooldown after the last action are ignored: the
 *     action itself (a reload, a new engine) causes some buffering
 *   - loop guard: more than `windowMax` actions inside `windowMs` stops automatic recovery entirely
 */
import type { ErrorClass, RecoveryStep } from "./contracts";

export interface LadderCtx {
  /** Path a step "engine" could still take on this source (direct -> remux, MME -> legacy). */
  engineAvailable: boolean;
  /** Provider transcode not tried yet on this source, and allowed by the transcoding preference. */
  transcodeAvailable: boolean;
  /** Same URL can be re-requested (refresh endpoint or /api/play). */
  refreshAvailable: boolean;
  autoSwitch: boolean;
  hasNextSource: boolean;
  hasLowerQuality: boolean;
}

export interface LadderOpts {
  maxRetries: number;
  cooldownMs?: number;
  windowMs?: number;
  windowMax?: number;
}

export type Decision =
  | { step: RecoveryStep; waitMs: number; attempt: number }
  | { step: null; reason: "ignored" | "cooldown" | "loop" | "exhausted" };

// TorBox's transcode comes after other sources: another release usually plays on the device itself (fast start,
// full quality, nothing relayed through the server). It stays the last resort when no other source is left.
const PLANS: Record<ErrorClass, RecoveryStep[]> = {
  expired: ["refresh", "source"],
  network: ["reconnect", "refresh", "source"],
  stall: ["recover", "reconnect", "engine", "source", "quality", "transcode"],
  start_timeout: ["engine", "source", "quality", "transcode"],
  decode: ["engine", "source", "quality", "transcode"],
  unsupported: ["engine", "source", "transcode"],
  no_audio: ["engine", "source", "transcode"],
  overload: ["quality", "source"],
  aborted: [],
  unknown: ["recover", "engine", "source", "quality", "transcode"],
};
const SOFT: ErrorClass[] = ["stall", "network", "overload"];
const RETRY_STEPS: RecoveryStep[] = ["recover", "refresh", "reconnect"];

export const planFor = (cls: ErrorClass) => PLANS[cls];

export class RecoveryLadder {
  private used = new Map<RecoveryStep, number>();
  private actions: number[] = [];
  private lastAt = -Infinity;
  private switches = 0;
  private readonly cooldownMs: number;
  private readonly windowMs: number;
  private readonly windowMax: number;
  stopped = false;

  constructor(private opts: LadderOpts) {
    this.cooldownMs = opts.cooldownMs ?? 8000;
    this.windowMs = opts.windowMs ?? 120_000;
    this.windowMax = opts.windowMax ?? 8;
  }

  get sourceSwitches() {
    return this.switches;
  }

  private allowed(step: RecoveryStep, ctx: LadderCtx): boolean {
    const n = this.used.get(step) ?? 0;
    const retries = Math.min(this.opts.maxRetries, 2);
    switch (step) {
      case "recover":
      case "reconnect":
        return n < retries;
      case "refresh":
        return ctx.refreshAvailable && n < retries;
      case "engine":
        return ctx.engineAvailable && n < 1;
      case "transcode":
        return ctx.transcodeAvailable && n < 1;
      case "source":
        return ctx.autoSwitch && ctx.hasNextSource && this.switches < this.opts.maxRetries;
      case "quality":
        return ctx.autoSwitch && ctx.hasLowerQuality && this.switches < this.opts.maxRetries;
    }
  }

  next(cls: ErrorClass, ctx: LadderCtx, now: number, act = true): Decision {
    if (!act || cls === "aborted") return { step: null, reason: "ignored" };
    if (this.stopped) return { step: null, reason: "loop" };
    if (SOFT.includes(cls) && now - this.lastAt < this.cooldownMs) return { step: null, reason: "cooldown" };
    this.actions = this.actions.filter((t) => now - t < this.windowMs);
    if (this.actions.length >= this.windowMax) {
      this.stopped = true;
      return { step: null, reason: "loop" };
    }
    for (const step of PLANS[cls]) {
      if (!this.allowed(step, ctx)) continue;
      const attempt = (this.used.get(step) ?? 0) + 1;
      this.used.set(step, attempt);
      this.actions.push(now);
      this.lastAt = now;
      if (step === "source" || step === "quality") this.switches++;
      const waitMs = step === "reconnect" ? Math.min(8000, 1000 * 2 ** (attempt - 1)) : 0;
      return { step, waitMs, attempt };
    }
    return { step: null, reason: "exhausted" };
  }

  /** A new source started: in-source steps are available again; switch count and loop guard carry on. */
  onSourceChange(): void {
    this.used.clear();
  }

  /** Played well for a while: the cheap retries are available again for a later, unrelated hiccup. */
  onHealthy(): void {
    for (const s of RETRY_STEPS) this.used.delete(s);
  }
}
