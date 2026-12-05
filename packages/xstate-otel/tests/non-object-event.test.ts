import { fromTransition, setup, type AnyEventObject } from 'xstate';
import { expect, it, vi } from 'vitest';
import { XStateTracing, type OperationTrace } from '../src/index.js';
import { createTestActor, expectReleased, internals, useTestTracer } from './helpers.js';

// Untyped callers can pass anything as an event. XState decides what happens
// to it; tracing records the result.
const { tracer, getSpan } = useTestTracer('non-object-event');

const outcome = 'actorium.xstate.operation.outcome';
const eventType = 'actorium.xstate.operation.event_type';
const machine = setup({}).createMachine({});

/**
 * What XState does with an event sent to an untraced actor: its development
 * build throws from `send` for a string event; otherwise the actor errors.
 */
function nativeSend(event: AnyEventObject): { thrown: unknown; status: string; reported: unknown } {
  const reported = vi.fn();
  using plain = createTestActor(machine);
  plain.subscribe({ error: reported });
  plain.start();
  let thrown: unknown;
  try {
    plain.send(event);
  } catch (error) {
    thrown = error;
  }
  return { thrown, status: plain.getSnapshot().status, reported: reported.mock.calls[0]?.[0] };
}

it.each([['RUN'], [null], [undefined], [42]])(
  'behaves natively for a %s event and fails the command',
  async (value) => {
    const event = value as unknown as AnyEventObject;
    const native = nativeSend(event);
    const nativeError = native.thrown ?? native.reported;
    expect(nativeError).toBeInstanceOf(Error);

    const tracing = new XStateTracing(tracer, { onDiagnostic: () => {} });
    const reported = vi.fn();
    using actor = createTestActor(machine, { inspect: tracing.inspect });
    actor.subscribe({ error: reported });
    actor.start();
    let thrown: unknown;
    let command: OperationTrace | undefined;
    try {
      command = tracing.sendCommand(actor, event, { name: 'non-object.command' });
    } catch (error) {
      thrown = error;
    }
    // XState's own error, thrown or reported as it is natively.
    expect(String(thrown)).toBe(String(native.thrown));
    expect(actor.getSnapshot().status).toBe(native.status);
    expect(String(reported.mock.calls[0]?.[0])).toBe(String(native.reported));
    if (command) {
      await expect(command.finished).resolves.toEqual({ outcome: 'failed', hadError: true });
    }
    await tracing.waitForBookkeeping();
    const span = getSpan('non-object.command');
    expect(span.attributes[outcome]).toBe('failed');
    expect(span.attributes[eventType]).toBeUndefined();
    expect(span.events[0]?.attributes?.['exception.message']).toBe((nativeError as Error).message);
    expect(internals(tracing).pendingCommands.has(event)).toBe(false);
    expectReleased(tracing, actor);
  },
);

it('lets a plain send of a null event to an observed actor fail it natively', async () => {
  const event = null as never;
  const native = nativeSend(event);
  expect(native.status).toBe('error');

  const onDiagnostic = vi.fn();
  const tracing = new XStateTracing(tracer, { onDiagnostic });
  const reported = vi.fn();
  using actor = createTestActor(machine, { inspect: tracing.inspect });
  actor.subscribe({ error: reported });
  actor.start();
  actor.send(event);
  expect(actor.getSnapshot().status).toBe('error');
  expect(String(reported.mock.calls[0]?.[0])).toBe(String(native.reported));
  await tracing.waitForBookkeeping();
  expect(onDiagnostic.mock.calls.map(([diagnostic]) => diagnostic.phase)).toEqual([
    'unassociatedRootError',
  ]);
  expectReleased(tracing, actor);
});

it('completes a NaN command that a transition actor processes, also when queued', async () => {
  const tracing = new XStateTracing(tracer);
  const nan = Number.NaN as unknown as AnyEventObject;
  let queued: OperationTrace | undefined;
  using actor = createTestActor(
    fromTransition((count: number, event: unknown, { self }) => {
      // Sent while this event is processed, so the NaN command queues behind it.
      if (count === 0) queued = tracing.sendCommand(self, nan, { name: 'nan.queued' });
      return Number.isNaN(event) ? count + 1 : count;
    }, 0),
    { inspect: tracing.inspect },
  ).start();
  const command = tracing.sendCommand(actor, nan, { name: 'nan.command' });
  expect(actor.getSnapshot().context).toBe(2);
  const completed = { outcome: 'completed', hadError: false };
  await expect(command.finished).resolves.toEqual(completed);
  await expect(queued!.finished).resolves.toEqual(completed);
  expect(internals(tracing).pendingCommands.has(nan)).toBe(false);
  expectReleased(tracing, actor);
});
