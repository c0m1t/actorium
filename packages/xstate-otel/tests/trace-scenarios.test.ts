import { ROOT_CONTEXT, SpanKind, context, trace } from '@opentelemetry/api';
import {
  assign,
  sendParent,
  sendTo,
  setup,
  SimulatedClock,
  spawnChild,
  waitFor,
  type AnyActorRef,
} from 'xstate';
import { describe, expect, it, vi } from 'vitest';
import {
  XStateTracing,
  createXStateTracing,
  getTelemetryNames,
  type OperationResult,
  type TelemetryDiagnostic,
} from '../src/index.js';
import { createTestActor, deferred, expectStoppedActorWarnings, useTestTracer } from './helpers.js';
import { formatSpanTree, type FormatSpanTreeOptions } from './span-tree.js';

// Black-box scenarios: each states the complete span tree it must produce,
// using only the public API, XState and an in-memory exporter. A change to
// what users see in their traces should fail exactly one expected tree here.
// The tree format is described in span-tree.ts.
const { tracer, spans } = useTestTracer('trace-scenarios', { contextManager: true });
const keys = getTelemetryNames();
const tree = (options?: FormatSpanTreeOptions) => formatSpanTree(spans(), options);

const completed: OperationResult = { outcome: 'completed', hadError: false };
const never = () => new Promise<never>(() => {});

/** Collects the diagnostic phases a scenario produced. */
function collectPhases() {
  const phases: TelemetryDiagnostic['phase'][] = [];
  return {
    phases,
    onDiagnostic: (diagnostic: TelemetryDiagnostic) => phases.push(diagnostic.phase),
  };
}

describe('Promise work', () => {
  it('keeps one operation across the completion handoff', async () => {
    const tracing = new XStateTracing(tracer);
    const machine = setup({
      actors: {
        load: tracing.fromPromise('order.load', async () => 'loaded'),
        save: tracing.fromPromise('order.save', async () => 'saved'),
      },
    }).createMachine({
      initial: 'idle',
      states: {
        idle: { on: { PLACE: 'loading' } },
        loading: { invoke: { src: 'load', onDone: 'saving' } },
        saving: { invoke: { src: 'save', onDone: 'placed' } },
        placed: {},
      },
    });
    using actor = createTestActor(machine, { inspect: tracing.inspect }).start();

    const place = tracing.sendCommand(actor, { type: 'PLACE' }, { name: 'order.place' });

    await expect(place.finished).resolves.toEqual(completed);
    expect(actor.getSnapshot().value).toBe('placed');
    expect(tree()).toEqual([
      'trace',
      '  order.place outcome=completed',
      '    order.load',
      '    order.save',
    ]);
  });

  it('ends after the last parallel work is handed back', async () => {
    const tracing = new XStateTracing(tracer);
    const prices = deferred<string>();
    const stock = deferred<string>();
    const region = (src: 'prices' | 'stock') => ({
      initial: 'pulling',
      states: {
        pulling: { invoke: { src, onDone: 'pulled' } },
        pulled: { type: 'final' as const },
      },
    });
    const machine = setup({
      actors: {
        prices: tracing.fromPromise('sync.prices', () => prices.promise),
        stock: tracing.fromPromise('sync.stock', () => stock.promise),
      },
    }).createMachine({
      initial: 'idle',
      states: {
        idle: { on: { SYNC: 'syncing' } },
        syncing: {
          type: 'parallel',
          states: { prices: region('prices'), stock: region('stock') },
          onDone: 'synced',
        },
        synced: {},
      },
    });
    using actor = createTestActor(machine, { inspect: tracing.inspect }).start();

    const sync = tracing.sendCommand(actor, { type: 'SYNC' }, { name: 'catalog.sync' });
    stock.resolve('stock');
    prices.resolve('prices');

    await expect(sync.finished).resolves.toEqual(completed);
    expect(actor.getSnapshot().value).toBe('synced');
    expect(tree()).toEqual([
      'trace',
      '  catalog.sync outcome=completed',
      '    sync.prices',
      '    sync.stock',
    ]);
  });

  it('completes with hadError when onError handles a rejection', async () => {
    const tracing = new XStateTracing(tracer);
    const machine = setup({
      actors: {
        charge: tracing.fromPromise('payment.charge', async () => {
          throw new Error('card declined');
        }),
      },
    }).createMachine({
      initial: 'idle',
      states: {
        idle: { on: { PAY: 'charging' } },
        charging: { invoke: { src: 'charge', onDone: 'paid', onError: 'declined' } },
        paid: {},
        declined: {},
      },
    });
    using actor = createTestActor(machine, { inspect: tracing.inspect }).start();

    const pay = tracing.sendCommand(actor, { type: 'PAY' }, { name: 'payment.pay' });

    await expect(pay.finished).resolves.toEqual({ outcome: 'completed', hadError: true });
    expect(actor.getSnapshot().value).toBe('declined');
    expect(tree()).toEqual([
      'trace',
      '  payment.pay outcome=completed had_error errors=1',
      '    payment.charge ERROR(card declined)',
    ]);
  });

  it('fails the target when nothing handles a rejection', async () => {
    const { phases, onDiagnostic } = collectPhases();
    const tracing = new XStateTracing(tracer, { onDiagnostic });
    const failure = new Error('card declined');
    const machine = setup({
      actors: {
        charge: tracing.fromPromise('payment.charge', async () => {
          throw failure;
        }),
      },
    }).createMachine({
      initial: 'idle',
      states: {
        idle: { on: { PAY: 'charging' } },
        charging: { invoke: { src: 'charge', onDone: 'paid' } },
        paid: {},
      },
    });
    using actor = createTestActor(machine, { inspect: tracing.inspect });
    const errors: unknown[] = [];
    actor.subscribe({ error: (error) => errors.push(error) });
    actor.start();

    const pay = tracing.sendCommand(actor, { type: 'PAY' }, { name: 'payment.pay' });

    await expect(pay.finished).resolves.toEqual({ outcome: 'failed', hadError: true });
    expect(errors).toEqual([failure]);
    expect(phases).toEqual(['associatedRootError']);
    expect(tree()).toEqual([
      'trace',
      '  payment.pay outcome=failed had_error errors=2 ERROR(card declined)',
      '    payment.charge ERROR(card declined)',
    ]);
  });

  it('records work that shouldTrace excludes in microsteps only', async () => {
    const tracing = new XStateTracing(tracer, { recordMicrosteps: true });
    const machine = setup({
      actors: {
        audit: tracing.fromPromise('report.audit', async () => 'audited', {
          shouldTrace: () => false,
        }),
        build: tracing.fromPromise('report.build', async () => 'built'),
      },
    }).createMachine({
      initial: 'idle',
      states: {
        idle: { on: { BUILD: 'building' } },
        building: {
          invoke: [
            { id: 'audit', src: 'audit' },
            { id: 'build', src: 'build', onDone: 'built' },
          ],
        },
        built: {},
      },
    });
    using actor = createTestActor(machine, { inspect: tracing.inspect }).start();

    const build = tracing.sendCommand(actor, { type: 'BUILD' }, { name: 'report.request' });

    await expect(build.finished).resolves.toEqual(completed);
    await tracing.waitForBookkeeping();
    expect(actor.getSnapshot().value).toBe('built');
    expect(tree({ events: ['microstep'] })).toEqual([
      'trace',
      '  report.request outcome=completed',
      '    · microstep BUILD',
      '    · microstep xstate.done.actor.build',
      '    report.build',
    ]);
  });
});

describe('cancellation and reentry', () => {
  it('cancels work stopped by leaving its state', async () => {
    const tracing = new XStateTracing(tracer);
    let signal: AbortSignal | undefined;
    const machine = setup({
      actors: {
        fetch: tracing.fromPromise('report.download', (args) => {
          signal = args.signal;
          return never();
        }),
      },
    }).createMachine({
      initial: 'idle',
      states: {
        idle: { on: { FETCH: 'fetching' } },
        fetching: { invoke: { src: 'fetch' }, on: { CANCEL: 'idle' } },
      },
    });
    using actor = createTestActor(machine, { inspect: tracing.inspect }).start();

    const fetch = tracing.sendCommand(actor, { type: 'FETCH' }, { name: 'report.fetch' });
    const cancel = tracing.sendCommand(actor, { type: 'CANCEL' }, { name: 'report.cancel' });

    await expect(fetch.finished).resolves.toEqual({ outcome: 'cancelled', hadError: false });
    await expect(cancel.finished).resolves.toEqual(completed);
    expect(signal?.aborted).toBe(true);
    expect(tree()).toEqual([
      'trace',
      '  report.cancel outcome=completed',
      'trace',
      '  report.fetch outcome=cancelled',
      '    report.download work=cancelled',
    ]);
  });

  it('cancels the first command when a second one reenters its state', async () => {
    const tracing = new XStateTracing(tracer);
    const machine = setup({
      types: { events: {} as { type: 'SEARCH'; term: string } },
      actors: {
        query: tracing.fromPromise<string, string>('search.query', ({ input }) =>
          input === 'slow' ? never() : Promise.resolve(input),
        ),
      },
    }).createMachine({
      initial: 'idle',
      states: {
        idle: { on: { SEARCH: 'searching' } },
        searching: {
          invoke: {
            src: 'query',
            input: ({ event }) => (event as { term: string }).term,
            onDone: 'idle',
          },
          on: { SEARCH: { target: 'searching', reenter: true } },
        },
      },
    });
    using actor = createTestActor(machine, { inspect: tracing.inspect }).start();

    const send = (term: string) =>
      tracing.sendCommand(
        actor,
        { type: 'SEARCH', term },
        { name: 'search', attributes: { 'app.term': term } },
      );
    const first = send('slow');
    const second = send('fast');

    await expect(first.finished).resolves.toEqual({ outcome: 'cancelled', hadError: false });
    await expect(second.finished).resolves.toEqual(completed);
    expect(tree({ attributes: ['app.term'] })).toEqual([
      'trace',
      '  search outcome=cancelled app.term=slow',
      '    search.query work=cancelled',
      'trace',
      '  search outcome=completed app.term=fast',
      '    search.query',
    ]);
  });

  it('keeps a retry that reenters its state in one operation', async () => {
    const tracing = new XStateTracing(tracer, {
      workAttributes: ({ input }) => ({ 'app.attempt': input as number }),
    });
    const machine = setup({
      types: { context: {} as { attempts: number } },
      actors: {
        fetch: tracing.fromPromise<string, number>('stock.fetch', async ({ input }) => {
          if (input === 1) throw new Error('timeout');
          return 'stock';
        }),
      },
    }).createMachine({
      context: { attempts: 0 },
      initial: 'idle',
      states: {
        idle: { on: { REFRESH: 'fetching' } },
        fetching: {
          entry: assign({ attempts: ({ context }) => context.attempts + 1 }),
          invoke: {
            src: 'fetch',
            input: ({ context }) => context.attempts,
            onDone: 'ready',
            onError: { target: 'fetching', reenter: true },
          },
        },
        ready: {},
      },
    });
    using actor = createTestActor(machine, { inspect: tracing.inspect }).start();

    const refresh = tracing.sendCommand(actor, { type: 'REFRESH' }, { name: 'stock.refresh' });

    await expect(refresh.finished).resolves.toEqual({ outcome: 'completed', hadError: true });
    expect(actor.getSnapshot().context.attempts).toBe(2);
    expect(tree({ attributes: ['app.attempt'] })).toEqual([
      'trace',
      '  stock.refresh outcome=completed had_error errors=1',
      '    stock.fetch ERROR(timeout) app.attempt=1',
      '    stock.fetch app.attempt=2',
    ]);
  });
});

describe('actors', () => {
  it('joins the initial work of an invoked and a spawned machine to the creating command', async () => {
    const tracing = new XStateTracing(tracer);
    const session = setup({
      actors: { load: tracing.fromPromise('session.load', async () => 'loaded') },
    }).createMachine({
      initial: 'loading',
      states: { loading: { invoke: { src: 'load', onDone: 'loaded' } }, loaded: { type: 'final' } },
    });
    const audit = setup({
      actors: { write: tracing.fromPromise('audit.write', async () => 'written') },
    }).createMachine({
      initial: 'writing',
      states: { writing: { invoke: { src: 'write', onDone: 'idle' } }, idle: {} },
    });
    const machine = setup({ actors: { session, audit } }).createMachine({
      initial: 'idle',
      states: {
        idle: { on: { OPEN: 'opening' } },
        opening: {
          entry: spawnChild('audit', { id: 'audit' }),
          invoke: { src: 'session', onDone: 'open' },
        },
        open: {},
      },
    });
    using actor = createTestActor(machine, { inspect: tracing.inspect }).start();

    const open = tracing.sendCommand(actor, { type: 'OPEN' }, { name: 'account.open' });

    await expect(open.finished).resolves.toEqual(completed);
    expect(actor.getSnapshot().value).toBe('open');
    expect(tree()).toEqual([
      'trace',
      '  account.open outcome=completed',
      '    audit.write',
      '    session.load',
    ]);
  });

  it('keeps relays across actors in one operation and records a relay to a done actor', async () => {
    const tracing = new XStateTracing(tracer);
    const worker = setup({
      actors: { run: tracing.fromPromise('worker.run', async () => 'ran') },
    }).createMachine({
      initial: 'idle',
      states: {
        idle: { on: { RUN: 'running' } },
        running: {
          invoke: {
            src: 'run',
            onDone: { target: 'idle', actions: sendParent({ type: 'REPLY' }) },
          },
        },
      },
    });
    const notifier = setup({}).createMachine({
      initial: 'sent',
      states: { sent: { type: 'final' } },
    });
    const machine = setup({
      types: { context: {} as { notifier: AnyActorRef } },
      actors: {
        worker,
        notifier,
        followUp: tracing.fromPromise('job.follow_up', async () => 'followed up'),
      },
    }).createMachine({
      context: ({ spawn }) => ({ notifier: spawn('notifier', { id: 'notifier' }) }),
      invoke: { id: 'worker', src: 'worker' },
      initial: 'idle',
      states: {
        idle: {
          on: {
            START: {
              target: 'waiting',
              actions: [
                sendTo('worker', { type: 'RUN' }),
                sendTo(({ context }) => context.notifier, { type: 'NOTIFY' }),
              ],
            },
          },
        },
        waiting: { on: { REPLY: 'following' } },
        following: { invoke: { src: 'followUp', onDone: 'done' } },
        done: {},
      },
    });
    using actor = createTestActor(machine, { inspect: tracing.inspect }).start();
    const done = actor.getSnapshot().context.notifier;
    expect(done.getSnapshot().status).toBe('done');

    const start = expectStoppedActorWarnings(done, ['NOTIFY'], () =>
      tracing.sendCommand(actor, { type: 'START' }, { name: 'job.start' }),
    );

    await expect(start.finished).resolves.toEqual(completed);
    expect(actor.getSnapshot().value).toBe('done');
    expect(tree({ events: ['event.recipient_terminal'] })).toEqual([
      'trace',
      '  job.start outcome=completed terminal_recipients=1',
      '    · event.recipient_terminal NOTIFY done',
      '    job.follow_up',
      '    worker.run',
    ]);
  });
});

describe('command outcomes', () => {
  it('ends target_terminal for a done target and unobserved for an uninspected one', async () => {
    const tracing = new XStateTracing(tracer);
    const machine = setup({}).createMachine({
      initial: 'open',
      states: { open: { on: { CLOSE: 'closed' } }, closed: { type: 'final' } },
    });
    using observed = createTestActor(machine, { inspect: tracing.inspect }).start();
    using plain = createTestActor(machine).start();

    const close = tracing.sendCommand(observed, { type: 'CLOSE' }, { name: 'ticket.close' });
    await expect(close.finished).resolves.toEqual(completed);
    const late = expectStoppedActorWarnings(observed, ['CLOSE'], () =>
      tracing.sendCommand(observed, { type: 'CLOSE' }, { name: 'ticket.close_again' }),
    );
    const unobserved = tracing.sendCommand(
      plain,
      { type: 'CLOSE' },
      { name: 'ticket.close_plain' },
    );

    await expect(late.finished).resolves.toEqual({ outcome: 'target_terminal', hadError: false });
    await expect(unobserved.finished).resolves.toEqual({ outcome: 'unobserved', hadError: false });
    expect(plain.getSnapshot().value).toBe('closed');
    expect(tree()).toEqual([
      'trace',
      '  ticket.close outcome=completed',
      'trace',
      '  ticket.close_again outcome=target_terminal(done)',
      'trace',
      '  ticket.close_plain outcome=unobserved(target_not_observed)',
    ]);
  });

  // Pins today's behaviour before start(): this contract is planned to change,
  // and the expected trees here with it.
  it('gives each command sent before start its own delivery, without startup work', async () => {
    const tracing = new XStateTracing(tracer);
    const machine = setup({
      actors: {
        warmUp: tracing.fromPromise('cache.warm_up', async () => 'warm'),
        run: tracing.fromPromise('job.run', async () => 'ran'),
      },
    }).createMachine({
      invoke: { src: 'warmUp' },
      initial: 'idle',
      states: {
        idle: { on: { RUN: 'running' } },
        running: { invoke: { src: 'run', onDone: 'idle' } },
      },
    });
    using actor = createTestActor(machine, { inspect: tracing.inspect });

    const first = tracing.sendCommand(actor, { type: 'RUN' }, { name: 'job.first' });
    const second = tracing.sendCommand(actor, { type: 'RUN' }, { name: 'job.second' });
    actor.start();

    await expect(first.finished).resolves.toEqual(completed);
    await expect(second.finished).resolves.toEqual(completed);
    await tracing.waitForBookkeeping();
    expect(tree()).toEqual([
      'trace',
      '  job.first outcome=completed',
      '    job.run',
      'trace',
      '  job.second outcome=completed',
    ]);
  });

  // Pins today's behaviour before start(): this contract is planned to change,
  // and the expected tree here with it.
  it('cancels a command abandoned by stopping the root before start', async () => {
    const tracing = new XStateTracing(tracer);
    using actor = createTestActor(setup({}).createMachine({ on: { RUN: {} } }), {
      inspect: tracing.inspect,
    });

    const abandoned = tracing.sendCommand(actor, { type: 'RUN' }, { name: 'job.abandoned' });
    actor.stop();
    const refused = expectStoppedActorWarnings(actor, ['RUN'], () =>
      tracing.sendCommand(actor, { type: 'RUN' }, { name: 'job.after_stop' }),
    );

    await expect(abandoned.finished).resolves.toEqual({ outcome: 'cancelled', hadError: false });
    await expect(refused.finished).resolves.toEqual({
      outcome: 'target_terminal',
      hadError: false,
    });
    expect(tree()).toEqual([
      'trace',
      '  job.abandoned outcome=cancelled',
      'trace',
      '  job.after_stop outcome=target_terminal(stopped)',
    ]);
  });
});

describe('ownership', () => {
  it('keeps the owner of each traced and untraced event queued on a busy actor', async () => {
    const tracing = new XStateTracing(tracer, {
      workAttributes: ({ input }) => ({ 'app.step': String(input) }),
    });
    const ran: string[] = [];
    const machine = setup({
      actors: {
        step: tracing.fromPromise<string, string>('ledger.step', async ({ input }) => {
          ran.push(input);
          return input;
        }),
      },
    }).createMachine({
      on: {
        FIRST: { actions: spawnChild('step', { input: 'first' }) },
        PLAIN: { actions: spawnChild('step', { input: 'plain' }) },
        SECOND: { actions: spawnChild('step', { input: 'second' }) },
      },
    });
    using actor = createTestActor(machine, { inspect: tracing.inspect }).start();
    let second: ReturnType<typeof tracing.sendCommand> | undefined;
    // The observer runs while FIRST is processed, so both sends are queued.
    actor.subscribe(() => {
      if (second !== undefined) return;
      actor.send({ type: 'PLAIN' });
      second = tracing.sendCommand(actor, { type: 'SECOND' }, { name: 'ledger.second' });
    });

    const first = tracing.sendCommand(actor, { type: 'FIRST' }, { name: 'ledger.first' });

    await expect(first.finished).resolves.toEqual(completed);
    await expect(second?.finished).resolves.toEqual(completed);
    await tracing.waitForBookkeeping();
    expect(ran.sort()).toEqual(['first', 'plain', 'second']);
    expect(tree({ attributes: ['app.step'] })).toEqual([
      'trace',
      '  ledger.first outcome=completed',
      '    ledger.step app.step=first',
      'trace',
      '  ledger.second outcome=completed',
      '    ledger.step app.step=second',
    ]);
  });

  it('starts a nested command from an action as its own operation', async () => {
    const tracing = new XStateTracing(tracer);
    using audit = createTestActor(
      setup({
        actors: { write: tracing.fromPromise('audit.write', async () => 'written') },
      }).createMachine({ on: { RECORD: { actions: spawnChild('write') } } }),
      { inspect: tracing.inspect },
    ).start();
    const nested: ReturnType<typeof tracing.sendCommand>[] = [];
    const record = (name: string) =>
      nested.push(tracing.sendCommand(audit, { type: 'RECORD' }, { name }));
    const machine = setup({
      actions: {
        // An action does not run in the operation's context unless asked to.
        record: () => record('audit.record'),
        recordInOperation: ({ self }) =>
          tracing.withActiveOperation(self, () => {
            tracer.startSpan('order.validate').end();
            record('audit.record_linked');
          }),
      },
    }).createMachine({ on: { PLACE: { actions: ['record', 'recordInOperation'] } } });
    using actor = createTestActor(machine, { inspect: tracing.inspect }).start();

    const place = tracing.sendCommand(actor, { type: 'PLACE' }, { name: 'order.place' });

    await expect(place.finished).resolves.toEqual(completed);
    for (const command of nested) await expect(command.finished).resolves.toEqual(completed);
    expect(tree()).toEqual([
      'trace',
      '  audit.record outcome=completed',
      '    audit.write',
      'trace',
      '  audit.record_linked outcome=completed',
      '    → link order.place',
      '    audit.write',
      'trace',
      '  order.place outcome=completed',
      '    order.validate',
    ]);
  });

  it('links, parents or detaches a command from the active outer span', async () => {
    const tracing = new XStateTracing(tracer);
    using actor = createTestActor(setup({}).createMachine({ on: { RUN: {} } }), {
      inspect: tracing.inspect,
    }).start();
    const request = tracer.startSpan('http.request', { kind: SpanKind.SERVER }, ROOT_CONTEXT);

    const commands = context.with(trace.setSpan(ROOT_CONTEXT, request), () => [
      tracing.sendCommand(actor, { type: 'RUN' }, { name: 'run.linked' }),
      tracing.sendCommand(actor, { type: 'RUN' }, { name: 'run.child', relationship: 'child' }),
      tracing.sendCommand(
        actor,
        { type: 'RUN' },
        { name: 'run.detached', parentContext: ROOT_CONTEXT },
      ),
    ]);
    for (const command of commands) await expect(command.finished).resolves.toEqual(completed);
    request.end();

    expect(tree()).toEqual([
      'trace',
      '  http.request [server]',
      '    run.child outcome=completed',
      'trace',
      '  run.detached outcome=completed',
      'trace',
      '  run.linked outcome=completed',
      '    → link http.request',
    ]);
  });
});

describe('timers', () => {
  const timerAttributes = [keys.timerAction, keys.timerDelayMs, keys.timerOriginOperationId];

  function reminder(tracing: XStateTracing) {
    return setup({
      actors: { deliver: tracing.fromPromise('reminder.deliver', async () => 'delivered') },
    }).createMachine({
      initial: 'idle',
      states: {
        idle: { on: { SCHEDULE: 'waiting' } },
        waiting: {
          after: { 10: 'delivering' },
          on: { CANCEL: 'idle', SNOOZE: { target: 'waiting', reenter: true } },
        },
        delivering: { invoke: { src: 'deliver', onDone: 'delivered' } },
        delivered: {},
      },
    });
  }

  it('starts a linked operation for a timer and none for a cancelled one', async () => {
    const tracing = createXStateTracing({
      tracer,
      timerPolicy: { mode: 'new-linked-operation', name: 'reminder.fire' },
    });
    const clock = new SimulatedClock();
    using actor = createTestActor(reminder(tracing), { clock, inspect: tracing.inspect }).start();

    for (const [type, name] of [
      ['SCHEDULE', 'reminder.schedule'],
      ['CANCEL', 'reminder.cancel'],
      ['SCHEDULE', 'reminder.reschedule'],
    ] as const) {
      await expect(tracing.sendCommand(actor, { type }, { name }).finished).resolves.toEqual(
        completed,
      );
    }
    clock.increment(10);
    await waitFor(actor, (snapshot) => snapshot.matches('delivered'));
    await tracing.waitForBookkeeping();

    expect(tree({ attributes: timerAttributes })).toEqual([
      'trace',
      '  reminder.cancel outcome=completed',
      'trace',
      '  reminder.fire outcome=completed timer.action=xstate.raise timer.delay_ms=10 timer.origin_operation_id=3',
      '    → link reminder.reschedule',
      '    reminder.deliver',
      'trace',
      '  reminder.reschedule outcome=completed',
      'trace',
      '  reminder.schedule outcome=completed',
    ]);
  });

  it('traces nothing when a timer fires under the untraced policy', async () => {
    const tracing = createXStateTracing({ tracer, timerPolicy: { mode: 'untraced' } });
    const clock = new SimulatedClock();
    using actor = createTestActor(reminder(tracing), { clock, inspect: tracing.inspect }).start();

    const schedule = tracing.sendCommand(
      actor,
      { type: 'SCHEDULE' },
      { name: 'reminder.schedule' },
    );
    await expect(schedule.finished).resolves.toEqual(completed);
    clock.increment(10);
    await waitFor(actor, (snapshot) => snapshot.matches('delivered'));
    await tracing.waitForBookkeeping();

    expect(tree()).toEqual(['trace', '  reminder.schedule outcome=completed']);
  });

  it('fires a timer an untraced event restarted without an operation', async () => {
    const tracing = createXStateTracing({
      tracer,
      timerPolicy: { mode: 'new-linked-operation', name: 'reminder.fire' },
    });
    const clock = new SimulatedClock();
    using actor = createTestActor(reminder(tracing), { clock, inspect: tracing.inspect }).start();

    const schedule = tracing.sendCommand(
      actor,
      { type: 'SCHEDULE' },
      { name: 'reminder.schedule' },
    );
    await expect(schedule.finished).resolves.toEqual(completed);
    actor.send({ type: 'SNOOZE' });
    clock.increment(10);
    await waitFor(actor, (snapshot) => snapshot.matches('delivered'));
    await tracing.waitForBookkeeping();

    // Only timers scheduled while a traced event is processed have an origin:
    // the restarted timer fires untraced, and so does the work it starts.
    expect(tree()).toEqual(['trace', '  reminder.schedule outcome=completed']);
  });
});

describe('failed actors', () => {
  it('orphans work still running when an action fails its target', async () => {
    const tracing = new XStateTracing(tracer, { onDiagnostic: vi.fn() });
    const pending = deferred<string>();
    const machine = setup({
      actors: { export: tracing.fromPromise('report.export', () => pending.promise) },
      actions: {
        explode: () => {
          throw new Error('broken');
        },
      },
    }).createMachine({
      initial: 'idle',
      states: {
        idle: { on: { EXPORT: 'exporting' } },
        exporting: { invoke: { src: 'export' }, on: { BREAK: { actions: 'explode' } } },
      },
    });
    using actor = createTestActor(machine, { inspect: tracing.inspect });
    actor.subscribe({ error: () => {} });
    actor.start();

    const exporting = tracing.sendCommand(actor, { type: 'EXPORT' }, { name: 'report.request' });
    const breaking = tracing.sendCommand(actor, { type: 'BREAK' }, { name: 'report.break' });
    await expect(exporting.finished).resolves.toEqual({ outcome: 'failed', hadError: true });
    await expect(breaking.finished).resolves.toEqual({ outcome: 'failed', hadError: true });
    await settleOrphan(() => pending.resolve('late'), actor);

    expect(tree()).toEqual([
      'trace',
      '  report.break outcome=failed had_error errors=1 ERROR(broken)',
      'trace',
      '  report.request outcome=failed had_error errors=1 ERROR(broken)',
      '    report.export orphaned',
    ]);
  });

  it('cancels sibling work XState stops when an invoked actor fails the target', async () => {
    const tracing = new XStateTracing(tracer, { onDiagnostic: vi.fn() });
    const machine = setup({
      actors: {
        fail: tracing.fromPromise('import.parse', async () => {
          throw new Error('bad row');
        }),
        upload: tracing.fromPromise('import.upload', () => never()),
      },
    }).createMachine({
      initial: 'idle',
      states: {
        idle: { on: { IMPORT: 'importing' } },
        // No onError: the unhandled error fails the root, which stops the upload.
        importing: { invoke: [{ src: 'fail' }, { src: 'upload' }] },
      },
    });
    using actor = createTestActor(machine, { inspect: tracing.inspect });
    actor.subscribe({ error: () => {} });
    actor.start();

    const run = tracing.sendCommand(actor, { type: 'IMPORT' }, { name: 'import.run' });

    await expect(run.finished).resolves.toEqual({ outcome: 'failed', hadError: true });
    await tracing.waitForBookkeeping();
    expect(tree()).toEqual([
      'trace',
      '  import.run outcome=failed had_error errors=2 ERROR(bad row)',
      '    import.parse ERROR(bad row)',
      '    import.upload work=cancelled',
    ]);
  });
});
it('cancels with hadError when a parent handles a child machine its work failed', async () => {
  const tracing = new XStateTracing(tracer);
  const parse = tracing.fromPromise('import.parse', async () => {
    throw new Error('bad row');
  });
  const upload = tracing.fromPromise('import.upload', () => never());
  const alone = setup({ actors: { parse } }).createMachine({ invoke: { src: 'parse' } });
  const withSibling = setup({ actors: { parse, upload } }).createMachine({
    invoke: [{ src: 'parse' }, { src: 'upload' }],
  });
  const machine = setup({ actors: { alone, withSibling } }).createMachine({
    initial: 'idle',
    states: {
      idle: { on: { ALONE: 'alone', WITH_SIBLING: 'withSibling' } },
      // The failed child machine stops its other work before the parent recovers.
      alone: { invoke: { src: 'alone', onError: 'idle' } },
      withSibling: { invoke: { src: 'withSibling', onError: 'idle' } },
    },
  });
  using actor = createTestActor(machine, { inspect: tracing.inspect }).start();

  const first = tracing.sendCommand(actor, { type: 'ALONE' }, { name: 'import.alone' });
  await expect(first.finished).resolves.toEqual({ outcome: 'completed', hadError: true });
  const second = tracing.sendCommand(
    actor,
    { type: 'WITH_SIBLING' },
    { name: 'import.with_sibling' },
  );
  await expect(second.finished).resolves.toEqual({ outcome: 'cancelled', hadError: true });
  await tracing.waitForBookkeeping();

  expect(actor.getSnapshot().value).toBe('idle');
  expect(tree()).toEqual([
    'trace',
    '  import.alone outcome=completed had_error errors=1',
    '    import.parse ERROR(bad row)',
    'trace',
    '  import.with_sibling outcome=cancelled had_error errors=1',
    '    import.parse ERROR(bad row)',
    '    import.upload work=cancelled',
  ]);
});

/** Settles orphaned work, whose completion XState relays to its failed parent with a warning. */
async function settleOrphan(settle: () => void, parent: AnyActorRef): Promise<void> {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    settle();
    // The orphaned Promise settles outside any operation, so nothing can be awaited.
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
    expect(String(warn.mock.calls[0]?.[0])).toMatch(
      new RegExp(`^Event "xstate\\.done\\.actor\\.[^"]+" was sent to stopped actor "${parent.id} `),
    );
  } finally {
    warn.mockRestore();
  }
}
