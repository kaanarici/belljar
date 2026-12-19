// SPDX-License-Identifier: Apache-2.0
/**
 * Architecture-agnostic Bun/Node preload script that injects a constant clock offset
 * (`ARCH_SUITE_CLOCK_SKEW_MS`) into `Date.now()` and zero-arg `new Date()` inside a child process.
 */
const raw = process.env.ARCH_SUITE_CLOCK_SKEW_MS;
const skewMs = raw ? Number.parseInt(raw, 10) : 0;

if (Number.isFinite(skewMs) && skewMs !== 0) {
  const OriginalDate = globalThis.Date;
  const origNow = OriginalDate.now.bind(OriginalDate);

  const SkewedDate = new Proxy(OriginalDate, {
    construct(target, argArray, newTarget) {
      if (argArray.length === 0) {
        return Reflect.construct(target, [origNow() + skewMs], newTarget);
      }
      return Reflect.construct(target, argArray, newTarget);
    },
    apply(_target, _thisArg, _argArray) {
      return new OriginalDate(origNow() + skewMs).toString();
    },
    get(target, prop, receiver) {
      if (prop === "now") {
        return () => origNow() + skewMs;
      }
      return Reflect.get(target, prop, receiver);
    },
  });

  globalThis.Date = SkewedDate;
}
