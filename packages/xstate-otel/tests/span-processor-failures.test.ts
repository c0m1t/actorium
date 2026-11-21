import type { Span } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type ReadableSpan,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { setup } from 'xstate';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { createXStateTracing, type TelemetryDiagnostic } from '../src/index.js';
import { createTestActor } from './helpers.js';

// A host span processor that throws must not change business execution.
const exporter = new InMemorySpanExporter();
let failOnStart: string | undefined;
let failOnEnd: string | undefined;
const startFailure = new Error('onStart failed');
const endFailure = new Error('onEnd failed');
const failing: SpanProcessor = {
  onStart(span: Span) {
    if ((span as unknown as ReadableSpan).name === failOnStart) throw startFailure;
  },
  onEnd(span: ReadableSpan) {
    if (span.name === failOnEnd) throw endFailure;
  },
  forceFlush: () => Promise.resolve(),
  shutdown: () => Promise.resolve(),
};
const provider = new BasicTracerProvider({
  spanProcessors: [failing, new SimpleSpanProcessor(exporter)],
});
const tracer = provider.getTracer('span-processor-failures');
afterAll(() => provider.shutdown());
beforeEach(() => {
  exporter.reset();
  failOnStart = undefined;
  failOnEnd = undefined;
});

function createTracing() {
  const onDiagnostic = vi.fn<(diagnostic: TelemetryDiagnostic) => void>();
  return { tracing: createXStateTracing({ tracer, onDiagnostic }), onDiagnostic };
}

const toggle = setup({}).createMachine({
  initial: 'off',
  states: { off: { on: { TOGGLE: 'on' } }, on: {} },
});

it('delivers a command whose span fails to start', async () => {
  const { tracing, onDiagnostic } = createTracing();
  using actor = createTestActor(toggle, { inspect: tracing.inspect }).start();
  failOnStart = 'toggle';

  const command = tracing.sendCommand(actor, { type: 'TOGGLE' }, { name: 'toggle' });

  expect(actor.getSnapshot().value).toBe('on');
  await expect(command.finished).resolves.toEqual({ outcome: 'completed', hadError: false });
  expect(onDiagnostic).toHaveBeenCalledWith({ phase: 'tracer', error: startFailure });
  expect(exporter.getFinishedSpans()).toHaveLength(0);
});

function createWorkMachine(tracing: ReturnType<typeof createTracing>['tracing']) {
  return setup({
    actors: { work: tracing.fromPromise('work', async () => 'ok') },
  }).createMachine({
    initial: 'idle',
    states: {
      idle: { on: { RUN: 'running' } },
      running: { invoke: { src: 'work', onDone: 'done', onError: 'failed' } },
      done: {},
      failed: {},
    },
  });
}

it('keeps traced work business results when its span fails to start', async () => {
  const { tracing, onDiagnostic } = createTracing();
  using actor = createTestActor(createWorkMachine(tracing), { inspect: tracing.inspect }).start();
  failOnStart = 'work';

  const command = tracing.sendCommand(actor, { type: 'RUN' }, { name: 'run' });

  await expect(command.finished).resolves.toEqual({ outcome: 'completed', hadError: false });
  expect(actor.getSnapshot().value).toBe('done');
  expect(onDiagnostic).toHaveBeenCalledWith({ phase: 'tracer', error: startFailure });
  expect(exporter.getFinishedSpans().map((span) => span.name)).toEqual(['run']);
});

it('keeps traced work business results when its span fails to end', async () => {
  const { tracing, onDiagnostic } = createTracing();
  using actor = createTestActor(createWorkMachine(tracing), { inspect: tracing.inspect }).start();
  failOnEnd = 'work';

  const command = tracing.sendCommand(actor, { type: 'RUN' }, { name: 'run' });

  await expect(command.finished).resolves.toEqual({ outcome: 'completed', hadError: false });
  expect(actor.getSnapshot().value).toBe('done');
  expect(onDiagnostic).toHaveBeenCalledWith({ phase: 'tracer', error: endFailure });
});

it('resolves finished when the operation span fails to end', async () => {
  const { tracing, onDiagnostic } = createTracing();
  using actor = createTestActor(toggle, { inspect: tracing.inspect }).start();
  failOnEnd = 'toggle';

  const command = tracing.sendCommand(actor, { type: 'TOGGLE' }, { name: 'toggle' });

  await expect(command.finished).resolves.toEqual({ outcome: 'completed', hadError: false });
  await tracing.waitForBookkeeping();
  expect(actor.getSnapshot().value).toBe('on');
  expect(onDiagnostic).toHaveBeenCalledWith({ phase: 'tracer', error: endFailure });
});
