---
plan: fix-error-names-in-bundles
title: The core's error classes keep their names in a minified bundle
package: @open-tomato/service
level: patch
---

- errors: `AppError`, its subclasses and `CircuitOpenError` write out their class name, so `err.name` and a log line's `err.type` keep it in a minified bundle, as `next build` makes. Both were empty there. A subclass of your own keeps its name when it writes out a `static name`; the `err.name` of one left without a name is that of the class it extends
