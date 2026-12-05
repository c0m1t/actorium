import {
  SpanKind,
  SpanStatusCode,
  type AttributeValue,
  type Attributes,
  type Link,
  type SpanContext,
  type SpanStatus,
} from '@opentelemetry/api';
import { DEFAULT_TELEMETRY_NAMESPACE, getTelemetryNames } from '../src/index.js';

/** The fields of an SDK `ReadableSpan` the reader uses. */
export interface FinishedSpan {
  readonly name: string;
  readonly kind: SpanKind;
  readonly status: SpanStatus;
  readonly attributes: Attributes;
  readonly links: readonly Link[];
  readonly events: readonly { readonly name: string; readonly attributes?: Attributes }[];
  readonly parentSpanContext?: SpanContext | undefined;
  spanContext(): SpanContext;
}

export interface FormatSpanTreeOptions {
  /** The `telemetryNamespace` the spans were recorded with. */
  telemetryNamespace?: string;
  /** More attribute keys to print as `key=value`; keys in the namespace print without it. */
  attributes?: readonly string[];
  /** Span events to print: `true` for all, or event names (namespaced names without the namespace). */
  events?: boolean | readonly string[];
}

/**
 * Formats finished spans as one indented tree per trace, two spaces per level:
 *
 *     trace
 *       checkout outcome=failed had_error errors=2 ERROR(boom)
 *         · microstep CHECKOUT
 *         → link http.request
 *         checkout.charge work=cancelled
 *
 * A span line holds the name, a non-internal kind, the operation outcome with
 * its reason, `had_error`, the error and terminal-recipient counts, the work
 * outcome, `orphaned`, `ERROR(message)` and any requested attributes. Events
 * (`·`) and links (`→`, to the linked span's name or `(not exported)`) follow
 * as lines below it. A span whose parent was not exported is marked
 * `(parent not exported)` and starts its own tree.
 *
 * The order depends only on content, never on timing: the SDK records start
 * times in whole milliseconds, so two spans started in one call can tie or
 * straddle a millisecond. Siblings and traces are sorted by their rendered
 * text, which starts with the span name.
 */
export function formatSpanTree(
  spans: readonly FinishedSpan[],
  options: FormatSpanTreeOptions = {},
): string[] {
  const namespace = options.telemetryNamespace ?? DEFAULT_TELEMETRY_NAMESPACE;
  const keys = getTelemetryNames(namespace);
  const prefix = `${namespace}.`;
  const relative = (name: string) => (name.startsWith(prefix) ? name.slice(prefix.length) : name);
  const byId = new Map(spans.map((span) => [span.spanContext().spanId, span]));
  const children = new Map<FinishedSpan, FinishedSpan[]>();
  const roots: FinishedSpan[] = [];
  for (const span of spans) {
    const parent = byId.get(span.parentSpanContext?.spanId ?? '');
    if (parent === undefined) roots.push(span);
    else children.set(parent, [...(children.get(parent) ?? []), span]);
  }

  const wantsEvent = (name: string) =>
    options.events === true ||
    (Array.isArray(options.events) && options.events.includes(relative(name)));

  const header = (span: FinishedSpan): string => {
    const { attributes: a } = span;
    const parts = [span.name];
    if (span.kind !== SpanKind.INTERNAL) parts.push(`[${SpanKind[span.kind].toLowerCase()}]`);
    if (a[keys.operationOutcome] !== undefined) {
      const reason = a[keys.operationOutcomeReason];
      parts.push(
        `outcome=${String(a[keys.operationOutcome])}${reason === undefined ? '' : `(${String(reason)})`}`,
      );
    }
    if (a[keys.operationHadError] === true) parts.push('had_error');
    if (a[keys.operationErrorCount] !== undefined)
      parts.push(`errors=${String(a[keys.operationErrorCount])}`);
    if (a[keys.operationTerminalRecipientEventCount] !== undefined)
      parts.push(`terminal_recipients=${String(a[keys.operationTerminalRecipientEventCount])}`);
    if (a[keys.workOutcome] !== undefined) parts.push(`work=${String(a[keys.workOutcome])}`);
    if (a[keys.workOrphaned] === true) parts.push('orphaned');
    if (span.status.code === SpanStatusCode.ERROR)
      parts.push(`ERROR(${span.status.message ?? ''})`);
    for (const key of options.attributes ?? []) {
      if (a[key] !== undefined) parts.push(`${relative(key)}=${format(a[key])}`);
    }
    if (span.parentSpanContext !== undefined && !byId.has(span.parentSpanContext.spanId))
      parts.push('(parent not exported)');
    return parts.join(' ');
  };

  const render = (span: FinishedSpan, depth: number): string[] => {
    const pad = '  '.repeat(depth);
    const lines = [`${pad}${header(span)}`];
    for (const event of span.events) {
      if (!wantsEvent(event.name)) continue;
      const details = [keys.eventType, keys.eventTerminalReason]
        .map((key) => event.attributes?.[key])
        .filter((value) => value !== undefined)
        .map(format);
      lines.push([`${pad}  · ${relative(event.name)}`, ...details].join(' '));
    }
    for (const link of span.links) {
      const target = byId.get(link.context.spanId);
      lines.push(`${pad}  → link ${target === undefined ? '(not exported)' : target.name}`);
    }
    const nested = (children.get(span) ?? []).map((child) => render(child, depth + 1));
    return [...lines, ...sortBlocks(nested).flat()];
  };

  const traces = new Map<string, string[][]>();
  for (const root of roots) {
    const traceId = root.spanContext().traceId;
    traces.set(traceId, [...(traces.get(traceId) ?? []), render(root, 1)]);
  }
  return sortBlocks(
    [...traces.values()].map((blocks) => ['trace', ...sortBlocks(blocks).flat()]),
  ).flat();
}

function sortBlocks(blocks: string[][]): string[][] {
  return blocks.sort((left, right) => {
    const a = left.join('\n');
    const b = right.join('\n');
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

function format(value: AttributeValue | undefined): string {
  return typeof value === 'string' ? value : JSON.stringify(value);
}
