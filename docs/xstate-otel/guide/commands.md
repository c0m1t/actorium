# Commands

A command is an event that enters the actor system through `sendCommand`. It
starts an operation span, sends the original event object with `actor.send`
and returns an `OperationTrace` handle.

<<< @/snippets/commands.ts

## Where to send commands

Call `sendCommand` where a new unit of work enters: an HTTP handler, a queue
consumer, a user action, a subscription message or an independently scheduled
job. Use `sendTo` and `sendParent` for messages inside the system; they join
the current operation automatically (see
[actor messages](actor-messages.md)).

Give operations stable, low-cardinality names such as `checkout.add_item`.
Never put order numbers, user IDs or URLs in the name; add a small, reviewed
set of attributes instead. The event itself is not modified: no trace fields
are added, and the same event object can be sent more than once.

## Typed events

The event parameter is typed from the target actor, so an event type or field
that `actor.send` would reject is a compile-time error here too. Actors typed
as `AnyActorRef` accept any event object. The check is type-only; validate
untrusted payloads yourself.

## Link or child

| `relationship`   | Trace shape                            | Use when                                         |
| ---------------- | -------------------------------------- | ------------------------------------------------ |
| `link` (default) | New trace, linked to the incoming span | The caller responds before the work finishes     |
| `child`          | Child of the incoming span             | The caller waits for the work as part of its own |

The incoming context is `parentContext`, or the active context when omitted.
An invalid incoming span context, such as a malformed propagated header, adds
no link.
The relationship only shapes the trace; it does not make the caller wait. See
[HTTP and message boundaries](../recipes/http-boundaries.md).

## What the operation covers

The operation includes the processing of the command's event, everything in
the same macrostep, immediate relays to other actors in the system, and every
traced Promise actor created while processing them, through its
[completion handoff](../reference/glossary.md#library-terms). It ends when no
counted event processing or work registration remains, so a command that
leaves the actor waiting for a person ends right away.

Work that starts later is not part of it: a timer firing, a callback actor's
later message or a subscription event. Give those their own command, or set a
[timer policy](scheduled-work.md) for XState timers.

## The `OperationTrace` handle

| Property      | Meaning                                                     |
| ------------- | ----------------------------------------------------------- |
| `operationId` | Number unique within this tracing runtime                   |
| `traceId`     | Trace ID of the operation span                              |
| `spanId`      | Span ID of the operation span                               |
| `finished`    | Resolves with `{ outcome, hadError }` when the work settled |

`finished` never rejects. [Outcomes](../reference/outcomes.md) defines each
`outcome` it can resolve with. An
operation can complete while the business failed, for example when an
`onError` transition leads to a failure state. Read the snapshot, as in the
example above, or use an application reply for the business result.

If `actor.send` throws synchronously, for example because another inspector
throws, the operation is closed as `failed` and the original error is rethrown,
so no handle is returned.

## Commands before `start()`

Commands sent before `actor.start()` to an actor whose snapshot is active wait
in XState's mailbox. If this runtime observes the actor, the command stays open
until the actor starts and processes it, and its span includes the waiting
time. Otherwise the command ends
[`unobserved`](../reference/outcomes.md#reasons) at once, although XState still
processes the event when the actor starts.

A target already known to be terminal finishes the command immediately as
[`target_terminal`](../reference/outcomes.md#reasons): its snapshot is done or
errored, for example after a failing initial `context`, or this runtime saw it
stop before it started. Stopping an actor before start leaves its snapshot
unchanged. If that snapshot is still active and this runtime doesn't observe
the actor, the command ends `unobserved` while XState refuses the event.

XState runs initialization first. Startup actions, relays and Promise work do
not belong to a queued command. Each queued command then owns only its own
delivery when it runs.

If startup fails, or the actor is stopped before it starts, queued commands
finish `cancelled` without inheriting the startup error. To trace startup work,
move it behind an explicit command sent after `start()`.
