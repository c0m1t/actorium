# Changelog

## [0.3.0](https://github.com/c0m1t/actorium/compare/xstate-otel-v0.2.1...xstate-otel-v0.3.0) (2026-12-05)


### ⚠ BREAKING CHANGES

* require XState 5.33.3 or later ([#39](https://github.com/c0m1t/actorium/issues/39))

### Bug Fixes

* end a failed target's operations without waiting for orphaned work ([#41](https://github.com/c0m1t/actorium/issues/41)) ([7f67b4d](https://github.com/c0m1t/actorium/commit/7f67b4d787523039e5cf9806cc59fa44263f47b1))
* require XState 5.33.3 or later ([#39](https://github.com/c0m1t/actorium/issues/39)) ([eb7c7a4](https://github.com/c0m1t/actorium/commit/eb7c7a4a8034244ca1a3c576db89ad4632e72be9))

## [0.2.1](https://github.com/c0m1t/actorium/compare/xstate-otel-v0.2.0...xstate-otel-v0.2.1) (2026-12-05)


### Features

* export named argument types for attribute callbacks ([#23](https://github.com/c0m1t/actorium/issues/23)) ([d145a3b](https://github.com/c0m1t/actorium/commit/d145a3b9eebaa6afb127073cc731830c90d805fe))


### Bug Fixes

* drop mirrored mailbox entries XState never delivered ([#33](https://github.com/c0m1t/actorium/issues/33)) ([d4937cb](https://github.com/c0m1t/actorium/commit/d4937cb22e1d0e9056f14bef4113d049e1480e41))
* ignore invalid parent span contexts ([#29](https://github.com/c0m1t/actorium/issues/29)) ([595e4cf](https://github.com/c0m1t/actorium/commit/595e4cf7879c6cc1e653d128f953cb4e3b42913b))
* keep native timing for synchronous throws in fromPromise ([#26](https://github.com/c0m1t/actorium/issues/26)) ([9aa9fc7](https://github.com/c0m1t/actorium/commit/9aa9fc7c99c6438e3dbd2f9415e93ded92100171))
* keep span processor failures out of business execution ([#28](https://github.com/c0m1t/actorium/issues/28)) ([f0b7e57](https://github.com/c0m1t/actorium/commit/f0b7e57ffa80a544abb1c1b21f06c649cb173fbe))
* let XState reject non-object command events ([#27](https://github.com/c0m1t/actorium/issues/27)) ([3aea4e3](https://github.com/c0m1t/actorium/commit/3aea4e3c00984e38e2800a3fbc844a98e9ab735c))
* match delayed timers by raw id and delay ([#30](https://github.com/c0m1t/actorium/issues/30)) ([dbcace6](https://github.com/c0m1t/actorium/commit/dbcace6db899b848cb064421032262e6bb16b9b4))
* settle traced Promise work in the same microtask as untraced work ([#32](https://github.com/c0m1t/actorium/issues/32)) ([f3c7042](https://github.com/c0m1t/actorium/commit/f3c704259bfeaef2aa4bd26eb6315693ebac09e2))

## [0.2.0](https://github.com/c0m1t/actorium/compare/xstate-otel-v0.1.0...xstate-otel-v0.2.0) (2026-11-21)


### ⚠ BREAKING CHANGES

* public API, telemetry and name-map renames:
    - `CommandOutcome` → `OperationOutcome`
    - `CommandResult` → `OperationResult`
    - `CommandTrace` → `OperationTrace`
    - `settle()` → `waitForBookkeeping()`
    - `onTelemetryError` → `onDiagnostic`
    - `attributeNamespace` → `telemetryNamespace`
    - `DEFAULT_ATTRIBUTE_NAMESPACE` → `DEFAULT_TELEMETRY_NAMESPACE`
    - `getAttributeKeys()` → `getTelemetryNames()`
    - `AttributeKeys` → `TelemetryNames`
    - `scheduledWorkPolicy` → `timerPolicy`
    - `ScheduledWorkPolicy` → `TimerPolicy`
    - `ScheduledWorkPolicyArgs` → `TimerPolicyArgs`
    - diagnostic phase `scheduledWorkPolicy` → `timerPolicy`
    - `TelemetryNames` property `commandEvent` → `operationEventType`
    - `TelemetryNames` property `scheduledAction` → `timerAction`
    - `TelemetryNames` property `scheduledDelayMs` → `timerDelayMs`
    - `TelemetryNames` property `scheduledOriginOperationId` → `timerOriginOperationId`
    - `TelemetryNames` property `scheduledSpan` → `timerOperationSpan`
    - attribute `command.event` → `operation.event_type`
    - attribute `scheduled.action` → `timer.action`
    - attribute `scheduled.delay_ms` → `timer.delay_ms`
    - attribute `scheduled.origin_operation_id` → `timer.origin_operation_id`
    - default timer span name `scheduled` → `timer_operation`
* `CommandOutcome` drops `dropped`; the name-map properties `operationDroppedDeliveryCount` and `deliveryDroppedEvent` are replaced.

### refactor

* align public and internal terminology ([#16](https://github.com/c0m1t/actorium/issues/16)) ([315e8f1](https://github.com/c0m1t/actorium/commit/315e8f14d2b260e3e58561b41546277e3600169c))


### Bug Fixes

* match nested same-event commands to the innermost send ([#9](https://github.com/c0m1t/actorium/issues/9)) ([98eb630](https://github.com/c0m1t/actorium/commit/98eb63045186372f560ef42228b96a5616c3ed7e))
* send commands natively and split the dropped outcome ([#8](https://github.com/c0m1t/actorium/issues/8)) ([725c52c](https://github.com/c0m1t/actorium/commit/725c52cdedf95b60437513619e528f923b944bd4))

## 0.1.0 (2026-11-18)


### Features

* initial release ([7244794](https://github.com/c0m1t/actorium/commit/72447942af043da49f1aa687e23d6e17f6fe18c0))
