/**
 * dockerode client: socket selection, the shared singleton, and the `safe()`
 * error-normalizing wrapper. Every runtime call in the plugin goes through the
 * `ContainerClient` returned by `getClient()`.
 *
 * Why a unix socket and not the podman/docker CLI: the plugin runs inside the
 * Signal K server container, where the host runtime socket is bind-mounted
 * (`/var/run/docker.sock` in the universal-installer topology). Talking the
 * Docker API directly over that socket removes the need for any runtime CLI
 * binary in the Signal K base image, and removes the whole class of
 * podman-docker-shim flag-validation workarounds the CLI path needed — the API
 * accepts podman-specific create fields (e.g. `HostConfig.UsernsMode:
 * "keep-id"`) with no client-side validation.
 *
 * Adapted from signalk-updater-server/src/podman/client.ts (the proven dockerode
 * wrapper shared across the engine containers).
 */
import Docker from "dockerode";
import { stat } from "node:fs/promises";
import { PassThrough } from "node:stream";
import {
  categorizeError,
  messageWithRaw,
  type CategorizedError,
} from "./errors.js";

/**
 * The dockerode surface the plugin actually uses. Production passes the real
 * `Docker` instance; tests pass a hand-rolled mock implementing only the
 * methods in play. This is the injection seam that replaced the CLI-era
 * `ExecFn` stub: instead of feeding canned `{stdout, exitCode}` strings, tests
 * stub typed dockerode methods and assert object-field access.
 */
export interface ContainerClient {
  getContainer(id: string): Docker.Container;
  getImage(name: string): Docker.Image;
  getNetwork(id: string): Docker.Network;
  createContainer(
    opts: Docker.ContainerCreateOptions,
  ): Promise<Docker.Container>;
  createNetwork(opts: Docker.NetworkCreateOptions): Promise<Docker.Network>;
  listContainers(
    opts?: Docker.ContainerListOptions,
  ): Promise<Docker.ContainerInfo[]>;
  listImages(opts?: Docker.ListImagesOptions): Promise<Docker.ImageInfo[]>;
  pull(repoTag: string, opts?: object): Promise<NodeJS.ReadableStream>;
  pruneImages(opts?: object): Promise<Docker.PruneImagesInfo>;
  version(): Promise<Docker.DockerVersion>;
  info(opts?: { abortSignal?: AbortSignal }): Promise<unknown>;
  /** The live event stream; `ApiKeepalive` holds one open on podman. */
  getEvents(opts?: {
    filters?: Record<string, string[]>;
    abortSignal?: AbortSignal;
  }): Promise<NodeJS.ReadableStream>;
  /** docker-modem; typed `any` upstream. Used for followProgress + demuxStream. */
  modem: {
    followProgress(
      stream: NodeJS.ReadableStream,
      onFinished: (error: Error | null, result: unknown[]) => void,
      onProgress?: (obj: unknown) => void,
    ): void;
    demuxStream(
      stream: NodeJS.ReadableStream,
      stdout: NodeJS.WritableStream,
      stderr: NodeJS.WritableStream,
    ): void;
    /**
     * Raw request against the daemon socket. Optional because test mocks
     * usually don't provide it; `libpodInfo` degrades to `null` then.
     */
    dial?(
      options: {
        path: string;
        method: string;
        statusCodes: Record<number, boolean | string>;
        abortSignal?: AbortSignal;
      },
      callback: (err: Error | null, data: unknown) => void,
    ): void;
  };
}

/** `host.networkBackendInfo` slice of Podman's libpod `/info` payload. */
export interface LibpodNetworkBackendInfo {
  /** "netavark" on Podman >= 4; "cni" on older installs. */
  backend?: string;
  /** DNS helper netavark resolved (aardvark-dns). Empty object when the binary is missing. */
  dns?: { version?: string; package?: string; path?: string };
}

/**
 * Podman's native info endpoint. The version prefix is required —
 * unversioned libpod paths 404 — and podman accepts any client version
 * here. Shared by both probes so the two cannot drift apart.
 */
const LIBPOD_INFO_PATH = "/v4.0.0/libpod/info";

/**
 * How long `libpodRootless` waits for `/libpod/info` before treating the
 * answer as unknown. Well above the ~4 s a busy Raspberry Pi's podman takes,
 * and short enough that a daemon that accepts the connection and never
 * answers cannot hold detection indefinitely.
 */
const LIBPOD_INFO_TIMEOUT_MS = 10_000;

/** One `container_id`/`host_id`/`size` triple from podman's `/info`. */
export interface LibpodIdMapEntry {
  container_id?: number;
  host_id?: number;
  size?: number;
}

interface LibpodInfo {
  host?: {
    networkBackendInfo?: LibpodNetworkBackendInfo;
    idMappings?: {
      uidmap?: LibpodIdMapEntry[] | null;
      gidmap?: LibpodIdMapEntry[] | null;
    };
    security?: { rootless?: boolean };
  };
}

/**
 * Podman's native `/libpod/info` — the docker-compat `/info` the rest of the
 * plugin uses does NOT expose `networkBackendInfo`, so host-side network
 * facts (which DNS helper netavark resolved, if any) are only visible here.
 * Returns `null` on Docker, on any request failure, and when the modem
 * can't dial (test mocks).
 */
export function libpodNetworkBackendInfo(
  client: ContainerClient,
): Promise<LibpodNetworkBackendInfo | null> {
  return new Promise((resolve) => {
    const dial = client.modem.dial?.bind(client.modem);
    if (!dial) {
      resolve(null);
      return;
    }
    try {
      dial(
        {
          path: LIBPOD_INFO_PATH,
          method: "GET",
          statusCodes: { 200: true, 500: "server error" },
        },
        (err, data) => {
          // The callback fires asynchronously — a throw here would escape
          // the surrounding try and leave the promise pending forever, so
          // the daemon payload is shape-checked instead of dereferenced.
          if (err || typeof data !== "object" || data === null) {
            resolve(null);
            return;
          }
          resolve((data as LibpodInfo).host?.networkBackendInfo ?? null);
        },
      );
    } catch {
      resolve(null);
    }
  });
}

/**
 * The slice of a client this function needs: it only dials. Narrowing the
 * parameter keeps a test double honest — it can supply exactly this rather
 * than casting a stub through `unknown` to the full `ContainerClient`.
 */
export type DialOnlyClient = { modem: Pick<ContainerClient["modem"], "dial"> };

/**
 * The slice needed to inspect one container — `getContainer().inspect()` and
 * nothing else. Same reasoning as `DialOnlyClient`: a test double supplies
 * exactly this rather than casting a stub to the full client, so a change to
 * `ContainerClient` cannot hide behind the cast.
 */
export type InspectOnlyClient = {
  getContainer(id: string): { inspect(): Promise<unknown> };
};

/**
 * Run a container's own `HEALTHCHECK` once, via Podman's native
 * `/libpod/.../healthcheck` endpoint, and return the resulting status
 * (`healthy` / `unhealthy` / `starting`) — or `null` when the call cannot be
 * made or the daemon answers with something unexpected.
 *
 * Docker has no equivalent endpoint and schedules its own healthchecks
 * regardless, so this is podman-only by construction: on Docker the dial
 * 404s and the caller gets `null`.
 *
 * Used where nothing else will run the check. Podman schedules healthchecks
 * as systemd transient timers, so on a host with no user systemd session it
 * creates the container, silently skips the timer, and leaves the container
 * reporting `starting` forever.
 */
/**
 * Inspect a container for the scheduling decision, returning `null` on any
 * failure rather than throwing — a detached scheduling probe must not be able
 * to reject into nothing.
 */
export async function inspectForHealthSchedule(
  client: InspectOnlyClient,
  containerName: string,
): Promise<Record<string, unknown> | null> {
  try {
    const info = await safeInspect(() =>
      client.getContainer(containerName).inspect(),
    );
    return (info as Record<string, unknown> | null) ?? null;
  } catch {
    // safeInspect only swallows 404s; anything else (daemon gone, socket
    // refused) would otherwise escape into a floating promise.
    return null;
  }
}

export function libpodRunHealthcheck(
  client: DialOnlyClient,
  containerName: string,
): Promise<string | null> {
  return new Promise((resolve) => {
    const dial = client.modem.dial?.bind(client.modem);
    if (!dial) {
      resolve(null);
      return;
    }
    try {
      dial(
        {
          path: `/v4.0.0/libpod/containers/${encodeURIComponent(
            containerName,
          )}/healthcheck`,
          method: "GET",
          statusCodes: {
            200: true,
            404: "no such container",
            500: "server error",
          },
        },
        (err, data) => {
          // Async callback: a throw here would escape the surrounding try
          // and leave the promise pending, so the payload is shape-checked.
          if (err || typeof data !== "object" || data === null) {
            resolve(null);
            return;
          }
          const status = (data as { Status?: unknown }).Status;
          resolve(typeof status === "string" ? status : null);
        },
      );
    } catch {
      resolve(null);
    }
  });
}

/**
 * Total width of the subordinate entries in one mapping table, or `null`
 * when the table is absent or contributes nothing usable.
 *
 * The identity entry maps the caller's own id and is not part of the
 * subordinate block. Sizes must be positive safe integers: podman parses
 * `size` as a uint and rejects `size=1.5` outright, and a negative would
 * shrink the total below what the account actually has.
 */
function subordinateWidth(map: LibpodIdMapEntry[] | null | undefined) {
  if (!Array.isArray(map)) return null;
  const total = map
    .filter((e) => (e?.container_id ?? 0) !== 0)
    .reduce((n, e) => {
      const size = e?.size;
      return typeof size === "number" && Number.isSafeInteger(size) && size > 0
        ? n + size
        : n;
    }, 0);
  return total > 0 ? total : null;
}

/**
 * Subordinate ID range podman has for the calling user, from its own
 * `/info` — the sum of every mapping entry beyond the identity one.
 *
 * `--userns=keep-id:uid=N` asks for a 65536-wide subordinate block. Where
 * the account's `/etc/subuid` allocation is narrower, podman clamps the
 * length, and at the limit clamps it to zero — which the kernel rejects
 * with `writing file /proc/<pid>/gid_map: Invalid argument`. Reading the
 * real width lets the caller bound the request to what exists.
 *
 * Asked of podman rather than read from `/etc/subuid` because the plugin
 * usually runs inside a container, where that file is absent while the
 * socket still answers. Returns `null` on Docker, on any failure, and when
 * the modem cannot dial.
 */
export function libpodSubordinateUidCount(
  client: Pick<ContainerClient, "modem">,
): Promise<number | null> {
  return new Promise((resolve) => {
    const dial = client.modem.dial?.bind(client.modem);
    if (!dial) {
      resolve(null);
      return;
    }
    try {
      dial(
        {
          path: LIBPOD_INFO_PATH,
          method: "GET",
          statusCodes: { 200: true, 500: "server error" },
        },
        (err, data) => {
          if (err || typeof data !== "object" || data === null) {
            resolve(null);
            return;
          }
          const maps = (data as LibpodInfo).host?.idMappings;
          const uid = subordinateWidth(maps?.uidmap);
          const gid = subordinateWidth(maps?.gidmap);
          // One `size` governs both the uid and gid mappings, so the usable
          // width is the smaller of the two — asking for the uid width when
          // fewer gids exist reproduces the very failure this bounds.
          // Unknown on either side means no safe bound at all.
          resolve(uid === null || gid === null ? null : Math.min(uid, gid));
        },
      );
    } catch {
      resolve(null);
    }
  });
}

/**
 * Whether podman runs rootless, from its native `/libpod/info`
 * (`host.security.rootless`). A second source for when the docker-compat
 * `/info` cannot be read, because every container's user mapping depends on
 * this answer. `null` on Docker, on any request failure, and when the modem
 * can't dial.
 */
export function libpodRootless(
  client: DialOnlyClient,
  timeoutMs: number = LIBPOD_INFO_TIMEOUT_MS,
): Promise<boolean | null> {
  const dial = client.modem.dial?.bind(client.modem);
  if (!dial) return Promise.resolve(null);
  return withDeadline(
    timeoutMs,
    (abortSignal) =>
      new Promise<unknown>((resolve, reject) => {
        dial(
          {
            path: LIBPOD_INFO_PATH,
            method: "GET",
            statusCodes: { 200: true, 500: "server error" },
            abortSignal,
          },
          (err, data) => (err ? reject(err) : resolve(data)),
        );
      }),
  ).then(
    (data) => {
      if (typeof data !== "object" || data === null) return null;
      const rootless = (data as LibpodInfo).host?.security?.rootless;
      return typeof rootless === "boolean" ? rootless : null;
    },
    () => null,
  );
}

/**
 * Run a daemon request that takes an `AbortSignal`, aborting it once
 * `timeoutMs` passes. The returned promise rejects at the deadline even if
 * the request ignores the abort, so a daemon that accepts a call and never
 * answers neither holds the caller nor keeps the request open.
 */
export function withDeadline<T>(
  timeoutMs: number,
  request: (abortSignal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`no answer within ${timeoutMs} ms`));
    }, timeoutMs);
    const settle = (): void => clearTimeout(timer);
    let pending: Promise<T>;
    try {
      pending = request(controller.signal);
    } catch (err) {
      settle();
      reject(err);
      return;
    }
    pending.then(
      (value) => {
        settle();
        resolve(value);
      },
      (err: unknown) => {
        settle();
        reject(err);
      },
    );
  });
}

/** Runtime the caller prefers when more than one socket is reachable. */
export type SocketPreference = "auto" | "podman" | "docker";

/**
 * Socket candidates, in priority order, plus whether the operator pinned an
 * explicit endpoint. When `DOCKER_HOST`/`CONTAINER_HOST` is set we honour ONLY
 * that endpoint (`explicit: true`) and never fall back to the default sockets —
 * silently probing a different daemon than the operator selected would manage
 * the wrong runtime. A non-unix endpoint throws here: only unix sockets are
 * supported.
 *
 * Otherwise `preference` biases the conventional-path order so a host with BOTH
 * a podman and a docker socket reachable still honours `PluginConfig.runtime`:
 * "podman" tries the podman sockets first, "docker" the docker sockets first,
 * "auto" keeps the historical podman-first order. `/var/run/docker.sock` is the
 * universal-installer bind-mount target.
 */
/**
 * An explicitly configured endpoint that is wrong in a way no amount of
 * waiting fixes: a scheme we do not speak, or a path that exists and is not a
 * socket. Distinguished from an endpoint that is merely unreachable, because
 * detection retries the latter and must not spin forever on the former.
 */
export class EndpointConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EndpointConfigError";
  }
}

function socketCandidates(preference: SocketPreference = "auto"): {
  candidates: string[];
  explicit: boolean;
} {
  const envEndpoint = process.env.DOCKER_HOST ?? process.env.CONTAINER_HOST;
  if (envEndpoint) {
    if (!envEndpoint.startsWith("unix://") && !envEndpoint.startsWith("/")) {
      throw new EndpointConfigError(
        `Unsupported container socket endpoint '${envEndpoint}'; only unix sockets (unix://… or an absolute path) are supported`,
      );
    }
    const path = envEndpoint.startsWith("unix://")
      ? envEndpoint.slice("unix://".length)
      : envEndpoint;
    return { candidates: [path], explicit: true };
  }
  const uid = process.getuid?.() ?? 1000;
  const podmanPaths = [
    `/run/user/${uid}/podman/podman.sock`,
    "/run/podman/podman.sock",
  ];
  const dockerPaths = ["/var/run/docker.sock", "/run/docker.sock"];
  const candidates =
    preference === "docker"
      ? [...dockerPaths, ...podmanPaths]
      : [...podmanPaths, ...dockerPaths];
  return { candidates, explicit: false };
}

/**
 * True when a thrown socket error is a permission denial on the socket file
 * (EACCES/EPERM) rather than the socket being absent or the daemon being down.
 * The socket exists and is bind-mounted, but its owner/group ACL refuses this
 * uid — the classic Docker case where the container user isn't in the host
 * `docker` group. We surface this distinctly so detection can report it as a
 * permission problem instead of a generic "no runtime".
 */
function isPermissionError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (code === "EACCES" || code === "EPERM") return true;
  const message = err instanceof Error ? err.message : String(err);
  return /\b(EACCES|EPERM|permission denied)\b/i.test(message);
}

/**
 * Find the first socket path that exists AND answers `version()`. Existence
 * alone isn't enough — a stale socket file or one our uid can't read must be
 * skipped so detection falls through to the next candidate. When an explicit
 * endpoint was configured there is no next candidate to fall through to, so a
 * failure to reach it propagates rather than being swallowed.
 *
 * One existing-but-refused socket is remembered: if no candidate answers but a
 * socket DID exist and rejected us with a permission error, we return that
 * client anyway. Returning `null` there would make the doctor report the
 * generic "no container runtime found" — but the socket is plainly present and
 * the real problem is an ACL the operator can fix with `group_add`. Returning
 * the client lets the doctor's daemon probe re-hit the EACCES, classify it as
 * `permission`, and surface the `permission-denied` remediation. A genuinely
 * absent socket (ENOENT) is NOT remembered, so it still falls through to
 * `no-runtime`.
 *
 * That fallback is only sound when the refused socket outranks every candidate
 * that merely wasn't there yet. A rootless host at boot inverts it: the
 * preferred `/run/user/<uid>/podman/podman.sock` is socket-activated and does
 * not exist until the user manager has started it, while the rootful
 * `/run/podman/podman.sock` sits behind a `0700 root:root` directory whose
 * `stat` raises EACCES for any other user. Remembering the rootful denial and
 * returning it would pin the plugin to a socket it can never use — and
 * `resolveClient` caches that for the process lifetime. So a denial is only
 * returned when no HIGHER-priority candidate was absent; otherwise the absent
 * preferred socket is the better answer and `null` lets the caller retry.
 */
async function pickSocket(
  preference: SocketPreference = "auto",
  override?: { candidates: string[]; explicit: boolean },
): Promise<{
  socketPath: string;
  client: Docker;
} | null> {
  const { candidates, explicit } = override ?? socketCandidates(preference);
  let permissionDenied: { socketPath: string; client: Docker } | null = null;
  // Set when a candidate ranked above the denial simply was not there yet.
  // Deliberately narrower than "was skipped": a stale plain file, an
  // unreadable parent, or a socket whose daemon is dead are all conditions
  // the denial's remediation still outranks, and suppressing it for those
  // would trade a fixable `group_add` message for an endless no-runtime poll.
  let outrankedByAbsent = false;
  for (const socketPath of candidates) {
    try {
      const s = await stat(socketPath);
      if (!s.isSocket()) {
        if (explicit) {
          throw new EndpointConfigError(
            `Configured endpoint '${socketPath}' is not a socket`,
          );
        }
        continue;
      }
    } catch (err) {
      if (explicit) throw err;
      // `stat` can itself EACCES when a parent dir is unsearchable — treat
      // that the same as a refused connect so the operator still gets the
      // permission remediation rather than "no runtime".
      if (!permissionDenied && isPermissionError(err)) {
        permissionDenied = { socketPath, client: new Docker({ socketPath }) };
      } else if (
        !permissionDenied &&
        (err as NodeJS.ErrnoException | null)?.code === "ENOENT"
      ) {
        outrankedByAbsent = true;
      }
      continue;
    }
    const client = new Docker({ socketPath });
    try {
      await client.version();
      return { socketPath, client };
    } catch (err) {
      // An explicit endpoint must fail closed — don't silently probe a
      // different daemon than the operator selected.
      if (explicit) throw err;
      // Socket exists but rejected us on a permission ACL: remember the first
      // such candidate so we can fall back to it if nothing else answers.
      if (!permissionDenied && isPermissionError(err)) {
        permissionDenied = { socketPath, client };
      }
      // Otherwise: socket exists but doesn't answer the API (wrong uid, dead
      // daemon) — try the next candidate.
    }
  }
  return outrankedByAbsent ? null : permissionDenied;
}

export interface ResolvedClient {
  /**
   * The resolved dockerode client, typed as the narrow `ContainerClient`
   * surface the plugin uses (a real `Docker` instance satisfies it). Consumers
   * get a usable client with no `as` cast.
   */
  client: ContainerClient;
  socketPath: string;
}

let cached: ResolvedClient | null = null;

/**
 * Resolve (once) and cache the dockerode client + its socket path. Returns
 * `null` when no socket answers — the caller surfaces this as "no container
 * runtime" via the doctor. Re-resolves after `resetClient()`.
 *
 * An explicitly configured endpoint fails closed inside `pickSocket` so we
 * never silently manage a daemon the operator did not select. That throw is
 * translated here: an endpoint that is simply not answering yet is a
 * transient condition and reported as `null`, the same as any other socket
 * that did not respond, so detection retries it rather than giving up until
 * the next restart. `EndpointConfigError` — a scheme we do not speak, or a
 * path that is not a socket — is an operator mistake that retrying cannot
 * fix, so it still propagates.
 */
export async function resolveClient(
  preference: SocketPreference = "auto",
): Promise<ResolvedClient | null> {
  if (cached) return cached;
  let picked: Awaited<ReturnType<typeof pickSocket>>;
  try {
    picked = await pickSocket(preference);
  } catch (err) {
    if (err instanceof EndpointConfigError) throw err;
    return null;
  }
  if (!picked) return null;
  cached = { client: picked.client, socketPath: picked.socketPath };
  return cached;
}

/**
 * The shared client for code paths that have already resolved a runtime (every
 * consumer call after `detectRuntime` succeeded). Throws if called before
 * resolution — that's a programming error, not a runtime condition.
 */
export function getClient(): ContainerClient {
  if (!cached) {
    throw new Error(
      "getClient() called before resolveClient(); runtime not detected yet",
    );
  }
  return cached.client;
}

/** Path of the resolved socket, for doctor/diagnostic display. */
export function getSocketPath(): string | undefined {
  return cached?.socketPath;
}

/**
 * Drop the cached client. Called from `plugin.stop()` so a stop/start cycle
 * re-probes the socket, and from tests to reset between cases.
 */
export function resetClient(): void {
  cached = null;
}

/**
 * Test-only: install a specific client + socket path as the resolved singleton,
 * bypassing socket probing. Pass `null` to clear.
 */
export function _setClientForTesting(
  client: ContainerClient | null,
  socketPath = "/test/docker.sock",
): void {
  cached = client ? { client: client as unknown as Docker, socketPath } : null;
}

/**
 * Test-only: drive `pickSocket` against an explicit candidate list instead of
 * the hardcoded conventional paths, so the existing-but-refused fallback can be
 * exercised with a real (chmod-restricted) unix socket. Returns the resolved
 * socket path or `null`; the client is irrelevant to the fallback assertion.
 */
export async function _pickSocketForTesting(
  candidates: string[],
): Promise<string | null> {
  const picked = await pickSocket("auto", { candidates, explicit: false });
  return picked?.socketPath ?? null;
}

/**
 * Run a dockerode op and normalize any throw into a categorized error. The one
 * place the `{stdout, stderr, exitCode}` CLI contract is replaced: callers
 * branch on `result.ok` instead of inspecting an exit code.
 */
export async function safe<T>(
  op: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: CategorizedError }> {
  try {
    return { ok: true, value: await op() };
  } catch (err) {
    return { ok: false, error: categorizeError(err) };
  }
}

/**
 * `inspect`-style convenience: returns `null` when the resource is absent (404)
 * and rethrows anything else. Replaces the CLI-era "exitCode !== 0 → missing"
 * idiom, which couldn't distinguish "not found" from "daemon broken".
 */
export async function safeInspect<T>(op: () => Promise<T>): Promise<T | null> {
  const result = await safe(op);
  if (result.ok) return result.value;
  if (result.error.kind === "not-found") return null;
  throw new Error(messageWithRaw(result.error.userMessage, result.error.raw), {
    cause: result.error,
  });
}

/**
 * Demultiplex a dockerode logs/exec stream into combined plain text.
 *
 * Containers started without a TTY (the dockerode default, and how every
 * managed container starts) deliver logs as a multiplexed stream: each
 * stdout/stderr chunk is prefixed with an 8-byte header
 * (`[stream-type, 0, 0, 0, len32]`). Reading the raw bytes as UTF-8 leaks those
 * headers into rendered log lines as binary garbage. `modem.demuxStream` splits
 * the framing into two writable sinks; we merge both into one text callback
 * because the plugin surfaces combined stdout+stderr (matching `podman logs`
 * semantics). The CLI used to pre-demux for us — over the API we must do it.
 *
 * Returns a function that, given a finished/destroyed source stream, has piped
 * all demuxed text into `onText`. Caller wires `onText` to a line splitter.
 */
export function demuxToText(
  modem: ContainerClient["modem"],
  source: NodeJS.ReadableStream,
  onText: (chunk: string) => void,
): void {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const forward = (chunk: Buffer | string) => onText(chunk.toString("utf8"));
  stdout.on("data", forward);
  stderr.on("data", forward);
  modem.demuxStream(source, stdout, stderr);
}

/**
 * Read a finished (non-follow) logs/exec stream fully and return the demuxed
 * combined text. Used by one-shot `getContainerLogs` and `execInContainer`,
 * which under the CLI got pre-demuxed text and now must demux a buffer.
 */
export function demuxBufferToText(
  modem: ContainerClient["modem"],
  source: NodeJS.ReadableStream,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = "";
    demuxToText(modem, source, (chunk) => {
      text += chunk;
    });
    source.on("end", () => resolve(text));
    source.on("close", () => resolve(text));
    source.on("error", reject);
  });
}
