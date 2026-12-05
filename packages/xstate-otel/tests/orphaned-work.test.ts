import { SpanStatusCode } from '@opentelemetry/api';
import { sendParent, sendTo, setup, SimulatedClock, type AnyActorRef } from 'xstate';
import { expect, it, vi } from 'vitest';
import { XStateTracing } from '../src/index.js';
import { createTestActor, deferred, expectReleased, useTestTracer } from './helpers.js';

// XState does not stop the children of an actor that errors, unless an invoked
// actor's unhandled error fails a machine. Operations stop waiting for traced
// work invoked by the failed actor or work below it of an operation that
// targets it; every open operation that targets it fails. The work span stays
// open until the work settles. Other work of a surviving child is handed back.
const { tracer, getSpan, spansNamed } = useTestTracer('orphaned-work');

/** Asserts XState stopped the work, which tracing records as cancelled. */
function expectStoppedByXState(signal: AbortSignal | undefined): void {
  expect(signal?.aborted).toBe(true);
  const span = getSpan('slow.work');
  expect(span.attributes[workOutcome]).toBe('cancelled');
  expect(span.attributes[workOrphaned]).toBeUndefined();
}

const workOutcome = 'actorium.xstate.work.outcome';
const workOrphaned = 'actorium.xstate.work.orphaned';
const operationId = 'actorium.xstate.operation.id';
const operationOutcome = 'actorium.xstate.operation.outcome';
const operationHadError = 'actorium.xstate.operation.had_error';
const operationErrorCount = 'actorium.xstate.operation.error_count';

function children(actor: AnyActorRef): AnyActorRef[] {
  return Object.values(actor.getSnapshot().children as Record<string, AnyActorRef>);
}

/** Settles orphaned work, whose completion XState relays to its failed parent. */
async function settleOrphan(settle: () => void, parent: string, type = 'done'): Promise<void> {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    settle();
    // The orphaned Promise settles outside any operation.
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
    expect(String(warn.mock.calls[0]?.[0])).toMatch(
      new RegExp(`^Event "xstate\\.${type}\\.actor\\.[^"]+" was sent to stopped actor "${parent} `),
    );
  } finally {
    warn.mockRestore();
  }
}

/** Asserts the orphaned work span recorded a successful result. */
function expectOrphanSucceeded(): void {
  const span = getSpan('slow.work');
  expect(span.attributes[workOrphaned]).toBe(true);
  expect(span.attributes[workOutcome]).toBeUndefined();
  expect(span.status.code).toBe(SpanStatusCode.UNSET);
  expect(span.events).toEqual([]);
}

it('cancels sibling work that XState stops when an invoked actor fails the target', async () => {
  const tracing = new XStateTracing(tracer, { onDiagnostic: vi.fn() });
  let signal: AbortSignal | undefined;
  const failing = tracing.fromPromise('failing.work', async () => {
    throw new Error('boom');
  });
  const slow = tracing.fromPromise('slow.work', (args) => {
    signal = args.signal;
    return new Promise<string>(() => {});
  });
  using actor = createTestActor(
    setup({ actors: { failing, slow } }).createMachine({
      initial: 'idle',
      states: {
        idle: { on: { RUN: 'working' } },
        // No onError: the unhandled child error fails the root, and XState
        // stops the sibling work.
        working: { invoke: [{ src: 'failing' }, { src: 'slow' }] },
      },
    }),
    { inspect: tracing.inspect },
  );
  actor.subscribe({ error: () => {} });
  actor.start();
  const command = tracing.sendCommand(actor, { type: 'RUN' }, { name: 'orphan.command' });
  await expect(command.finished).resolves.toEqual({ outcome: 'failed', hadError: true });
  expect(actor.getSnapshot().status).toBe('error');
  expect(getSpan('orphan.command').attributes[operationOutcome]).toBe('failed');
  await tracing.waitForBookkeeping();
  expectStoppedByXState(signal);
  expectReleased(tracing, actor);
});

it('detaches only the work still running when its parent fails', async () => {
  const tracing = new XStateTracing(tracer, { onDiagnostic: vi.fn() });
  const pending = deferred<string>();
  const quick = tracing.fromPromise<string, object>('quick.work', async () => 'done');
  const slow = tracing.fromPromise<string, object>('slow.work', () => pending.promise);
  using actor = createTestActor(
    setup({ actors: { quick, slow } }).createMachine({
      initial: 'idle',
      states: {
        idle: { on: { LOAD: 'loading' } },
        loading: {
          invoke: [
            { src: 'quick', input: {} },
            { src: 'slow', input: {} },
          ],
          on: { BREAK: { actions: fail } },
        },
      },
    }),
    { inspect: tracing.inspect },
  );
  actor.subscribe({ error: () => {} });
  actor.start();
  const load = tracing.sendCommand(actor, { type: 'LOAD' }, { name: 'load' });
  // The quick work settles while the command stays open for the slow work.
  await vi.waitFor(() => expect(spansNamed('quick.work')).toHaveLength(1));
  await tracing.waitForBookkeeping();
  // XState keeps the settled child listed while its invoking state is active.
  expect(
    children(actor)
      .map((child) => child.getSnapshot().status)
      .sort(),
  ).toEqual(['active', 'done']);
  await tracing.sendCommand(actor, { type: 'BREAK' }, { name: 'break' }).finished;
  await expect(load.finished).resolves.toEqual({ outcome: 'failed', hadError: true });
  expect(getSpan('quick.work').attributes[workOrphaned]).toBeUndefined();
  await settleOrphan(() => pending.resolve('late'), actor.id);
  expectOrphanSucceeded();
});

it('fails a command whose work is orphaned when a later command fails its target', async () => {
  const tracing = new XStateTracing(tracer, { onDiagnostic: vi.fn() });
  const pending = deferred<string>();
  const slow = tracing.fromPromise<string, object>('slow.work', () => pending.promise);
  using actor = createTestActor(
    setup({ actors: { slow } }).createMachine({
      initial: 'idle',
      states: {
        idle: { on: { LOAD: 'loading' } },
        loading: {
          invoke: { src: 'slow', input: {}, onDone: 'idle' },
          on: { BREAK: { actions: fail } },
        },
      },
    }),
    { inspect: tracing.inspect },
  );
  actor.subscribe({ error: () => {} });
  actor.start();
  const load = tracing.sendCommand(actor, { type: 'LOAD' }, { name: 'load' });
  const brk = tracing.sendCommand(actor, { type: 'BREAK' }, { name: 'break' });
  expect(actor.getSnapshot().status).toBe('error');
  await expect(brk.finished).resolves.toEqual({ outcome: 'failed', hadError: true });
  // LOAD's work still runs, but its operation fails with its target.
  await expect(load.finished).resolves.toEqual({ outcome: 'failed', hadError: true });
  const operation = getSpan('load');
  expect(operation.attributes[operationOutcome]).toBe('failed');
  expect(operation.attributes[operationErrorCount]).toBe(1);
  expect(operation.events.map((event) => event.attributes?.['exception.message'])).toEqual([
    'root failed',
  ]);
  const orphan = children(actor)[0]!;
  expect(spansNamed('slow.work')).toEqual([]);
  await settleOrphan(() => pending.resolve('late'), actor.id);
  expectOrphanSucceeded();
  expectReleased(tracing, actor, orphan);
});

it('records a later rejection on the orphaned work span only', async () => {
  const tracing = new XStateTracing(tracer, { onDiagnostic: vi.fn() });
  const pending = deferred<string>();
  let signal: AbortSignal | undefined;
  const slow = tracing.fromPromise<string, object>('slow.work', (args) => {
    signal = args.signal;
    return pending.promise;
  });
  using actor = createTestActor(
    setup({ actors: { slow } }).createMachine({
      initial: 'idle',
      states: {
        idle: { on: { RUN: 'working' } },
        working: {
          invoke: { src: 'slow', input: {} },
          on: {
            FAIL: {
              actions: () => {
                throw new Error('handler failed');
              },
            },
          },
        },
      },
    }),
    { inspect: tracing.inspect },
  );
  actor.subscribe({ error: () => {} });
  actor.start();
  const run = tracing.sendCommand(actor, { type: 'RUN' }, { name: 'run' });
  await tracing.sendCommand(actor, { type: 'FAIL' }, { name: 'fail' }).finished;
  await expect(run.finished).resolves.toEqual({ outcome: 'failed', hadError: true });
  const orphan = children(actor)[0]!;

  await settleOrphan(() => pending.reject(new Error('late rejection')), actor.id, 'error');
  await tracing.waitForBookkeeping();
  expect(signal?.aborted).toBe(false);
  const span = getSpan('slow.work');
  expect(span.attributes[workOrphaned]).toBe(true);
  expect(span.attributes[workOutcome]).toBeUndefined();
  expect(span.status).toEqual({ code: SpanStatusCode.ERROR, message: 'late rejection' });
  expect(span.events.map((event) => event.attributes?.['exception.message'])).toEqual([
    'late rejection',
  ]);
  // The target's failure counts once; the orphaned rejection doesn't count.
  const operation = getSpan('run');
  expect(operation.attributes[operationOutcome]).toBe('failed');
  expect(operation.attributes[operationHadError]).toBe(true);
  expect(operation.attributes[operationErrorCount]).toBe(1);
  expect(operation.events.map((event) => event.attributes?.['exception.message'])).toEqual([
    'handler failed',
  ]);
  expectReleased(tracing, actor, orphan);
});

it('fails another command whose work the failure orphaned in a parallel region', async () => {
  const tracing = new XStateTracing(tracer, { onDiagnostic: vi.fn() });
  const pending = deferred<string>();
  let signal: AbortSignal | undefined;
  const slow = tracing.fromPromise<string, object>('slow.work', (args) => {
    signal = args.signal;
    return pending.promise;
  });
  using actor = createTestActor(
    setup({ actors: { slow } }).createMachine({
      type: 'parallel',
      states: {
        worker: {
          initial: 'idle',
          states: {
            idle: { on: { WORK: 'working' } },
            working: { invoke: { src: 'slow', input: {} } },
          },
        },
        guard: {
          on: {
            FAIL: {
              actions: () => {
                throw new Error('handler failed');
              },
            },
          },
        },
      },
    }),
    { inspect: tracing.inspect },
  );
  actor.subscribe({ error: () => {} });
  actor.start();
  const work = tracing.sendCommand(actor, { type: 'WORK' }, { name: 'work' });
  const fail = tracing.sendCommand(actor, { type: 'FAIL' }, { name: 'fail' });
  await expect(fail.finished).resolves.toEqual({ outcome: 'failed', hadError: true });
  await expect(work.finished).resolves.toEqual({ outcome: 'failed', hadError: true });
  expect(spansNamed('slow.work')).toEqual([]);
  await settleOrphan(() => pending.resolve('late'), actor.id);
  expect(signal?.aborted).toBe(false);
  expectOrphanSucceeded();
});

it('cancels with hadError when the parent handles a child machine that an invoked actor failed', async () => {
  const tracing = new XStateTracing(tracer);
  let signal: AbortSignal | undefined;
  const failing = tracing.fromPromise<string, object>('failing.work', async () => {
    throw new Error('boom');
  });
  const slow = tracing.fromPromise<string, object>('slow.work', (args) => {
    signal = args.signal;
    return new Promise<string>(() => {});
  });
  const child = setup({ actors: { failing, slow } }).createMachine({
    invoke: [
      { src: 'failing', input: {} },
      { src: 'slow', input: {} },
    ],
  });
  using actor = createTestActor(
    setup({ actors: { child } }).createMachine({
      initial: 'idle',
      states: {
        idle: { on: { RUN: 'running' } },
        running: { invoke: { id: 'failed.child', src: 'child', onError: 'recovered' } },
        recovered: {},
      },
    }),
    { inspect: tracing.inspect },
  ).start();
  const command = tracing.sendCommand(actor, { type: 'RUN' }, { name: 'child.failure' });
  // XState stops the child machine's other work, which cancels the command.
  await expect(command.finished).resolves.toEqual({ outcome: 'cancelled', hadError: true });
  expect(actor.getSnapshot().value).toBe('recovered');
  expectStoppedByXState(signal);
});

it('fails a timer operation whose work a later timer failure orphaned', async () => {
  const tracing = new XStateTracing(tracer, {
    onDiagnostic: vi.fn(),
    timerPolicy: { mode: 'new-linked-operation', name: 'timer' },
  });
  const clock = new SimulatedClock();
  const pending = deferred<string>();
  let signal: AbortSignal | undefined;
  const slow = tracing.fromPromise<string, object>('slow.work', (args) => {
    signal = args.signal;
    return pending.promise;
  });
  using actor = createTestActor(
    setup({ actors: { slow } }).createMachine({
      initial: 'idle',
      states: {
        idle: { on: { WAIT: 'waiting' } },
        waiting: { after: { 10: 'working' } },
        working: {
          invoke: { src: 'slow', input: {} },
          after: {
            10: {
              actions: () => {
                throw new Error('late failure');
              },
            },
          },
        },
      },
    }),
    { inspect: tracing.inspect, clock },
  );
  actor.subscribe({ error: () => {} });
  actor.start();
  await tracing.sendCommand(actor, { type: 'WAIT' }, { name: 'wait' }).finished;
  clock.increment(10);
  clock.increment(10);
  await tracing.waitForBookkeeping();
  expect(actor.getSnapshot().status).toBe('error');
  // In start order: the timer that started the work, then the failing one.
  const timers = spansNamed('timer').sort(
    (a, b) => Number(a.attributes[operationId]) - Number(b.attributes[operationId]),
  );
  expect(timers.map((span) => span.attributes[operationOutcome])).toEqual(['failed', 'failed']);
  expect(spansNamed('slow.work')).toEqual([]);
  await settleOrphan(() => pending.resolve('late'), actor.id);
  expect(signal?.aborted).toBe(false);
  expectOrphanSucceeded();
});

it('detaches work a reentered state started when the actor later fails', async () => {
  const tracing = new XStateTracing(tracer, { onDiagnostic: vi.fn() });
  const pending = deferred<string>();
  const signals: AbortSignal[] = [];
  const slow = tracing.fromPromise<string, object>('slow.work', (args) => {
    signals.push(args.signal);
    return pending.promise;
  });
  using actor = createTestActor(
    setup({ actors: { slow } }).createMachine({
      initial: 'working',
      states: {
        working: {
          invoke: { src: 'slow', input: {} },
          on: {
            FAIL: {
              actions: () => {
                throw new Error('handler failed');
              },
            },
            RESTART: { target: 'working', reenter: true },
          },
        },
      },
    }),
    { inspect: tracing.inspect },
  );
  actor.subscribe({ error: () => {} });
  actor.start();
  // Reentry stops the untraced startup work and starts work the command owns.
  const restart = tracing.sendCommand(actor, { type: 'RESTART' }, { name: 'restart' });
  await tracing.sendCommand(actor, { type: 'FAIL' }, { name: 'fail' }).finished;
  await expect(restart.finished).resolves.toEqual({ outcome: 'failed', hadError: true });
  expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
  expect(spansNamed('slow.work')).toEqual([]);
  await settleOrphan(() => pending.resolve('late'), actor.id);
  expect(signals[1]?.aborted).toBe(false);
  expectOrphanSucceeded();
});

/** A root that invokes a child machine, whose RUN invokes pending work. */
function rootWithChild(tracing: XStateTracing, pending: Promise<string>) {
  const slow = tracing.fromPromise<string, object>('slow.work', () => pending);
  const child = setup({ actors: { slow } }).createMachine({
    initial: 'idle',
    states: {
      idle: { on: { RUN: { target: 'working', actions: sendParent({ type: 'RAN' }) } } },
      working: { invoke: { src: 'slow', input: {}, onDone: 'done' } },
      done: {},
    },
  });
  const actor = createTestActor(
    setup({ actors: { child } }).createMachine({
      invoke: { id: 'child', src: 'child' },
      initial: 'idle',
      states: {
        idle: {
          on: {
            DELEGATE: { target: 'delegating', actions: sendTo('child', { type: 'RUN' }) },
            FAIL: { actions: fail },
          },
        },
        delegating: { on: { RAN: { actions: fail } } },
      },
    }),
    { inspect: tracing.inspect },
  );
  actor.subscribe({ error: () => {} });
  actor.start();
  return { actor, child: actor.getSnapshot().children.child as AnyActorRef };
}

function fail(): never {
  throw new Error('root failed');
}

it('keeps a surviving child command open until the child handles its work', async () => {
  const tracing = new XStateTracing(tracer, { onDiagnostic: vi.fn() });
  const pending = deferred<string>();
  using root = rootWithChild(tracing, pending.promise).actor;
  const child = children(root)[0]!;
  const command = tracing.sendCommand(child, { type: 'RUN' }, { name: 'child.run' });
  root.send({ type: 'FAIL' });
  expect(root.getSnapshot().status).toBe('error');
  await tracing.waitForBookkeeping();
  let result: unknown = 'pending';
  void command.finished.then((value) => (result = value));
  await tracing.waitForBookkeeping();
  expect(result).toBe('pending');
  pending.resolve('ok');
  await expect(command.finished).resolves.toEqual({ outcome: 'completed', hadError: false });
  expect(child.getSnapshot().value).toBe('done');
  const span = getSpan('slow.work');
  expect(span.attributes[workOrphaned]).toBeUndefined();
  expect(span.attributes[workOutcome]).toBeUndefined();
  expectReleased(tracing, root, child);
});

it('detaches work under a surviving child when the operation targets the failed actor', async () => {
  const tracing = new XStateTracing(tracer, { onDiagnostic: vi.fn() });
  const pending = deferred<string>();
  const { actor, child } = rootWithChild(tracing, pending.promise);
  using root = actor;
  // DELEGATE makes the child invoke work for this command, then fails the root.
  const command = tracing.sendCommand(root, { type: 'DELEGATE' }, { name: 'delegate' });
  await expect(command.finished).resolves.toEqual({ outcome: 'failed', hadError: true });
  expect(root.getSnapshot().status).toBe('error');
  // The work span stays open while the detached work runs.
  expect(spansNamed('slow.work')).toEqual([]);
  const work = children(child)[0]!;
  // The surviving child still handles the work's result.
  pending.resolve('late');
  await vi.waitFor(() => expect(child.getSnapshot().value).toBe('done'));
  await tracing.waitForBookkeeping();
  expectOrphanSucceeded();
  expect(getSpan('delegate').attributes[operationOutcome]).toBe('failed');
  expectReleased(tracing, root, child, work);
});

it('keeps waiting for work a surviving parent started when the targeted child fails', async () => {
  const tracing = new XStateTracing(tracer, { onDiagnostic: vi.fn() });
  const pending = deferred<string>();
  const slow = tracing.fromPromise<string, object>('slow.work', () => pending.promise);
  const child = setup({}).createMachine({
    on: { ASK: { actions: sendParent({ type: 'ASKED' }) }, FAIL: { actions: fail } },
  });
  using root = createTestActor(
    setup({ actors: { child, slow } }).createMachine({
      // The parent handles the child's error and survives it.
      invoke: { id: 'child', src: 'child', onError: { actions: () => {} } },
      initial: 'idle',
      states: {
        idle: { on: { ASKED: 'working' } },
        working: { invoke: { src: 'slow', input: {}, onDone: 'done' } },
        done: {},
      },
    }),
    { inspect: tracing.inspect },
  );
  root.start();
  const target = children(root)[0]!;
  // ASK makes the parent invoke work for this command; then the target fails.
  const command = tracing.sendCommand(target, { type: 'ASK' }, { name: 'child.ask' });
  target.send({ type: 'FAIL' });
  expect(target.getSnapshot().status).toBe('error');
  expect(root.getSnapshot().status).toBe('active');
  await tracing.waitForBookkeeping();
  let result: unknown = 'pending';
  void command.finished.then((value) => (result = value));
  await tracing.waitForBookkeeping();
  // The work is outside the failed actor's subtree, so it is not orphaned.
  expect(result).toBe('pending');
  pending.resolve('ok');
  await expect(command.finished).resolves.toEqual({ outcome: 'failed', hadError: true });
  expect(root.getSnapshot().value).toBe('done');
  const span = getSpan('slow.work');
  expect(span.attributes[workOrphaned]).toBeUndefined();
  expect(span.attributes[workOutcome]).toBeUndefined();
  expectReleased(tracing, root, target);
});

it('keeps the outcome of a command that settled before its target failed', async () => {
  const tracing = new XStateTracing(tracer, { onDiagnostic: () => {} });
  const actor = createTestActor(
    setup({}).createMachine({
      on: {
        OK: {},
        BREAK: {
          actions: () => {
            throw new Error('boom');
          },
        },
      },
    }),
    { inspect: tracing.inspect },
  );
  actor.subscribe({ error: () => {} });
  actor.start();
  // OK is processed; its end is scheduled when BREAK fails the target.
  const ok = tracing.sendCommand(actor, { type: 'OK' }, { name: 'ok' });
  const broken = tracing.sendCommand(actor, { type: 'BREAK' }, { name: 'break' });
  await expect(ok.finished).resolves.toEqual({ outcome: 'completed', hadError: false });
  await expect(broken.finished).resolves.toEqual({ outcome: 'failed', hadError: true });
  await tracing.waitForBookkeeping();
  expectReleased(tracing, actor);
});

function followUpMachine(tracing: XStateTracing, withWork: boolean) {
  const pending = deferred<string>();
  const fetchData = tracing.fromPromise('fetch', () => pending.promise);
  let actor!: AnyActorRef;
  let broken!: ReturnType<XStateTracing['sendCommand']>;
  const machine = setup({
    actors: { fetchData },
    actions: {
      boom: () => {
        throw new Error('boom');
      },
    },
  }).createMachine({
    initial: 'idle',
    states: {
      idle: {
        on: {
          LOAD: {
            target: withWork ? 'loading' : 'loaded',
            actions: [
              // BREAK arrives while LOAD is handled and queues first.
              () => {
                broken = tracing.sendCommand(actor, { type: 'BREAK' }, { name: 'break' });
              },
              // LOAD's own follow-up queues behind BREAK, which XState then discards.
              sendTo(({ self }) => self, { type: 'TRACK' }),
            ],
          },
        },
      },
      loading: {
        invoke: { src: 'fetchData', onDone: 'loaded' },
        on: { BREAK: { actions: 'boom' }, TRACK: {} },
      },
      loaded: { on: { BREAK: { actions: 'boom' }, TRACK: {} } },
    },
  });
  actor = createTestActor(machine, { inspect: tracing.inspect });
  actor.subscribe({ error: () => {} });
  actor.start();
  const load = tracing.sendCommand(actor, { type: 'LOAD' }, { name: 'load' });
  return { actor, load, broken: () => broken, pending };
}

it.each([
  ['running work', true],
  ['no work', false],
])(
  'fails a handled command whose own follow-up is still queued when its target fails (%s)',
  async (_case, withWork) => {
    const tracing = new XStateTracing(tracer, { onDiagnostic: () => {} });
    const { actor, load, broken, pending } = followUpMachine(tracing, withWork);
    expect(actor.getSnapshot().status).toBe('error');
    await expect(broken().finished).resolves.toEqual({ outcome: 'failed', hadError: true });
    await expect(load.finished).resolves.toEqual({ outcome: 'failed', hadError: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      pending.resolve('late');
      await new Promise((resolve) => setTimeout(resolve, 10));
    } finally {
      warn.mockRestore();
    }
    if (withWork) expect(getSpan('fetch').attributes[workOrphaned]).toBe(true);
    await tracing.waitForBookkeeping();
    expectReleased(tracing, actor);
  },
);
