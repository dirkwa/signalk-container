import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  ApiKeepalive,
  KEEPALIVE_EVENTS_FILTER,
  KEEPALIVE_RETRY_INITIAL_MS,
  KEEPALIVE_RETRY_MAX_MS,
  type ApiKeepaliveDeps,
} from "../apiKeepalive.js";
import containerManagerPlugin from "../index.js";
import { _setClientForTesting, type ContainerClient } from "../client.js";
import { _setDetectRuntimeForTesting } from "../runtime.js";
import { makeMockClient } from "./helpers/mockClient.js";
import type {
  ContainerManagerApi,
  ContainerRuntimeInfo,
  PluginConfig,
} from "../types.js";

interface FakeTimer {
  fn: () => void;
  delayMs: number;
  cleared: boolean;
  fired: boolean;
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Deps whose `open` hands out the next scripted outcome: a stream (held until
 * the test ends it), an Error (rejected), "throw" (thrown synchronously), or
 * "hang" (no response until the signal aborts it, as docker-modem rejects).
 */
function harness(outcomes: Array<"stream" | Error | "throw" | "hang">) {
  let now = 1_000_000;
  const timers: FakeTimer[] = [];
  const streams: PassThrough[] = [];
  const signals: AbortSignal[] = [];
  let opens = 0;
  const deps: ApiKeepaliveDeps = {
    open: (signal) => {
      const outcome = outcomes[opens] ?? "stream";
      opens += 1;
      signals.push(signal);
      if (outcome === "throw") throw new Error("not a function");
      if (outcome instanceof Error) return Promise.reject(outcome);
      if (outcome === "hang") {
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () =>
            reject(new Error("The operation was aborted")),
          );
        });
      }
      const stream = new PassThrough();
      streams.push(stream);
      return Promise.resolve(stream);
    },
    now: () => now,
    setTimer: (fn, delayMs) => {
      const timer: FakeTimer = { fn, delayMs, cleared: false, fired: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (handle) => {
      (handle as FakeTimer).cleared = true;
    },
    debug: () => {},
  };
  const pending = () => timers.filter((t) => !t.fired && !t.cleared);
  return {
    keepalive: new ApiKeepalive(deps),
    streams,
    signals,
    opens: () => opens,
    pending,
    advance: (ms: number) => {
      now += ms;
    },
    /** Fire the one pending reopen timer, advancing the clock by its delay. */
    async fire(): Promise<number> {
      const [next, ...rest] = pending();
      assert.ok(next, "expected a pending reopen");
      assert.equal(rest.length, 0, "expected exactly one pending reopen");
      now += next.delayMs;
      next.fired = true;
      next.fn();
      await settle();
      return next.delayMs;
    },
  };
}

describe("ApiKeepalive", () => {
  it("holds one stream open and schedules nothing while it stays open", async () => {
    const h = harness(["stream"]);
    h.keepalive.start();
    h.keepalive.start();
    await settle();
    assert.equal(h.opens(), 1);
    assert.equal(h.streams[0]?.destroyed, false);
    assert.equal(h.pending().length, 0);
  });

  it("reopens a stream that ended, waiting longer each time it fails again", async () => {
    const h = harness([
      "stream",
      new Error("connect ENOENT"),
      new Error("connect ENOENT"),
    ]);
    h.keepalive.start();
    await settle();
    h.streams[0]?.end();
    h.streams[0]?.resume();
    await settle();
    assert.equal(await h.fire(), KEEPALIVE_RETRY_INITIAL_MS);
    assert.equal(await h.fire(), KEEPALIVE_RETRY_INITIAL_MS * 2);
    assert.equal(await h.fire(), KEEPALIVE_RETRY_INITIAL_MS * 4);
    assert.equal(h.opens(), 4);
    assert.equal(h.streams[1]?.destroyed, false);
    assert.equal(h.pending().length, 0);
  });

  it("never waits longer than the ceiling", async () => {
    const failures = Array.from({ length: 10 }, () => new Error("refused"));
    const h = harness(failures);
    h.keepalive.start();
    await settle();
    let last = 0;
    for (let i = 0; i < failures.length; i++) last = await h.fire();
    assert.equal(last, KEEPALIVE_RETRY_MAX_MS);
  });

  it("starts the wait over once a stream stayed open long enough", async () => {
    const h = harness([new Error("refused"), new Error("refused"), "stream"]);
    h.keepalive.start();
    await settle();
    await h.fire();
    await h.fire();
    h.advance(KEEPALIVE_RETRY_MAX_MS);
    h.streams[0]?.destroy();
    await settle();
    assert.equal(await h.fire(), KEEPALIVE_RETRY_INITIAL_MS);
  });

  it("keeps backing off for a stream that drops as soon as it opens", async () => {
    const h = harness([new Error("refused"), "stream"]);
    h.keepalive.start();
    await settle();
    await h.fire();
    h.streams[0]?.destroy(new Error("socket hang up"));
    await settle();
    assert.equal(await h.fire(), KEEPALIVE_RETRY_INITIAL_MS * 2);
  });

  it("retries an open that throws instead of throwing from start()", async () => {
    const h = harness(["throw"]);
    assert.doesNotThrow(() => h.keepalive.start());
    await settle();
    assert.equal(await h.fire(), KEEPALIVE_RETRY_INITIAL_MS);
    assert.equal(h.streams.length, 1);
  });

  it("closes the stream on stop() and does not reopen it", async () => {
    const h = harness(["stream"]);
    h.keepalive.start();
    await settle();
    h.keepalive.stop();
    await settle();
    assert.equal(h.streams[0]?.destroyed, true);
    assert.equal(h.pending().length, 0);
  });

  it("cancels a pending reopen on stop()", async () => {
    const h = harness([new Error("refused")]);
    h.keepalive.start();
    await settle();
    assert.equal(h.pending().length, 1);
    h.keepalive.stop();
    assert.equal(h.pending().length, 0);
  });

  it("aborts an open still waiting for its response on stop()", async () => {
    const h = harness(["hang"]);
    h.keepalive.start();
    await settle();
    assert.equal(h.signals[0]?.aborted, false);
    h.keepalive.stop();
    await settle();
    assert.equal(h.signals[0]?.aborted, true);
    assert.equal(h.opens(), 1);
    assert.equal(h.pending().length, 0);
  });

  it("closes a stream that only opens after stop()", async () => {
    const h = harness(["stream"]);
    h.keepalive.start();
    h.keepalive.stop();
    await settle();
    assert.equal(h.streams[0]?.destroyed, true);
    assert.equal(h.pending().length, 0);
  });
});

describe("the plugin's API keepalive", () => {
  let dataDir = "";

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "skc-keepalive-"));
  });

  afterEach(() => {
    _setDetectRuntimeForTesting(null);
    _setClientForTesting(null);
    rmSync(dataDir, { recursive: true, force: true });
  });

  async function boot(
    runtime: ContainerRuntimeInfo["runtime"],
    events: Array<{ opts: unknown; stream: PassThrough }> = [],
    plugin = containerManagerPlugin({
      debug: () => {},
      error: () => {},
      setPluginStatus: () => {},
      setPluginError: () => {},
      getDataDirPath: () => dataDir,
      config: { configPath: dataDir },
    }),
  ) {
    const client = {
      ...makeMockClient(),
      getEvents: (opts?: unknown) => {
        const stream = new PassThrough();
        events.push({ opts, stream });
        return Promise.resolve(stream);
      },
    } as ContainerClient;
    _setClientForTesting(client);
    _setDetectRuntimeForTesting(() =>
      Promise.resolve({
        runtime,
        version: runtime === "podman" ? "5.4.2" : "29.0.0",
        isPodmanDockerShim: false,
        isRootless: true,
      }),
    );
    plugin.start({ disableUserNamespaceRemap: true } as PluginConfig);
    const api = (
      globalThis as { __signalk_containerManager?: ContainerManagerApi }
    ).__signalk_containerManager;
    if (!api) throw new Error("plugin did not expose containerManager API");
    await api.whenReady();
    await settle();
    return { plugin, events };
  }

  it("holds an events stream on podman until the plugin stops", async () => {
    const { plugin, events } = await boot("podman");
    assert.equal(events.length, 1);
    const opts = events[0]?.opts as
      { filters?: unknown; abortSignal?: AbortSignal } | undefined;
    assert.deepEqual(opts?.filters, KEEPALIVE_EVENTS_FILTER);
    assert.equal(events[0]?.stream.destroyed, false);
    if (plugin.stop) await plugin.stop();
    assert.equal(events[0]?.stream.destroyed, true);
    assert.equal(opts?.abortSignal?.aborted, true);
  });

  it("opens no stream on docker, whose daemon does not idle out", async () => {
    const { plugin, events } = await boot("docker");
    assert.equal(events.length, 0);
    if (plugin.stop) await plugin.stop();
  });

  it("closes the previous stream when started again without a stop", async () => {
    const { plugin, events } = await boot("podman");
    await boot("docker", events, plugin);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.stream.destroyed, true);
    if (plugin.stop) await plugin.stop();
  });
});
