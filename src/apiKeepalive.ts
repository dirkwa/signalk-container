/**
 * Keep a socket-activated Podman API service running while the plugin runs.
 *
 * `podman system service`, as the `podman.socket` unit starts it on every
 * systemd host (rootless and rootful alike), exits once no request has been
 * active for its idle timeout: 5 s unless the unit passes `--time`. The plugin
 * polls the socket every minute (container health, restart counts, the
 * healthcheck fallback), so the service is started again by the next poll and
 * exits again a few seconds later, several times a minute. Each start costs
 * the host about a second of CPU. Each exit makes systemd log one warning per
 * process the service leaves running, which is every container's port
 * forwarder and monitor process started through the API, and each start logs
 * all of them again as "left-over". On a host with a handful of containers
 * that is tens of thousands of journal lines a day.
 *
 * Podman counts a request as active until its response has ended, so one open
 * events stream keeps the service up. The stream asks for a label no event
 * carries, so it delivers nothing. If it ends (the service was restarted or
 * upgraded), it is opened again after a delay.
 */

/**
 * The events filter: a label no container, image or volume carries, so the
 * stream stays silent. Only the open response matters.
 */
export const KEEPALIVE_EVENTS_FILTER = {
  label: ["signalk-container.api-keepalive"],
};

/** First wait before opening the stream again after it ended or failed. */
export const KEEPALIVE_RETRY_INITIAL_MS = 5_000;

/**
 * Ceiling on that wait. Also how long a stream must have stayed open for the
 * wait to start over from {@link KEEPALIVE_RETRY_INITIAL_MS}: a service that
 * accepts the stream and drops it at once must not be redialled every 5 s.
 */
export const KEEPALIVE_RETRY_MAX_MS = 60_000;

/** The response stream, as dockerode's `getEvents()` resolves it. */
export interface KeepaliveStream {
  on(event: "data", listener: (chunk: unknown) => void): unknown;
  once(event: "end" | "close", listener: () => void): unknown;
  once(event: "error", listener: (err: Error) => void): unknown;
  /** Present on the IncomingMessage dockerode resolves; not in its typing. */
  destroy?(): unknown;
}

export interface ApiKeepaliveDeps {
  /**
   * Open the events stream; resolves once the response headers arrived.
   * `signal` aborts when the keepalive stops, so a request still waiting for
   * its response does not outlive it.
   */
  open: (signal: AbortSignal) => Promise<KeepaliveStream>;
  now: () => number;
  setTimer: (fn: () => void, delayMs: number) => unknown;
  clearTimer: (handle: unknown) => void;
  debug: (msg: string) => void;
}

/**
 * One events stream held open from `start()` to `stop()`, reopened whenever
 * it ends. Opening twice is a no-op, and a stream that opens after `stop()`
 * is closed at once.
 */
export class ApiKeepalive {
  /**
   * Set while running. Aborted by stop(): that cancels an open still in
   * flight, and tells a result arriving later that it is stale.
   */
  private controller: AbortController | null = null;
  private stream: KeepaliveStream | null = null;
  private timer: unknown = null;
  private retryMs = KEEPALIVE_RETRY_INITIAL_MS;

  constructor(private readonly deps: ApiKeepaliveDeps) {}

  start(): void {
    if (this.controller) return;
    this.controller = new AbortController();
    this.retryMs = KEEPALIVE_RETRY_INITIAL_MS;
    this.open(this.controller.signal);
  }

  stop(): void {
    if (!this.controller) return;
    this.controller.abort();
    this.controller = null;
    if (this.timer !== null) {
      this.deps.clearTimer(this.timer);
      this.timer = null;
    }
    const stream = this.stream;
    this.stream = null;
    stream?.destroy?.();
  }

  private open(signal: AbortSignal): void {
    // Through a promise, so an open that throws is retried like one that
    // rejects rather than escaping into the caller of start().
    Promise.resolve()
      .then(() => this.deps.open(signal))
      .then(
        (stream) => {
          if (signal.aborted) {
            stream.destroy?.();
            return;
          }
          this.held(stream, signal);
        },
        (err: unknown) => {
          if (signal.aborted) return;
          this.deps.debug(
            `[api-keepalive] opening the events stream failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          this.reopenLater(signal);
        },
      );
  }

  private held(stream: KeepaliveStream, signal: AbortSignal): void {
    this.stream = stream;
    const openedAt = this.deps.now();
    // A paused stream would stop reading once the buffer filled; the filter
    // matches nothing, but a runtime that ignores it must not stall it.
    stream.on("data", () => {});
    let gone = false;
    const onGone = (reason: string) => {
      if (gone) return;
      gone = true;
      if (this.stream !== stream) return;
      this.stream = null;
      if (this.deps.now() - openedAt >= KEEPALIVE_RETRY_MAX_MS) {
        this.retryMs = KEEPALIVE_RETRY_INITIAL_MS;
      }
      this.deps.debug(`[api-keepalive] events stream ${reason}`);
      this.reopenLater(signal);
    };
    stream.once("end", () => onGone("ended"));
    stream.once("close", () => onGone("closed"));
    stream.once("error", (err) => onGone(`failed: ${err.message}`));
  }

  private reopenLater(signal: AbortSignal): void {
    if (signal.aborted) return;
    const delay = this.retryMs;
    this.retryMs = Math.min(this.retryMs * 2, KEEPALIVE_RETRY_MAX_MS);
    this.timer = this.deps.setTimer(() => {
      this.timer = null;
      if (!signal.aborted) this.open(signal);
    }, delay);
  }
}
