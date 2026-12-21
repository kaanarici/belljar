// SPDX-License-Identifier: Apache-2.0
// Per-session ChallengeSolver orchestration helper with bounded event history and single-flight concurrency lock.
import { debuglog } from "node:util";
import type {
  ChallengeEvent,
  ChallengeSolver,
  HandleChallengeOptions,
  HandleChallengeResult,
} from "@belljar/contracts/stealth";
import { ActionRefusalError, type ChallengeRunnerOps, runChallengeHandler } from "@belljar/runtime";

const log = debuglog("belljar");
const MAX_CHALLENGE_EVENTS = 128;

export interface SessionChallengeHelperOptions extends ChallengeRunnerOps {
  readonly solver?: ChallengeSolver;
  readonly onEvent?: (event: ChallengeEvent) => void;
}

export class SessionChallengeHelper {
  readonly #ops: ChallengeRunnerOps;
  readonly #defaultSolver?: ChallengeSolver;
  readonly #defaultOnEvent?: (event: ChallengeEvent) => void;
  readonly #events: ChallengeEvent[] = [];
  #inFlight = false;

  constructor(options: SessionChallengeHelperOptions) {
    this.#ops = {
      ...(options.leaseId !== undefined ? { leaseId: options.leaseId } : {}),
      detect: options.detect,
      snapshot: options.snapshot,
      screenshot: options.screenshot,
      evalIsolated: options.evalIsolated,
      withHumanControl: options.withHumanControl,
    };
    this.#defaultSolver = options.solver;
    this.#defaultOnEvent = options.onEvent;
  }

  events(): ChallengeEvent[] {
    return [...this.#events];
  }

  async handle(options: HandleChallengeOptions = {}): Promise<HandleChallengeResult> {
    if (this.#inFlight) {
      throw new ActionRefusalError(
        "controller_busy",
        "A challenge handler is already running on this session",
      );
    }
    this.#inFlight = true;
    const solver = options.solver ?? this.#defaultSolver;
    const callOnEvent = options.onEvent;
    const defaultOnEvent = this.#defaultOnEvent;
    const notify = (fn: ((ev: ChallengeEvent) => void) | undefined, ev: ChallengeEvent, label: string) => {
      if (!fn) return;
      try {
        fn(ev);
      } catch (error) {
        log(`session-challenge: ${label} threw: ${String(error)}`);
      }
    };
    try {
      return await runChallengeHandler(this.#ops, {
        ...options,
        ...(solver ? { solver } : {}),
        onEvent: (event) => {
          this.#events.push(event);
          if (this.#events.length > MAX_CHALLENGE_EVENTS) {
            this.#events.splice(0, this.#events.length - MAX_CHALLENGE_EVENTS);
          }
          notify(defaultOnEvent, event, "default onChallengeEvent");
          notify(callOnEvent, event, "onEvent");
        },
      });
    } finally {
      this.#inFlight = false;
    }
  }
}
