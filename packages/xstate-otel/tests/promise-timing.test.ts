import { fromPromise, setup, SimulatedClock, type AnyActorLogic } from 'xstate';
import { expect, it, vi } from 'vitest';
import { XStateTracing } from '../src/index.js';
import { createTestActor, expectReleased, useTestTracer } from './helpers.js';

// XState fails a Promise actor whose creator throws synchronously while it
// starts, so the parent handles onError within the same send. Traced work
// settles in the same microtask as untraced work.
const { tracer, getSpan } = useTestTracer('promise-timing');

const failure = new Error('sync throw');
const throwing = (): Promise<string> => {
  throw failure;
};

function machine(work: AnyActorLogic) {
  return setup({ actors: { work } }).createMachine({
    initial: 'idle',
    states: {
      idle: { on: { RUN: 'loading' } },
      loading: {
        invoke: { src: 'work', onError: 'failed', onDone: 'done' },
        on: { RUN: { target: 'loading', reenter: true } },
      },
      failed: { on: { RUN: 'loading' } },
      done: {},
    },
  });
}

it('fails natively within the same send', () => {
  using actor = createTestActor(machine(fromPromise(throwing))).start();
  actor.send({ type: 'RUN' });
  expect(actor.getSnapshot().value).toBe('failed');
});

it('keeps the native timing for an untraced start', () => {
  const tracing = new XStateTracing(tracer);
  using actor = createTestActor(machine(tracing.fromPromise('sync.work', throwing)), {
    inspect: tracing.inspect,
  }).start();
  actor.send({ type: 'RUN' });
  expect(actor.getSnapshot().value).toBe('failed');
});

it('keeps the native timing and records the failure for traced work', async () => {
  const tracing = new XStateTracing(tracer);
  using actor = createTestActor(machine(tracing.fromPromise('sync.work', throwing)), {
    inspect: tracing.inspect,
  }).start();
  const command = tracing.sendCommand(actor, { type: 'RUN' }, { name: 'sync.command' });
  expect(actor.getSnapshot().value).toBe('failed');
  await expect(command.finished).resolves.toEqual({ outcome: 'completed', hadError: true });
  const span = getSpan('sync.work');
  expect(span.status.code).toBe(2);
  expect(span.events.map((event) => event.name)).toEqual(['exception']);
  expect(span.events[0]?.attributes?.['exception.message']).toBe('sync throw');
  expectReleased(tracing, actor);
});

it('cancels the replaced work when a reentered invoke throws synchronously', async () => {
  const tracing = new XStateTracing(tracer);
  let calls = 0;
  const work = tracing.fromPromise('sync.work', () => {
    calls += 1;
    if (calls === 2) throw failure;
    return new Promise<string>(() => {});
  });
  using actor = createTestActor(machine(work), { inspect: tracing.inspect }).start();
  const first = tracing.sendCommand(actor, { type: 'RUN' }, { name: 'first' });
  const second = tracing.sendCommand(actor, { type: 'RUN' }, { name: 'second' });
  expect(actor.getSnapshot().value).toBe('failed');
  await expect(first.finished).resolves.toEqual({ outcome: 'cancelled', hadError: false });
  await expect(second.finished).resolves.toEqual({ outcome: 'completed', hadError: true });
  expectReleased(tracing, actor);
});

it('cancels parallel work when a sibling throws synchronously', async () => {
  const tracing = new XStateTracing(tracer);
  const pending = tracing.fromPromise('pending.work', () => new Promise<string>(() => {}));
  const sync = tracing.fromPromise('sync.work', throwing);
  using actor = createTestActor(
    setup({ actors: { pending, sync } }).createMachine({
      initial: 'idle',
      states: {
        idle: { on: { RUN: 'loading' } },
        loading: {
          type: 'parallel',
          states: {
            slow: { invoke: { src: 'pending' } },
            fast: { invoke: { src: 'sync', onError: '#failed' } },
          },
        },
        failed: { id: 'failed' },
      },
    }),
    { inspect: tracing.inspect },
  ).start();
  const command = tracing.sendCommand(actor, { type: 'RUN' }, { name: 'parallel' });
  expect(actor.getSnapshot().value).toBe('failed');
  await expect(command.finished).resolves.toEqual({ outcome: 'cancelled', hadError: true });
  expect(getSpan('pending.work').attributes['actorium.xstate.work.outcome']).toBe('cancelled');
  expectReleased(tracing, actor);
});

it('handles a synchronous throw within the timer operation that started it', async () => {
  const tracing = new XStateTracing(tracer, {
    timerPolicy: { mode: 'new-linked-operation', name: 'timer' },
  });
  const clock = new SimulatedClock();
  using actor = createTestActor(
    setup({ actors: { work: tracing.fromPromise('sync.work', throwing) } }).createMachine({
      initial: 'idle',
      states: {
        idle: { on: { WAIT: 'waiting' } },
        waiting: { after: { 10: 'loading' } },
        loading: { invoke: { src: 'work', onError: 'failed' } },
        failed: {},
      },
    }),
    { inspect: tracing.inspect, clock },
  ).start();
  await tracing.sendCommand(actor, { type: 'WAIT' }, { name: 'wait' }).finished;
  clock.increment(10);
  expect(actor.getSnapshot().value).toBe('failed');
  await tracing.waitForBookkeeping();
  expect(getSpan('timer').attributes['actorium.xstate.operation.had_error']).toBe(true);
  expect(getSpan('timer').attributes['actorium.xstate.operation.outcome']).toBe('completed');
});

/** Two regions whose work is ready in the same turn; records the order of their results. */
function race(first: AnyActorLogic, second: AnyActorLogic) {
  const machineSetup = setup({
    types: { context: {} as { order: string[] } },
    actors: { first, second },
  });
  const record = (result: string) =>
    machineSetup.assign({ order: ({ context }) => [...context.order, result] });
  return machineSetup.createMachine({
    context: { order: [] },
    initial: 'idle',
    states: {
      idle: { on: { RUN: 'racing' } },
      racing: {
        type: 'parallel',
        states: {
          first: {
            initial: 'running',
            states: {
              running: {
                invoke: {
                  src: 'first',
                  onDone: { target: 'settled', actions: record('first done') },
                  onError: { target: 'settled', actions: record('first error') },
                },
              },
              settled: {},
            },
          },
          second: {
            initial: 'running',
            states: {
              running: {
                invoke: {
                  src: 'second',
                  onDone: { target: 'settled', actions: record('second done') },
                  onError: { target: 'settled', actions: record('second error') },
                },
              },
              settled: {},
            },
          },
        },
      },
    },
  });
}

const settleTogether = [
  ['resolve', async () => 'ok', ['first done', 'second done']],
  ['reject', () => Promise.reject(new Error('rejected')), ['first error', 'second error']],
] as const;

it.each(settleTogether)(
  'handles results that %s in the same turn in the native order',
  async (_, work, order) => {
    using native = createTestActor(race(fromPromise(work), fromPromise(work))).start();
    native.send({ type: 'RUN' });
    await vi.waitFor(() => expect(native.getSnapshot().context.order).toHaveLength(2));
    expect(native.getSnapshot().context.order).toEqual(order);

    const tracing = new XStateTracing(tracer);
    // Only the first region's work is traced.
    using actor = createTestActor(
      race(tracing.fromPromise('raced.work', work), fromPromise(work)),
      {
        inspect: tracing.inspect,
      },
    ).start();
    const command = tracing.sendCommand(actor, { type: 'RUN' }, { name: 'race' });
    await command.finished;
    expect(actor.getSnapshot().context.order).toEqual(order);
    expect(getSpan('raced.work').status.code).toBe(work === settleTogether[0][1] ? 0 : 2);
    expectReleased(tracing, actor);
  },
);
