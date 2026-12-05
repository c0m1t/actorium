# Compatibility

## Supported versions

| Dependency           | Range         |
| -------------------- | ------------- |
| `xstate`             | `>=5.33.3 <6` |
| `@opentelemetry/api` | `>=1.9.0 <2`  |
| Node.js              | `>=24`        |

The package is ESM-only. Both libraries are peer dependencies; the
application installs the OpenTelemetry SDK it wants.

## Runtimes

Node.js is the supported runtime, and the only one the test suite and the
compatibility matrix run on.

Browsers are not tested. The package uses no Node.js API and bundles for the
browser, where commands, Promise work, failures and timer operations are
recorded as on Node.js. These limits apply:

- **Active context.** A browser has no `AsyncLocalStorage`, so how long a
  span stays active inside traced work depends on the context manager the
  application registers:

  | Context manager                                        | A client span is a child of its work span when it starts  |
  | ------------------------------------------------------ | --------------------------------------------------------- |
  | None                                                   | Never                                                     |
  | `StackContextManager` (`@opentelemetry/sdk-trace-web`) | Synchronously, before the first `await` or callback       |
  | `ZoneContextManager` (`@opentelemetry/context-zone`)   | Also in Promise callbacks, but not after a native `await` |

  Elsewhere it is a root span.
  [`withActiveOperation`](../guide/actor-messages.md#actions) needs one of the
  two context managers.

- **Installation.** `engines.node` is checked against the Node.js that
  installs the package, also when the code only runs in a browser.
- **Page lifetime.** An operation still open when the page unloads never
  ends, like one cut short by a
  [process restart](../recipes/http-boundaries.md#restarts-and-recovery).

## Tested versions

The compatibility matrix typechecks, builds and runs the full test suite for
each combination:

| `xstate`        | `@opentelemetry/api` |
| --------------- | -------------------- |
| 5.33.3 (lowest) | 1.9.0 (lowest)       |
| pinned          | latest 1.x           |
| latest 5.x      |                      |

"Pinned" is the version the repository develops against. "Latest" means the
newest release inside the supported range that is at least a week old when the
matrix runs. The range is wider than the tested set: a version inside it that
the matrix has not run is not verified.

## What the library relies on

Tracing depends on XState behaviour, so treat every XState upgrade as a
change to verify:

- **Inspection events.** The order and shape of `@xstate.actor`,
  `@xstate.event`, `@xstate.action`, `@xstate.microstep` and
  `@xstate.snapshot`, and the relay and snapshot ordering described in
  [inspection and ordering](../explanation/inspection-and-ordering.md).
- **The creating parent.** XState's inspection events do not say which actor
  created a new actor, so the built-in resolver reads the private `_parent`
  field. It is the only private field the library reads. A custom
  `resolveParentActor` must answer while the actor is being created, and the
  built-in resolver still runs as its fallback.
- **Public methods it wraps.** A root actor's `stop()`, and, with
  a [timer policy](../guide/scheduled-work.md) set, the system scheduler's
  `schedule` and `cancel` and the root clock's `setTimeout` and
  `clearTimeout`. XState's `cancelAll` must keep cancelling through `cancel`.
- **Error and completion handoff.** A child's done or error event reaches its
  parent before the child's final snapshot is inspected.

## Upgrading XState

1. Pin exact versions of `xstate` and this package in your application.
2. Read the XState changelog for changes to inspection, actor lifecycle,
   delayed actions and Promise actors.
3. Run your own tests that assert trace shape, including nested machines,
   cancellation, retries and any custom clock, with the new version.
4. Upgrade this package when it adds the new version to its tested set, or
   report a failure with a reproduction.

XState 6 is not supported. Its inspection model needs a separate integration.
