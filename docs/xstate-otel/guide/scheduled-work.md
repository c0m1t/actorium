# Timers

XState timers (`after`, delayed `raise` and delayed `sendTo`) fire
independently of the operation that scheduled them, which may have ended or
may still be open. Without configuration they are not
traced. Setting `timerPolicy` installs a scheduler integration that
can start a new operation, linked to the origin, when a timer fires.

<<< @/snippets/timer-policy.ts

Here the `editor.edit` operation ends as soon as the edit is processed. When
the debounce timer fires, a new `editor.autosave` operation starts with a link
to the edit, and the save work becomes its child.

## Policies

| Policy                                    | When the timer fires                                                               |
| ----------------------------------------- | ---------------------------------------------------------------------------------- |
| `{ mode: 'untraced' }`                    | Delivered without an operation                                                     |
| `{ mode: 'new-linked-operation', name? }` | New operation linked to the origin; default name `actorium.xstate.timer_operation` |

The option takes a fixed policy or a callback that receives
`{ actor, actionType, event, delayMs, id }` for each timer. The decision is
made and copied when the timer is registered; later changes to the returned
object have no effect. A throwing callback or an invalid policy is reported
as a [diagnostic](../reference/configuration.md#diagnostics) and that timer is
untraced.

Only timers scheduled while a traced event is processed have an origin. A timer scheduled
during startup or untraced work fires untraced. A cancelled timer, or one
whose recipient is already terminal when it fires, creates no operation and
records nothing. Linked operations record the action, the delay and the
origin's operation ID as `timer.*` [attributes](../reference/attributes.md).

## Timers never hold an operation open

The origin operation finishes when its event processing and Promise work are
done, whatever timers are pending, and it keeps no reference to them. Use an
application reply or the actor's snapshot to wait for delayed business work.

## Clock requirements

Setting any policy, including `untraced`, requires a clock and scheduler the
integration can wrap: XState's stock clock or a mutable `SimulatedClock`.
Unsupported methods throw a `TypeError` from `createActor`, before the machine
starts. A timer that fires while an action advances a `SimulatedClock` still
starts its own linked operation, or none when untraced; it never joins the
operation being processed. Advancing between actor calls keeps tests easier
to read. [Scheduler internals](../explanation/scheduler.md#requirements) has
the exact contract for custom clocks.

XState's own cancellation rules apply unchanged: when two pending timers share
an ID, cancelling the ID reaches only the newer one. Use distinct IDs for
timers that can overlap.

## Application timers

`setTimeout`, job schedulers and other timers outside XState are not covered.
Start a command when they fire. To link it to the work that scheduled it,
capture only the span context:

<<< @/snippets/timer-bridge.ts

Do this instead of, not in addition to, a linked policy for the same timer.
