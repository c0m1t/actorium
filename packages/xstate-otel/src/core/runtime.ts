import {
  fromPromise,
  type ActorRefLike,
  type AnyActorRef,
  type AnyEventObject,
  type InspectionEvent,
  type PromiseActorLogic,
} from 'xstate';
import {
  actorParent,
  asActorRefLike,
  isInitEvent,
  microstepStateValue,
  observeRootStop,
  snapshotChildren,
} from '../xstate/actors.js';
import {
  isSameEvent,
  MirroredMailboxQueue,
  type MirroredMailboxEntry,
} from './mirrored-mailbox-queue.js';
import type { Diagnostics } from './diagnostics.js';
import type { ActorOperation, WorkRegistration, Operation } from './operation.js';
import { TimerIntegration, type TimerRegistration } from './timers.js';
import type {
  OperationStart,
  OperationTelemetry,
  OutcomeReason,
  TelemetryBackend,
  TerminalReason,
  UnobservedReason,
  WorkTelemetry,
} from './telemetry.js';
import type {
  OperationOutcome,
  OperationResult,
  OperationTrace,
  LifecycleOptions,
  PromiseActorArgs,
  ShouldTraceArgs,
} from './types.js';

/**
 * What is known about a command's initiating send. `unobserved` is provisional
 * until the send returns normally; a matching inspection replaces it.
 */
type InitiatingEventState =
  | { status: 'unobserved'; reason: UnobservedReason }
  | { status: 'counted' }
  | { status: 'terminal'; reason: TerminalReason };

/** A command waiting for the matching, synchronously emitted @xstate.event. */
interface PendingCommand {
  readonly operation: Operation;
  state: InitiatingEventState;
}

interface BookkeepingGroup {
  pending: number;
  waiters: Array<() => void>;
}

/** Selection options read when a traced Promise actor starts. */
export interface WorkSelection<TInput> {
  readonly shouldTrace?: ((args: ShouldTraceArgs<TInput>) => boolean) | undefined;
}

/**
 * Backend-neutral operation lifecycle for XState v5 actor systems.
 *
 * It intentionally knows nothing about machine state names. An operation stays
 * open while it has counted event processing or work registrations for traced
 * Promise actors. Once both are gone, the operation ends.
 * How operations and work are recorded is delegated to a TelemetryBackend.
 */
export class OperationRuntime<TCommandOptions, TWorkOptions> {
  // Groups contain accounting only, never actor/span/operation references.
  private readonly bookkeeping = new Set<BookkeepingGroup>();
  private activeBookkeeping: BookkeepingGroup | undefined;

  private readonly observedActors = new WeakSet<ActorRefLike>();
  private readonly rootActors = new WeakSet<ActorRefLike>();
  private readonly stoppedActors = new WeakSet<ActorRefLike>();
  private readonly startedActors = new WeakSet<ActorRefLike>();
  private readonly lifecycleChecks = new WeakSet<AnyActorRef>();
  private readonly terminalActors = new WeakSet<AnyActorRef>();
  private readonly timers: TimerIntegration;
  /**
   * Commands waiting for the matching, synchronously emitted @xstate.event.
   * Keyed by the sent value, which untyped callers need not make an object;
   * records leave when their sendCommand returns.
   */
  private readonly pendingCommands = new Map<unknown, PendingCommand[]>();
  private readonly actorOperations = new WeakMap<ActorRefLike, ActorOperation>();
  private readonly actorWorkRegistrations = new WeakMap<AnyActorRef, WorkRegistration>();
  /** Open operations by target actor; an operation leaves its set when it finishes. */
  private readonly targetOperations = new WeakMap<AnyActorRef, Set<Operation>>();

  /** Every mirrored mailbox entry is recorded, including entries that are not traced. */
  private readonly processing = new WeakMap<ActorRefLike, MirroredMailboxEntry>();

  /**
   * @xstate.event is emitted before an event is put through the actor mailbox.
   * If an actor is already processing, later events can be observed before they
   * are handled. This must mirror the complete mailbox, not just traced events,
   * or an untraced event can accidentally inherit a later command's trace.
   */
  private readonly queued = new WeakMap<ActorRefLike, MirroredMailboxQueue>();

  private nextOperationId = 1;

  private readonly telemetry: TelemetryBackend<TCommandOptions, TWorkOptions>;
  private readonly diagnostics: Diagnostics;
  private readonly options: LifecycleOptions;

  constructor(
    telemetry: TelemetryBackend<TCommandOptions, TWorkOptions>,
    diagnostics: Diagnostics,
    options: LifecycleOptions,
  ) {
    this.telemetry = telemetry;
    this.diagnostics = diagnostics;
    this.options = options;
    this.timers = new TimerIntegration(options.timerPolicy, diagnostics, (actor) =>
      this.operationForActor(actor),
    );
  }

  /**
   * Waits for currently queued or running bookkeeping groups and their synchronous
   * follow-ups. Does not wait for business work or empty mailboxes, stop actors,
   * force span completion or export.
   */
  waitForBookkeeping(): Promise<void> {
    const groups = [...this.bookkeeping];
    if (groups.length === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let remaining = groups.length;
      const completed = () => {
        if (--remaining === 0) resolve();
      };
      for (const group of groups) group.waiters.push(completed);
    });
  }

  private scheduleBookkeeping(callback: () => void): void {
    const group = this.activeBookkeeping ?? { pending: 0, waiters: [] };
    group.pending++;
    this.bookkeeping.add(group);
    queueMicrotask(() => {
      const previous = this.activeBookkeeping;
      this.activeBookkeeping = group;
      try {
        callback();
      } finally {
        this.activeBookkeeping = previous;
        if (--group.pending === 0) {
          this.bookkeeping.delete(group);
          const waiters = group.waiters;
          group.waiters = [];
          for (const completed of waiters) completed();
        }
      }
    });
  }

  readonly inspect = (inspection: InspectionEvent): void => {
    switch (inspection.type) {
      case '@xstate.actor': {
        this.observeActor(inspection.actorRef as AnyActorRef);
        // Invoked machine actors run their initial input mappers before their
        // xstate.init event is inspected. Capture the creating parent's
        // current operation so nested actors can join it during initialization.
        const parent = this.resolveParentActor(inspection.actorRef);
        if (!parent) this.rootActors.add(inspection.actorRef);
        const operation = parent ? this.operationForActor(parent) : undefined;
        if (operation && !operation.ended) {
          this.setActorOperation(inspection.actorRef, operation, parent as AnyActorRef);
        }
        return;
      }

      case '@xstate.event': {
        // A child's terminal snapshot is final before its parent receives the
        // relay. Reconcile here to retain ownership through onDone/onError.
        if (inspection.sourceRef) {
          this.reconcileActorLifecycle(inspection.sourceRef as AnyActorRef);
        }
        const dispatch = this.timers.claimDispatch(
          inspection.sourceRef,
          inspection.actorRef,
          inspection.event,
        );
        // A source system also inspects relays to foreign actor systems. Only
        // count recipients whose snapshots this runtime can actually observe.
        if (!this.observedActors.has(inspection.actorRef)) {
          return;
        }
        // An explicit command always owns its event, whatever its type.
        // XState creates its own init event object, so it never matches one.
        const command = this.shiftPendingCommand(inspection.event, inspection.actorRef);
        const nativeInit = !command && isInitEvent(inspection.event);
        if (nativeInit) {
          this.startedActors.add(inspection.actorRef);
        }
        this.deferLifecycleCheck(inspection.actorRef as AnyActorRef);
        // Native initialization still runs for restored/initial error or done
        // snapshots. It is not a send to an already terminal actor.
        const terminalReason = nativeInit
          ? undefined
          : this.terminalReason(inspection.actorRef as AnyActorRef);
        if (terminalReason) {
          // XState emits this inspection before its own status check. A stopped
          // target refuses the event with a development warning. Otherwise it
          // is enqueued and discarded unprocessed: by start() for a target not
          // yet started, or by the stop that follows done-snapshot observers.
          if (command) {
            command.state = { status: 'terminal', reason: terminalReason };
            return;
          }
          // A timer firing belongs to no running operation, even when a clock
          // advanced inside an action delivers it.
          if (dispatch) {
            return;
          }
          // A relay never changes its owning operation's outcome.
          const operation = this.operationForIncomingEvent(inspection.event, inspection.sourceRef);
          if (operation && !operation.ended) {
            operation.terminalRecipientEvents++;
            operation.telemetry.recipientTerminal(
              inspection.actorRef,
              inspection.event,
              terminalReason,
            );
          }
          return;
        }
        // Only a clock callback registered by the public scheduler can claim a
        // scheduling record.
        if (command) {
          command.state = { status: 'counted' };
        }
        const directlyAssociated = command?.operation;
        const timer = dispatch?.timer;
        const operation =
          directlyAssociated ??
          (dispatch
            ? timer
              ? this.operationForTimer(inspection.actorRef as AnyActorRef, inspection.event, timer)
              : undefined
            : nativeInit
              ? this.actorOperations.get(inspection.actorRef)?.operation
              : this.operationForIncomingEvent(inspection.event, inspection.sourceRef));
        if (timer) {
          this.timers.remove(timer);
        }

        if (operation?.ended) {
          this.enqueueEntry(inspection.actorRef, inspection.event, undefined);
          return;
        }

        if (operation) {
          operation.pendingEventCount += 1;
        }

        this.enqueueEntry(inspection.actorRef, inspection.event, operation);
        return;
      }

      case '@xstate.action': {
        // A child stopped before start emits neither completion nor snapshot.
        // Running children still process deferred exit sends before stopping.
        if (inspection.action.type === 'xstate.stopChild') {
          const child = asActorRefLike(inspection.action.params);
          if (child && !this.startedActors.has(child)) {
            this.stopObservedActor(child as AnyActorRef);
          }
        }
        this.timers.observeAction(
          inspection.actorRef as AnyActorRef,
          inspection.action.type,
          inspection.action.params,
        );
        return;
      }

      case '@xstate.microstep': {
        if (!this.telemetry.recordsMicrosteps) {
          return;
        }

        const operation = this.operationForMicrostep(inspection.actorRef, inspection.event);
        if (!operation || operation.ended) {
          return;
        }
        operation.telemetry.microstep(inspection.actorRef, inspection.event, () =>
          microstepStateValue(inspection),
        );
        return;
      }

      case '@xstate.snapshot': {
        const actorRef = inspection.actorRef as AnyActorRef;
        // Deferred startup effects can fail after the notification's snapshot
        // was captured. Read the actor's current public snapshot instead.
        this.reconcileActorLifecycle(actorRef, inspection.event.type === 'xstate.stop');
        const entry = this.finishEntry(inspection.actorRef, inspection.event);
        const operation = entry?.operation;

        // A snapshot closes the processing of one mirrored event (one macrostep).
        if (operation && !operation.ended) {
          operation.pendingEventCount = Math.max(0, operation.pendingEventCount - 1);
          if (inspection.actorRef === operation.targetActor) operation.targetHandled = true;

          this.maybeEndOperation(operation);
        }

        // A terminal actor will never consume anything left in its mailbox.
        if (inspection.snapshot.status !== 'active' || inspection.event.type === 'xstate.stop') {
          this.stoppedActors.add(actorRef);
          this.cancelMirroredEntries(inspection.actorRef);
          this.timers.cancel(inspection.actorRef as AnyActorRef);
        }

        if (inspection.event.type === 'xstate.init') {
          this.clearActorOperation(inspection.actorRef);
        }

        // A traced Promise actor keeps its work registration until XState itself
        // says the actor is terminal. This is deliberately later than
        // Promise.resolve: by then XState has relayed onDone/onError to the
        // parent (the completion handoff), so the parent macrostep can start
        // replacement work first.
        const registration = this.actorWorkRegistrations.get(actorRef);
        if (registration && inspection.snapshot.status !== 'active') {
          this.releaseWorkRegistration(
            actorRef,
            inspection.snapshot.status,
            inspection.snapshot.error,
          );
        }
        return;
      }

      default:
        return;
    }
  };

  sendCommand(actor: AnyActorRef, event: AnyEventObject, options: TCommandOptions): OperationTrace {
    const operation = this.startOperation(actor, event, {
      cause: 'command',
      actor,
      event,
      options,
    });
    const commandTrace = this.commandTrace(operation);

    // Always send, so the target keeps XState's native behaviour for terminal
    // actors. Inspection during the send refines what is known beforehand.
    const terminalReason = this.terminalReason(actor);
    const command: PendingCommand = {
      operation,
      state: terminalReason
        ? { status: 'terminal', reason: terminalReason }
        : {
            status: 'unobserved',
            reason: this.observedActors.has(actor) ? 'send_not_observed' : 'target_not_observed',
          },
    };
    this.pushPendingCommand(event, command);

    try {
      actor.send(event);
    } catch (error) {
      this.removePendingCommand(event, command);
      this.rollbackCommandEntries(actor, operation);
      this.failOperation(operation, error);
      throw error;
    }

    this.removePendingCommand(event, command);

    // Counted processing finishes the operation through normal completion.
    const { state } = command;
    if (state.status === 'terminal') {
      this.finishOperation(operation, 'target_terminal', state.reason);
    } else if (state.status === 'unobserved') {
      this.finishOperation(operation, 'unobserved', state.reason);
    }

    return commandTrace;
  }

  withActiveOperation<T>(actor: AnyActorRef, callback: () => T): T {
    const operation = this.operationForActor(actor);
    return operation && !operation.ended ? operation.telemetry.run(callback) : callback();
  }

  fromPromise<TOutput, TInput, TEmitted extends AnyEventObject>(
    name: string,
    implementation: (args: PromiseActorArgs<TInput, TEmitted>) => Promise<TOutput>,
    options: TWorkOptions & WorkSelection<TInput>,
  ): PromiseActorLogic<TOutput, TInput, TEmitted> {
    // Not async: XState fails the actor at start when the creator throws
    // synchronously, so the parent handles it within the same send.
    return fromPromise<TOutput, TInput, TEmitted>(({ input, signal, self, system, emit }) => {
      // Ownership belongs to this actor, captured before initialization.
      // A later command on the parent cannot claim this child's work.
      const association = this.actorOperations.get(self);
      const operation = association?.operation;
      const selected =
        operation &&
        !operation.ended &&
        this.diagnostics.protect(
          'shouldTrace',
          () => {
            const shouldTrace = options.shouldTrace;
            const decision =
              shouldTrace === undefined
                ? true
                : shouldTrace({
                    name,
                    input,
                    self: self as AnyActorRef,
                    parent: association?.parent,
                  });
            if (typeof decision !== 'boolean') {
              throw new TypeError('fromPromise shouldTrace must return a boolean');
            }
            return decision;
          },
          true,
        );

      // This invoke did not originate from a traced command. Keep the helper
      // usable for startup/background flows without manufacturing a trace.
      if (!selected || !operation || operation.ended) {
        return implementation({
          input,
          signal,
          self: self as AnyActorRef,
          system,
          emit,
        });
      }

      const actorRef = self as AnyActorRef;
      const work = this.telemetry.startWork(operation.telemetry, {
        name,
        input,
        self: actorRef,
        options,
      });
      const registration = this.registerWork(actorRef, operation, work);
      const failed = (error: unknown): void => {
        // The XState stop snapshot can arrive before the underlying aborted
        // Promise rejects. Never mutate a span after the inspector ended it.
        if (!registration.spanEnded) {
          if (signal.aborted && isAbortError(error)) {
            work.cancelled();
          } else {
            this.recordWorkFailure(registration, error);
          }
        }
        // End the work span when the Promise work itself ends, but DO NOT
        // release the work registration here. XState still needs to process the
        // resulting onDone/onError event. The inspector releases it when the
        // child actor reaches its terminal snapshot.
        this.endWorkSpan(actorRef);
      };

      let result: PromiseLike<TOutput>;
      try {
        result = work.run(() =>
          implementation({
            input,
            signal,
            self: actorRef,
            system,
            emit,
          }),
        );
      } catch (error) {
        failed(error);
        throw error;
      }
      // Observe on a side chain and hand XState the work's own Promise: a
      // derived Promise settles a microtask later, which would reorder results
      // that are ready in the same turn as untraced work.
      const settled = Promise.resolve(result);
      void settled.then(() => this.endWorkSpan(actorRef), failed);
      return settled;
    });
  }

  private startOperation(
    actor: AnyActorRef,
    event: AnyEventObject,
    start: OperationStart<TCommandOptions>,
  ): Operation {
    const telemetry = this.telemetry.startOperation(start);

    let resolveFinished!: (result: OperationResult) => void;
    const finished = new Promise<OperationResult>((resolve) => {
      resolveFinished = resolve;
    });

    const operation: Operation = {
      id: this.nextOperationId++,
      targetActor: actor,
      telemetry,
      workRegistrations: new Set(),
      associatedActors: new Set(),
      pendingEventCount: 0,
      endScheduled: false,
      ended: false,
      cancelled: false,
      hadError: false,
      errorCount: 0,
      terminalRecipientEvents: 0,
      targetFailed: false,
      targetHandled: false,
      finished,
      resolveFinished,
    };

    telemetry.identify(operation.id);
    const targeting = this.targetOperations.get(actor) ?? new Set<Operation>();
    targeting.add(operation);
    this.targetOperations.set(actor, targeting);
    return operation;
  }

  private operationForIncomingEvent(
    event: AnyEventObject,
    sourceRef: unknown,
  ): Operation | undefined {
    if (sourceRef && typeof sourceRef === 'object') {
      const source = sourceRef as AnyActorRef;

      // onDone/onError from a traced finite child.
      const childOperation = this.attachedWorkRegistration(source)?.operation;
      if (childOperation) {
        return childOperation;
      }

      // Actor-to-actor event emitted while the source actor is itself handling
      // a traced operation.
      const sourceProcessing = this.operationForActor(source);
      if (sourceProcessing) {
        return sourceProcessing;
      }
    }

    return undefined;
  }

  private operationForTimer(
    actor: AnyActorRef,
    event: AnyEventObject,
    timer: TimerRegistration,
  ): Operation | undefined {
    if (timer.policy.mode === 'untraced') {
      return undefined;
    }

    return this.startOperation(actor, event, {
      cause: 'timer',
      actor,
      event,
      name: timer.policy.name,
      origin: timer.origin,
      originOperationId: timer.originOperationId,
      actionType: timer.actionType,
      delayMs: timer.delayMs,
    });
  }

  private operationForActor(actor: ActorRefLike): Operation | undefined {
    // Before init, mailbox entries have not run. Only ownership captured from
    // the creating parent may apply to nested input mappers/initialization.
    if (!this.startedActors.has(actor)) {
      return this.actorOperations.get(actor)?.operation;
    }
    const entry = this.processing.get(actor);
    return entry ? entry.operation : this.actorOperations.get(actor)?.operation;
  }

  private enqueueEntry(
    actor: ActorRefLike,
    event: AnyEventObject,
    operation: Operation | undefined,
  ): void {
    const item: MirroredMailboxEntry = { event, operation, previous: undefined, next: undefined };

    const current = this.processing.get(actor);
    if (!current) {
      this.processing.set(actor, item);
      return;
    }

    const queue = this.queued.get(actor) ?? new MirroredMailboxQueue();
    if (isInitEvent(event)) {
      // XState runs init ahead of events accepted before start(). Make the
      // actual init processing active, then restore the original mailbox head when
      // its snapshot settles. Queued commands cannot own startup work.
      queue.prepend(current);
      this.processing.set(actor, item);
    } else {
      queue.append(item);
    }
    this.queued.set(actor, queue);
  }

  private finishEntry(
    actor: ActorRefLike,
    event: AnyEventObject,
  ): MirroredMailboxEntry | undefined {
    const current = this.processing.get(actor);

    if (!current || !isSameEvent(current.event, event)) {
      // Reconcile an out-of-order snapshot by exact event identity without
      // advancing an unrelated mailbox head.
      const queue = this.queued.get(actor);
      const matched = queue?.removeFirst(event);
      if (queue?.length === 0) {
        this.queued.delete(actor);
      }
      return matched;
    }

    const queue = this.queued.get(actor);
    const next = queue?.takeFirst();

    if (queue && queue.length === 0) {
      this.queued.delete(actor);
    }

    if (next) {
      this.processing.set(actor, next);
    } else {
      this.processing.delete(actor);
    }

    return current;
  }

  private rollbackCommandEntries(actor: ActorRefLike, operation: Operation): void {
    // Inspection precedes mailbox acceptance. A later inspector can throw
    // after we recorded the command, leaving no snapshot to consume it. Remove
    // only this operation's records, preserving every other mailbox entry.
    const queue = this.queued.get(actor);
    let removed = queue?.removeOperation(operation) ?? 0;

    if (this.processing.get(actor)?.operation === operation) {
      removed += 1;
      const next = queue?.takeFirst();
      if (next) {
        this.processing.set(actor, next);
      } else {
        this.processing.delete(actor);
      }
    }

    if (queue?.length === 0) {
      this.queued.delete(actor);
    }
    operation.pendingEventCount = Math.max(0, operation.pendingEventCount - removed);
  }

  private operationForMicrostep(actor: ActorRefLike, event: AnyEventObject): Operation | undefined {
    const current = this.processing.get(actor);
    if (!current) {
      return undefined;
    }
    if (isSameEvent(current.event, event)) {
      return current.operation;
    }

    // Raised/internal events produce microsteps inside the current macrostep
    // without producing their own @xstate.event inspection. Attribute those to
    // the macrostep. xstate.init is the exception: for a pre-start queued event,
    // its initial microstep can occur before the init event is inspected.
    if (event.type === 'xstate.init') {
      return undefined;
    }

    // Raised/internal events belong to this macrostep even if their event
    // object is also waiting in another mailbox entry.
    return current.operation;
  }

  private cancelMirroredEntries(actor: ActorRefLike): void {
    const current = this.processing.get(actor);
    const queue = this.queued.get(actor);
    this.queued.delete(actor);
    this.processing.delete(actor);

    for (let entry = current ?? queue?.takeFirst(); entry; entry = queue?.takeFirst()) {
      const operation = entry.operation;
      if (!operation || operation.ended) {
        continue;
      }
      operation.pendingEventCount = Math.max(0, operation.pendingEventCount - 1);
      operation.cancelled = true;
      this.maybeEndOperation(operation);
    }
  }

  private deferLifecycleCheck(actor: AnyActorRef): void {
    if (this.lifecycleChecks.has(actor) || this.terminalActors.has(actor)) return;
    this.lifecycleChecks.add(actor);
    // Error paths can omit snapshot inspection. One pending public snapshot
    // check per actor, shared by every send inspected before it runs, observes
    // them without subscribing to (and consuming) errors.
    this.scheduleBookkeeping(() => {
      this.lifecycleChecks.delete(actor);
      this.reconcileActorLifecycle(actor);
      this.dropUndeliveredEntries(actor);
    });
  }

  /**
   * XState runs a started actor's mailbox to completion within the send, so
   * in a microtask a started, active actor has nothing left to process.
   * Entries still mirrored then were never delivered, for example because a
   * later inspector threw between this inspection and the delivery. Left in
   * place, a stale head would own every later event's processing.
   */
  private dropUndeliveredEntries(actor: AnyActorRef): void {
    const entries = (this.processing.has(actor) ? 1 : 0) + (this.queued.get(actor)?.length ?? 0);
    if (
      entries === 0 ||
      !this.startedActors.has(actor) ||
      this.terminalActors.has(actor) ||
      actor.getSnapshot().status !== 'active'
    ) {
      return;
    }
    this.cancelMirroredEntries(actor);
    this.diagnostics.report({
      phase: 'mailboxDrift',
      error: new Error(
        `Dropped ${entries} mirrored mailbox ${entries === 1 ? 'entry' : 'entries'} that XState did not deliver to actor "${actor.id}"`,
      ),
    });
  }

  private reconcileActorLifecycle(actor: AnyActorRef, stopped = false): void {
    if (!this.observedActors.has(actor) || this.terminalActors.has(actor)) return;
    const snapshot = actor.getSnapshot();
    if (snapshot.status === 'error') {
      // Construction/restoration can produce an error before start(). XState
      // reports it only at startup; queued pre-start sends must not report it.
      if (!this.startedActors.has(actor)) return;
      this.terminalActors.add(actor);
      this.handleActorError(actor, snapshot.error);
    } else if (stopped || snapshot.status === 'done' || snapshot.status === 'stopped') {
      this.terminalActors.add(actor);
      this.stoppedActors.add(actor);
      // Keep ownership through the synchronous parent relay and final snapshot.
      this.scheduleBookkeeping(() => this.stopObservedActor(actor));
    }
  }

  private observeActor(actor: AnyActorRef): void {
    if (this.observedActors.has(actor)) {
      return;
    }
    if (this.timers.enabled) {
      // Invalid integration is a setup error, before business initialization.
      // Do not fall back to an unmarked native timer fallback.
      try {
        this.timers.instrument(actor);
      } catch (error) {
        this.diagnostics.report({ phase: 'scheduler', error });
        throw error;
      }
    }
    this.observedActors.add(actor);
    // XState rejects public stop() on child actors and stops them internally,
    // so only roots need the stop boundary.
    if (!actorParent(actor)) {
      observeRootStop(actor, (stopped) => {
        if (this.observedActors.has(stopped as AnyActorRef)) {
          this.stopObservedActor(stopped as AnyActorRef);
        }
      });
    }
  }

  private setActorOperation(actor: ActorRefLike, operation: Operation, parent?: AnyActorRef): void {
    this.clearActorOperation(actor);
    this.actorOperations.set(actor, { operation, parent });
    operation.associatedActors.add(actor);
  }

  private clearActorOperation(actor: ActorRefLike): void {
    this.actorOperations.get(actor)?.operation.associatedActors.delete(actor);
    this.actorOperations.delete(actor);
  }

  /**
   * Why the actor is known to be terminal, or undefined. Only registered actors
   * can be in stoppedActors, so for others the snapshot is the only evidence:
   * a stopped actor whose snapshot still says `active` is not found terminal.
   */
  private terminalReason(actor: AnyActorRef): TerminalReason | undefined {
    const status = actor.getSnapshot().status;
    if (status === 'done' || status === 'error' || status === 'stopped') return status;
    return this.stoppedActors.has(actor) ? 'stopped' : undefined;
  }

  private stopObservedActor(actor: AnyActorRef): void {
    if (this.startedActors.has(actor) && actor.getSnapshot().status === 'error') {
      // A stop immediately after failure must not classify pending work as
      // cancellation before the deferred failure check has reconciled it.
      this.reconcileActorLifecycle(actor);
      return;
    }
    this.terminalActors.add(actor);
    this.stoppedActors.add(actor);
    this.cancelMirroredEntries(actor);
    this.timers.cancel(actor);
    this.clearActorOperation(actor);
    this.releaseWorkRegistration(actor, 'stopped');
  }

  private handleActorError(actor: AnyActorRef, error: unknown): void {
    const current = this.processing.get(actor);
    this.processing.delete(actor);

    const operation =
      current?.operation ??
      this.actorOperations.get(actor)?.operation ??
      this.attachedWorkRegistration(actor)?.operation;
    const rootErrorPhase = this.rootActors.has(actor)
      ? operation && !operation.ended
        ? 'associatedRootError'
        : 'unassociatedRootError'
      : undefined;
    if (operation && !operation.ended) {
      operation.hadError = true;
      if (operation.targetActor === actor) {
        operation.targetFailed = true;
        this.recordFailure(operation, operation.telemetry, error, () => operation.ended);
      }
      if (current?.operation === operation) {
        operation.pendingEventCount = Math.max(0, operation.pendingEventCount - 1);
      }
      this.maybeEndOperation(operation);
      // The parent's onError relay occurs after error observers, and can start
      // replacement finite work. Preserve ownership through that synchronous
      // relay even when XState omits the failed child's inspection snapshot.
      this.setActorOperation(actor, operation);
    }

    this.failTargetOperations(actor, error);

    // XState clears its mailbox when an actor errors. Close our mirrored
    // entries and timers too, marking later queued commands as
    // cancelled.
    this.cancelMirroredEntries(actor);
    this.timers.cancel(actor);
    this.stoppedActors.add(actor);
    this.detachOrphanedWork(actor);
    this.scheduleBookkeeping(() => {
      this.clearActorOperation(actor);
      this.releaseWorkRegistration(actor, 'error', error);
    });
    if (rootErrorPhase) {
      this.diagnostics.report({ phase: rootErrorPhase, error });
    }
  }

  /**
   * Every other open operation aimed at a failed actor fails too, including
   * one that waits only for work. A command still queued in its mailbox and
   * never handled is discarded by XState and ends cancelled; one whose event
   * the target already handled, or with running work, fails even when a
   * follow-up of its own is still queued. An operation with nothing left
   * pending has already settled; its end is only scheduled.
   */
  private failTargetOperations(actor: AnyActorRef, error: unknown): void {
    const queued = new Set<Operation | undefined>();
    for (const entry of this.queued.get(actor) ?? []) queued.add(entry.operation);
    for (const operation of this.targetOperations.get(actor) ?? []) {
      if (
        queued.has(operation) &&
        !operation.targetHandled &&
        operation.workRegistrations.size === 0
      ) {
        continue;
      }
      if (operation.pendingEventCount === 0 && operation.workRegistrations.size === 0) continue;
      operation.hadError = true;
      operation.targetFailed = true;
      this.recordFailure(operation, operation.telemetry, error, () => operation.ended);
      this.maybeEndOperation(operation);
    }
  }

  /**
   * XState doesn't stop the descendants of an actor that errors, except when
   * an invoked actor's unhandled error fails a machine: it then stops the
   * machine's other children, which are no longer active here. Detach the
   * traced work below it whose completion cannot usefully reach its owner:
   * work invoked by the failed actor, whose relay goes to a dead actor, and
   * deeper work of an operation that targets the failed actor, which never
   * waits for a surviving subtree. Work the operation started outside the
   * failed actor's subtree stays attached. Its operation stops waiting for it, and the work's
   * result doesn't change the operation; the work span stays open and records
   * that result when it settles. Other work of a surviving descendant is still handed
   * back to it.
   */
  private detachOrphanedWork(failed: AnyActorRef, parent = failed): void {
    for (const child of snapshotChildren(parent)) {
      if (child.getSnapshot().status !== 'active') continue;
      const registration = this.attachedWorkRegistration(child);
      if (registration && (parent === failed || registration.operation.targetActor === failed)) {
        registration.detached = true;
        if (!registration.spanEnded) registration.telemetry.orphaned();
        registration.operation.workRegistrations.delete(child);
        this.maybeEndOperation(registration.operation);
      }
      this.detachOrphanedWork(failed, child);
    }
  }

  private pushPendingCommand(event: AnyEventObject, command: PendingCommand): void {
    const pending = this.pendingCommands.get(event) ?? [];
    pending.push(command);
    this.pendingCommands.set(event, pending);
  }

  /**
   * Matches and consumes the most recent command for this exact event and
   * recipient. Records leave the list when their sendCommand returns, so
   * pending records mirror the stack of active sends and the newest one
   * belongs to the innermost send. Sequential sends never overlap.
   */
  private shiftPendingCommand(
    event: AnyEventObject,
    recipient: ActorRefLike,
  ): PendingCommand | undefined {
    const pending = this.pendingCommands.get(event);
    const index =
      pending?.findLastIndex(({ operation }) => operation.targetActor === recipient) ?? -1;
    const command = index === -1 ? undefined : pending?.splice(index, 1)[0];
    if (pending?.length === 0) {
      this.pendingCommands.delete(event);
    }
    return command;
  }

  private removePendingCommand(event: AnyEventObject, command: PendingCommand): void {
    const pending = this.pendingCommands.get(event);
    if (!pending) {
      return;
    }
    const index = pending.indexOf(command);
    if (index !== -1) {
      pending.splice(index, 1);
    }
    if (pending.length === 0) {
      this.pendingCommands.delete(event);
    }
  }

  private registerWork(
    actor: AnyActorRef,
    operation: Operation,
    telemetry: WorkTelemetry,
  ): WorkRegistration {
    const registration: WorkRegistration = {
      operation,
      telemetry,
      spanEnded: false,
      detached: false,
    };

    operation.workRegistrations.add(actor);
    this.actorWorkRegistrations.set(actor, registration);
    return registration;
  }

  private attachedWorkRegistration(actor: AnyActorRef): WorkRegistration | undefined {
    const registration = this.actorWorkRegistrations.get(actor);
    return registration?.detached ? undefined : registration;
  }

  private endWorkSpan(actor: AnyActorRef): void {
    const registration = this.actorWorkRegistrations.get(actor);
    if (!registration || registration.spanEnded) {
      return;
    }

    registration.spanEnded = true;
    registration.telemetry.end();
  }

  private releaseWorkRegistration(actor: AnyActorRef, status: string, error?: unknown): void {
    const registration = this.actorWorkRegistrations.get(actor);
    if (!registration) {
      return;
    }

    const { operation, telemetry } = registration;

    if (!registration.spanEnded) {
      if (status === 'stopped') {
        telemetry.cancelled();
      } else if (status === 'error') {
        this.recordWorkFailure(registration, error);
      }
      if (!registration.spanEnded) {
        registration.spanEnded = true;
        telemetry.end();
      }
    }

    this.actorWorkRegistrations.delete(actor);
    // Detached work no longer belongs to its operation, which may have ended.
    if (registration.detached) return;

    if (status === 'stopped') {
      operation.cancelled = true;
    }
    if (status === 'error') {
      operation.hadError = true;
    }

    operation.workRegistrations.delete(actor);
    this.maybeEndOperation(operation);
  }

  /** Records a work failure; only attached work changes its operation. */
  private recordWorkFailure(registration: WorkRegistration, error: unknown): void {
    const { operation, telemetry } = registration;
    if (registration.detached) {
      telemetry.recordFailure(error, () => registration.spanEnded);
      return;
    }
    operation.hadError = true;
    this.recordFailure(operation, telemetry, error, () => registration.spanEnded);
  }

  private maybeEndOperation(operation: Operation): void {
    if (operation.ended || operation.endScheduled) {
      return;
    }

    // Do not end synchronously at the first observed zero. XState may be in the
    // middle of handing a child completion back to its parent, which can start
    // the next finite invoke in the same macrostep. Rechecking in a microtask makes
    // the completion handoff robust without knowing any state names.
    operation.endScheduled = true;

    this.scheduleBookkeeping(() => {
      operation.endScheduled = false;

      if (
        operation.ended ||
        operation.pendingEventCount !== 0 ||
        operation.workRegistrations.size !== 0
      ) {
        return;
      }

      const outcome = operation.targetFailed
        ? 'failed'
        : operation.cancelled
          ? 'cancelled'
          : 'completed';

      this.finishOperation(operation, outcome);
    });
  }

  // Callers own the operation/work registration end guard; the backend deduplicates
  // per record, since Promise rejection and actor reconciliation can observe
  // one failure.
  private recordFailure(
    operation: Operation,
    telemetry: OperationTelemetry | WorkTelemetry,
    error: unknown,
    isEnded: () => boolean,
  ): void {
    if (telemetry.recordFailure(error, isEnded)) operation.errorCount++;
  }

  private failOperation(operation: Operation, error: unknown): void {
    if (operation.ended) {
      return;
    }

    operation.hadError = true;
    this.recordFailure(operation, operation.telemetry, error, () => operation.ended);
    this.finishOperation(operation, 'failed');
  }

  private finishOperation(
    operation: Operation,
    outcome: OperationOutcome,
    outcomeReason?: OutcomeReason,
  ): void {
    if (operation.ended) {
      return;
    }

    operation.ended = true;
    const targeting = this.targetOperations.get(operation.targetActor);
    targeting?.delete(operation);
    if (targeting?.size === 0) this.targetOperations.delete(operation.targetActor);
    for (const actor of operation.associatedActors) {
      this.clearActorOperation(actor);
    }
    operation.telemetry.end({
      outcome,
      outcomeReason,
      hadError: operation.hadError,
      errorCount: operation.errorCount,
      terminalRecipientEvents: operation.terminalRecipientEvents,
    });
    operation.resolveFinished({ outcome, hadError: operation.hadError });
  }

  private commandTrace(operation: Operation): OperationTrace {
    const { traceId, spanId } = operation.telemetry.ids();
    return {
      operationId: operation.id,
      traceId,
      spanId,
      finished: operation.finished,
    };
  }

  private resolveParentActor(actor: ActorRefLike): ActorRefLike | undefined {
    return this.diagnostics.protect(
      'resolveParentActor',
      () =>
        this.options.resolveParentActor
          ? this.options.resolveParentActor(actor)
          : actorParent(actor),
      actorParent(actor),
    );
  }
}

function isAbortError(error: unknown): boolean {
  try {
    return (
      error instanceof Error && (error.name === 'AbortError' || error.message === 'AbortError')
    );
  } catch {
    return false;
  }
}
