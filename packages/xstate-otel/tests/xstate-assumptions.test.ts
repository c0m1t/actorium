import {
  assign,
  fromCallback,
  fromPromise,
  raise,
  sendTo,
  setup,
  SimulatedClock,
  stopChild,
  waitFor,
  type AnyActorRef,
  type AnyEventObject,
  type InspectionEvent,
} from 'xstate';
import { describe, expect, it, vi } from 'vitest';
import { createTestActor, deferred } from './helpers.js';

// The XState behaviour the runtime relies on, exercised with XState alone.
// Each test is one assumption; the comment names the code in `src/` that
// relies on it. Other assumptions are pinned elsewhere: see the send matrix
// (`tests/send-matrix.test.ts`), `tests/mailbox-drift.test.ts` and
// `tests/promise-timing.test.ts`.

/** Records inspections as `type event.type` lines, with the snapshot status. */
function recorder() {
  const lines: string[] = [];
  const inspect = (inspection: InspectionEvent) => {
    if (inspection.type === '@xstate.event') {
      lines.push(`event ${inspection.event.type}`);
    } else if (inspection.type === '@xstate.snapshot') {
      lines.push(`snapshot ${inspection.event.type} ${inspection.snapshot.status}`);
    }
  };
  return { lines, inspect };
}

const never = fromCallback(() => {});
const actorId = (actor: unknown) => (actor as AnyActorRef).id;
const ignoreErrors = (actor: AnyActorRef) => actor.subscribe({ error: () => {} });

describe('mailbox', () => {
  // runtime.ts enqueueEntry/finishEntry: the mirrored mailbox is a FIFO run to completion.
  it('processes events queued while it is processing in send order, within the send', () => {
    const processed: string[] = [];
    const log = recorder();
    using actor = createTestActor(
      setup({}).createMachine({
        on: {
          KICK: {
            actions: ({ self }) => {
              for (const type of ['A', 'B', 'C']) self.send({ type });
              processed.push('KICK');
            },
          },
          '*': { actions: ({ event }) => processed.push(event.type) },
        },
      }),
      { inspect: log.inspect },
    ).start();
    log.lines.length = 0;
    actor.send({ type: 'KICK' });
    expect(processed).toEqual(['KICK', 'A', 'B', 'C']);
    expect(log.lines).toEqual([
      'event KICK',
      'event A',
      'event B',
      'event C',
      'snapshot KICK active',
      'snapshot A active',
      'snapshot B active',
      'snapshot C active',
    ]);
  });

  // runtime.ts enqueueEntry: init is prepended ahead of entries mirrored before start().
  it('processes xstate.init ahead of events sent before start()', () => {
    const log = recorder();
    using actor = createTestActor(setup({}).createMachine({}), { inspect: log.inspect });
    actor.send({ type: 'A' });
    actor.send({ type: 'B' });
    actor.start();
    expect(log.lines).toEqual([
      'event A',
      'event B',
      'event xstate.init',
      'snapshot xstate.init active',
      'snapshot A active',
      'snapshot B active',
    ]);
  });

  // runtime.ts @xstate.snapshot case and handleActorError: cancelMirroredEntries.
  it.each(['stops', 'errors'] as const)(
    'discards events queued behind the current one when the actor %s',
    (ending) => {
      const processed: string[] = [];
      const log = recorder();
      using actor = createTestActor(
        setup({}).createMachine({
          on: {
            KICK: {
              actions: ({ self }) => {
                self.send({ type: 'A' });
                self.send({ type: 'B' });
                if (ending === 'errors') throw new Error('handler failed');
                (self as AnyActorRef & { stop(): void }).stop();
              },
            },
            '*': { actions: ({ event }) => processed.push(event.type) },
          },
        }),
        { inspect: log.inspect },
      ).start();
      ignoreErrors(actor);
      log.lines.length = 0;
      actor.send({ type: 'KICK' });
      expect(processed).toEqual([]);
      expect(log.lines).toEqual(
        ending === 'stops'
          ? [
              'event KICK',
              'event A',
              'event B',
              'snapshot KICK active',
              'snapshot xstate.stop stopped',
            ]
          : ['event KICK', 'event A', 'event B'],
      );
    },
  );
});

describe('stop and error', () => {
  // runtime.ts @xstate.snapshot case: a snapshot for xstate.stop marks the actor stopped.
  it('never inspects xstate.stop as an event; the stop is a snapshot whose event is xstate.stop', () => {
    const lines: string[] = [];
    let root: AnyActorRef | undefined;
    const inspect = (inspection: InspectionEvent) => {
      const who = inspection.actorRef === root ? 'root' : 'child';
      if (inspection.type === '@xstate.event') lines.push(`${who} event ${inspection.event.type}`);
      if (inspection.type === '@xstate.snapshot' && inspection.event.type === 'xstate.stop') {
        lines.push(`${who} snapshot xstate.stop ${inspection.snapshot.status}`);
      }
    };
    using actor = createTestActor(
      setup({ actors: { never } }).createMachine({
        initial: 'on',
        states: { on: { invoke: { src: 'never' }, on: { OFF: 'off' } }, off: {} },
      }),
      { inspect },
    );
    root = actor;
    actor.start();
    lines.length = 0;
    actor.send({ type: 'OFF' });
    actor.stop();
    expect(lines).toEqual([
      'root event OFF',
      'child snapshot xstate.stop stopped',
      'root snapshot xstate.stop stopped',
    ]);
  });

  // runtime.ts deferLifecycleCheck: error paths can omit snapshot inspection.
  it('inspects no snapshot for an event whose transition throws, and the actor is in error', () => {
    const log = recorder();
    using actor = createTestActor(
      setup({}).createMachine({
        on: {
          FAIL: {
            actions: () => {
              throw new Error('handler failed');
            },
          },
        },
      }),
      { inspect: log.inspect },
    ).start();
    ignoreErrors(actor);
    log.lines.length = 0;
    actor.send({ type: 'FAIL' });
    expect(log.lines).toEqual(['event FAIL']);
    expect(actor.getSnapshot().status).toBe('error');
  });

  // actors.ts observeRootStop: public stop() is the only boundary for a root stopped before start.
  it('inspects nothing when a root is stopped before start(), and its status stays active', () => {
    const inspected = vi.fn();
    using actor = createTestActor(setup({}).createMachine({}), { inspect: inspected });
    inspected.mockClear();
    actor.stop();
    expect(inspected).not.toHaveBeenCalled();
    expect(actor.getSnapshot().status).toBe('active');
  });

  // runtime.ts detachOrphanedWork: which children survive their parent's error.
  it.each([
    { cause: 'an action throws', status: 'active' },
    { cause: 'an invoked actor fails unhandled', status: 'stopped' },
  ] as const)(
    'leaves the other children $status when a machine errors because $cause',
    async ({ cause, status }) => {
      const failing = fromPromise(() => Promise.reject(new Error('work failed')));
      using actor = createTestActor(
        setup({ actors: { never, failing } }).createMachine({
          invoke: { src: 'never', id: 'other' },
          on: {
            FAIL: {
              actions: () => {
                throw new Error('handler failed');
              },
            },
          },
          initial: 'idle',
          states: { idle: { on: { RUN: 'running' } }, running: { invoke: { src: 'failing' } } },
        }),
      ).start();
      const failed = new Promise((resolve) => actor.subscribe({ error: resolve }));
      const other = actor.getSnapshot().children.other!;
      actor.send({ type: cause === 'an action throws' ? 'FAIL' : 'RUN' });
      await failed;
      expect(other.getSnapshot().status).toBe(status);
    },
  );
});

describe('children', () => {
  // runtime.ts @xstate.event case: reconcile the source before its parent's relay; docs
  // "Error and completion handoff".
  it.each(['done', 'error'] as const)(
    'inspects a child %s event at the parent before the child terminal snapshot',
    async (ending) => {
      let child: AnyActorRef | undefined;
      const lines: string[] = [];
      const work = fromPromise(() =>
        ending === 'done' ? Promise.resolve('ok') : Promise.reject(new Error('work failed')),
      );
      using actor = createTestActor(
        setup({ actors: { work } }).createMachine({
          invoke: { src: 'work', id: 'work', onDone: '.settled', onError: '.settled' },
          initial: 'waiting',
          states: { waiting: {}, settled: {} },
        }),
        {
          inspect: (inspection) => {
            if (inspection.type === '@xstate.actor' && actorId(inspection.actorRef) === 'work') {
              child = inspection.actorRef as AnyActorRef;
            }
            const atParent = inspection.actorRef !== child;
            if (inspection.type === '@xstate.event' && atParent && inspection.sourceRef === child) {
              lines.push(`parent event ${inspection.event.type}`);
            }
            if (inspection.type === '@xstate.snapshot' && inspection.actorRef === child) {
              lines.push(`child snapshot ${inspection.snapshot.status}`);
            }
          },
        },
      ).start();
      await waitFor(actor, (snapshot) => snapshot.matches('settled'));
      expect(lines).toEqual([
        'child snapshot active',
        `parent event xstate.${ending}.actor.work`,
        `child snapshot ${ending}`,
      ]);
    },
  );

  // actors.ts snapshotChildren / runtime.ts detachOrphanedWork walk snapshot.children.
  it('keeps a settled invoked child in snapshot.children while the invoking state is active', async () => {
    using actor = createTestActor(
      setup({ actors: { work: fromPromise(async () => 'ok') } }).createMachine({
        context: { settled: false },
        invoke: { src: 'work', id: 'work', onDone: { actions: assign({ settled: true }) } },
      }),
    ).start();
    await waitFor(actor, (snapshot) => snapshot.context.settled);
    expect(actor.getSnapshot().children.work?.getSnapshot().status).toBe('done');
  });

  // actors.ts actorParent: the one private field the library reads.
  it('sets _parent to the creating actor for invoked and spawned children, undefined for a root', () => {
    const parents: Record<string, unknown> = {};
    const parentOf = (actor: unknown) => (actor as { _parent?: unknown })._parent;
    using actor = createTestActor(
      setup({ actors: { never } }).createMachine({
        invoke: { src: 'never', id: 'invoked' },
        entry: assign(({ spawn }) => (spawn('never', { id: 'spawned' }), {})),
      }),
      {
        inspect: (inspection) => {
          // A custom resolveParentActor must answer while the actor is created.
          if (inspection.type === '@xstate.actor') {
            parents[actorId(inspection.actorRef)] = parentOf(inspection.actorRef);
          }
        },
      },
    ).start();
    expect(parentOf(actor)).toBeUndefined();
    expect(parents).toEqual({ [actor.id]: undefined, invoked: actor, spawned: actor });
    expect(parents.invoked).toBe(actor);
    expect(parents.spawned).toBe(actor);
  });
});

describe('promise actors', () => {
  // runtime.ts fromPromise: hands XState the work's own Promise, not a derived one.
  it.each([
    ['in invocation order', ['first', 'second']],
    ['in reverse order', ['second', 'first']],
  ] as const)(
    'completes Promise actors whose work settles %s in the same turn in that order',
    async (_, order) => {
      const work = { first: deferred<string>(), second: deferred<string>() };
      using actor = createTestActor(
        setup({
          actors: {
            first: fromPromise(() => work.first.promise),
            second: fromPromise(() => work.second.promise),
          },
        }).createMachine({
          context: { done: [] as string[] },
          type: 'parallel',
          states: Object.fromEntries(
            (['first', 'second'] as const).map((src) => [
              src,
              {
                invoke: {
                  src,
                  onDone: { actions: assign({ done: ({ context }) => [...context.done, src] }) },
                },
              },
            ]),
          ),
        }),
      ).start();
      for (const name of order) work[name].resolve(name);
      const snapshot = await waitFor(actor, ({ context }) => context.done.length === 2);
      expect(snapshot.context.done).toEqual(order);
    },
  );
});

describe('actions and timers', () => {
  // timers.ts observeAction and runtime.ts @xstate.action case read these params.
  it('inspects raise, sendTo and stopChild actions with the params the runtime reads', () => {
    const params: Record<string, Record<string, unknown>> = {};
    const clock = new SimulatedClock();
    using actor = createTestActor(
      setup({ actors: { never } }).createMachine({
        invoke: { src: 'never', id: 'child' },
        on: {
          GO: {
            actions: [
              raise({ type: 'LATER' }, { delay: 10, id: 'raised' }),
              sendTo('child', { type: 'PING' }, { delay: 20, id: 'sent' }),
              stopChild('child'),
            ],
          },
        },
      }),
      {
        clock,
        inspect: (inspection) => {
          if (inspection.type === '@xstate.action') {
            params[inspection.action.type] = inspection.action.params as Record<string, unknown>;
          }
        },
      },
    ).start();
    const child = actor.getSnapshot().children.child!;
    actor.send({ type: 'GO' });
    expect(params['xstate.raise']).toMatchObject({
      event: { type: 'LATER' },
      delay: 10,
      id: 'raised',
    });
    expect(params['xstate.sendTo']).toMatchObject({
      event: { type: 'PING' },
      delay: 20,
      id: 'sent',
      to: child,
    });
    expect(params['xstate.stopChild']).toBe(child);
  });

  // timers.ts instrument: matches scheduler.schedule to the action and decorates its setTimeout.
  it('schedules a delayed action with its params and calls clock.setTimeout synchronously', () => {
    const clock = new SimulatedClock();
    let actionEvent: unknown;
    using actor = createTestActor(
      setup({}).createMachine({
        on: { GO: { actions: raise({ type: 'LATER' }, { delay: 10, id: 'raised' }) } },
      }),
      {
        clock,
        inspect: (inspection) => {
          if (inspection.type === '@xstate.action' && inspection.action.type === 'xstate.raise') {
            actionEvent = (inspection.action.params as { event: unknown }).event;
          }
        },
      },
    ).start();
    const { scheduler } = actor.system;
    const schedule = scheduler.schedule;
    const setTimeout = vi.spyOn(clock, 'setTimeout');
    const calls: unknown[][] = [];
    scheduler.schedule = (...args) => {
      const before = setTimeout.mock.calls.length;
      schedule(...args);
      calls.push([...args, setTimeout.mock.calls.length - before]);
    };
    actor.send({ type: 'GO' });
    expect(calls).toEqual([[actor, actor, actionEvent, 10, 'raised', 1]]);
    expect(calls[0]![2]).toBe(actionEvent);
  });

  // timers.ts claimDispatch: the clock callback delivers the scheduled event object.
  it('inspects a fired delayed event with the scheduled source, target and event object', () => {
    const clock = new SimulatedClock();
    let scheduled: AnyEventObject | undefined;
    const fired: unknown[] = [];
    using actor = createTestActor(
      setup({}).createMachine({ on: { GO: { actions: raise({ type: 'LATER' }, { delay: 10 }) } } }),
      {
        clock,
        inspect: (inspection) => {
          if (inspection.type === '@xstate.event' && inspection.event.type === 'LATER') {
            fired.push(inspection.sourceRef, inspection.actorRef, inspection.event);
          }
        },
      },
    ).start();
    const schedule = actor.system.scheduler.schedule;
    actor.system.scheduler.schedule = (source, target, event, ...rest) => {
      scheduled = event;
      schedule(source, target, event, ...rest);
    };
    actor.send({ type: 'GO' });
    clock.increment(10);
    expect(fired).toEqual([actor, actor, scheduled]);
    expect(fired[2]).toBe(scheduled);
  });

  // timers.ts instrument: "Native cancelAll cancels each timer through scheduler.cancel".
  it('cancels each pending timer through scheduler.cancel when the actor stops', () => {
    const clock = new SimulatedClock();
    using actor = createTestActor(
      setup({}).createMachine({
        entry: [
          raise({ type: 'A' }, { delay: 10, id: 'a' }),
          raise({ type: 'B' }, { delay: 20, id: 'b' }),
        ],
      }),
      { clock },
    ).start();
    const cancel = vi.spyOn(actor.system.scheduler, 'cancel');
    actor.stop();
    expect(cancel.mock.calls).toEqual([
      [actor, 'a'],
      [actor, 'b'],
    ]);
  });
});

describe('microsteps', () => {
  // actors.ts microstepStateValue: reads `value`, then `snapshot.value`.
  it('exposes the microstep state value where microstepStateValue reads it', () => {
    const values: unknown[] = [];
    using actor = createTestActor(
      setup({}).createMachine({
        initial: 'a',
        states: { a: { on: { GO: 'b' } }, b: { always: 'c' }, c: {} },
      }),
      {
        inspect: (inspection) => {
          if (inspection.type !== '@xstate.microstep') return;
          const event = inspection as unknown as {
            value?: unknown;
            snapshot?: { value?: unknown };
          };
          values.push(event.value ?? event.snapshot?.value);
        },
      },
    ).start();
    values.length = 0;
    actor.send({ type: 'GO' });
    expect(values).toEqual(['b', 'c']);
  });
});
