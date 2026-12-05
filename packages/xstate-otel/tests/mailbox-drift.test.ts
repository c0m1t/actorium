import { fromPromise, setup, type AnyActorRef, type InspectionEvent } from 'xstate';
import { expect, it, vi } from 'vitest';
import { XStateTracing } from '../src/index.js';
import { createTestActor, expectReleased, useTestTracer } from './helpers.js';

// XState inspects an event before it delivers it, and calls inspectors in the
// order they were added. An inspector added after tracing that throws leaves
// tracing with a mirrored entry for an event XState never delivered.
const { tracer, spanNames, exporter } = useTestTracer('mailbox-drift');

function machine(tracing?: XStateTracing) {
  const work = async () => 'ok';
  return setup({
    actors: { work: tracing ? tracing.fromPromise('drift.work', work) : fromPromise(work) },
  }).createMachine({
    initial: 'idle',
    states: {
      idle: { on: { GO: 'busy' } },
      busy: { invoke: { src: 'work', onDone: 'idle' } },
    },
  });
}

/** An inspector that throws for the next inspected event, once. */
function throwingOnce() {
  const state = { armed: false };
  const inspect = (inspection: InspectionEvent) => {
    if (state.armed && inspection.type === '@xstate.event') {
      state.armed = false;
      throw new Error('inspector failed');
    }
  };
  return { state, inspect };
}

it('XState does not deliver an event when a later inspector throws', () => {
  const first = vi.fn();
  const later = throwingOnce();
  using actor = createTestActor(machine(), { inspect: first });
  actor.system.inspect(later.inspect);
  actor.start();
  first.mockClear();
  later.state.armed = true;
  expect(() => actor.send({ type: 'GO' })).toThrow('inspector failed');
  // The first inspector saw the event; the actor never processed it.
  expect(first.mock.calls.map(([inspection]) => (inspection as InspectionEvent).type)).toEqual([
    '@xstate.event',
  ]);
  expect(actor.getSnapshot().value).toBe('idle');
});

it('drops an entry XState never delivered and traces later commands', async () => {
  const diagnostics: Array<{ phase: string; error: unknown }> = [];
  const tracing = new XStateTracing(tracer, { onDiagnostic: (d) => diagnostics.push(d) });
  const later = throwingOnce();
  using actor = createTestActor(machine(tracing), { inspect: tracing.inspect });
  actor.system.inspect(later.inspect);
  actor.start();

  later.state.armed = true;
  expect(() => actor.send({ type: 'GO' })).toThrow('inspector failed');
  expect(actor.getSnapshot().value).toBe('idle');
  await tracing.waitForBookkeeping();
  expect(diagnostics.map(({ phase }) => phase)).toEqual(['mailboxDrift']);
  expect(String(diagnostics[0]?.error)).toBe(
    `Error: Dropped 1 mirrored mailbox entry that XState did not deliver to actor "${actor.id}"`,
  );
  expectReleased(tracing, actor);

  for (const name of ['after.first', 'after.second']) {
    exporter.reset();
    const command = tracing.sendCommand(actor, { type: 'GO' }, { name });
    await expect(command.finished).resolves.toEqual({ outcome: 'completed', hadError: false });
    expect(spanNames()).toEqual(['drift.work', name]);
  }
  expect(diagnostics).toHaveLength(1);
  expectReleased(tracing, actor);
});

it('drops an undelivered entry of a child while its parent handles a command', async () => {
  const diagnostics: string[] = [];
  const tracing = new XStateTracing(tracer, { onDiagnostic: (d) => diagnostics.push(d.phase) });
  const later = throwingOnce();
  const child = setup({}).createMachine({ on: { PING: {} } });
  using actor = createTestActor(
    setup({ actors: { child } }).createMachine({
      invoke: { id: 'child', src: 'child' },
      on: {
        RELAY: {
          actions: ({ self }) => {
            later.state.armed = true;
            try {
              // The throwing inspector interrupts this plain, untraced send.
              (self.getSnapshot().children.child as AnyActorRef).send({ type: 'PING' });
            } catch {
              // The parent carries on.
            }
          },
        },
      },
    }),
    { inspect: tracing.inspect },
  );
  actor.system.inspect(later.inspect);
  actor.start();
  const command = tracing.sendCommand(actor, { type: 'RELAY' }, { name: 'relay' });
  await expect(command.finished).resolves.toEqual({ outcome: 'completed', hadError: false });
  await tracing.waitForBookkeeping();
  expect(diagnostics).toEqual(['mailboxDrift']);
  expectReleased(tracing, actor, actor.getSnapshot().children.child as AnyActorRef);
});
