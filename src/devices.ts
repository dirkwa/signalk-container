/**
 * Device-access translation for managed containers: `ContainerConfig.devices`
 * (device nodes and hot-plug device directories) and
 * `ContainerConfig.groupAdd` (supplementary groups).
 *
 * Everything here is host-state-dependent (fs stats, `/etc/group`), so the
 * host reads go through injectable probes with module-level test overrides —
 * the same pattern as `_setCurrentHostIdsForTesting` in `runtime.ts`. Both
 * `buildCreateOptions` and `diffContainerConfig` resolve through these
 * helpers so the emitted payload and the drift mirror can never diverge.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import * as path from "node:path";
import type { ContainerJobResult, HostDeviceProbeResult } from "./types.js";
import type { ContainerRuntimeInfo } from "./types.js";
import { isKnownRootful } from "./runtime.js";

/**
 * Character-device majors for well-known hot-plug device directories. A
 * directory entry must emit its device-class cgroup rule even when the
 * directory is EMPTY at container-create time (USB speakerphone unplugged
 * on a boat), otherwise the device stays unusable after a replug until the
 * container is recreated — so the class major cannot be derived from the
 * directory contents alone.
 */
export const WELL_KNOWN_DIRECTORY_MAJORS: Readonly<Record<string, number>> = {
  "/dev/snd": 116, // ALSA sound devices
  "/dev/input": 13, // input event devices (keyboards, rotary encoders, …)
  "/dev/dri": 226, // DRM / GPU render nodes
};

/** Default cgroup permissions for `--device`-style entries. */
const DEFAULT_DEVICE_PERMISSIONS = "rwm";

/** Docker `--device` permission letters: read, write, mknod. */
const DEVICE_PERMISSIONS_RE = /^[rwm]{1,3}$/;

/** What a device-entry host path resolved to on this host. */
export interface DeviceStatResult {
  kind: "device-node" | "directory" | "other";
  /** Raw `st_rdev`; meaningful only for `kind: "device-node"`. */
  rdev: number;
}

/**
 * Host filesystem view used to classify device entries and derive device
 * majors. Tests inject a fake; production uses `fsDeviceProbe`.
 */
export interface DeviceHostProbe {
  /** `stat` the path, following symlinks; `null` when it does not exist. */
  stat(p: string): DeviceStatResult | null;
  /** Directory entry names; empty array when unreadable. */
  readdir(p: string): string[];
}

export const fsDeviceProbe: DeviceHostProbe = {
  stat(p: string): DeviceStatResult | null {
    try {
      const st = statSync(p);
      if (st.isCharacterDevice() || st.isBlockDevice()) {
        return { kind: "device-node", rdev: st.rdev };
      }
      return { kind: st.isDirectory() ? "directory" : "other", rdev: 0 };
    } catch {
      return null;
    }
  },
  readdir(p: string): string[] {
    try {
      return readdirSync(p);
    } catch {
      return [];
    }
  },
};

let currentDeviceProbe: DeviceHostProbe = fsDeviceProbe;

/**
 * Test-only override for the device host probe, mirroring
 * `_setCurrentHostIdsForTesting`. Pass `null` to restore the real
 * filesystem probe.
 */
export function _setDeviceProbeForTesting(probe: DeviceHostProbe | null): void {
  currentDeviceProbe = probe ?? fsDeviceProbe;
}

/**
 * Host paths that can only name a serial device node: the udev
 * `/dev/serial/by-id|by-path` links and the USB serial nodes. A
 * containerized manager emits these unverified like the well-known
 * directories, since a USB stick plugged in after Signal K started is on
 * the host but not in the Signal K container.
 */
const SERIAL_NODE_PATH_RE =
  /^\/dev\/(?:serial\/by-(?:id|path)\/[^/]+|tty(?:USB|ACM)\d+)$/;

/** Whether a containerized manager emits `hostPath` unverified as a node. */
function isUnverifiedSerialNode(
  hostPath: string,
  runtime: ContainerRuntimeInfo,
): boolean {
  return (
    runtime.isContainerized === true &&
    SERIAL_NODE_PATH_RE.test(stripTrailingSlashes(hostPath))
  );
}

/**
 * Extract the device major from a raw `st_rdev`. Linux packs the major
 * into bits 8–19 (`(rdev >> 8) & 0xfff`); written in arithmetic form
 * because `st_rdev` is not bounded to 32 bits and JS bitwise operators
 * truncate.
 */
export function majorFromRdev(rdev: number): number {
  return Math.floor(rdev / 0x100) % 0x1000;
}

const SERIAL_BY_PATH_DIR = "/dev/serial/by-path/";

/** One parsed `hostPath[:containerPath[:permissions]]` device entry. */
export interface DeviceNodeSpec {
  pathOnHost: string;
  pathInContainer: string;
  cgroupPermissions: string;
}

/**
 * Parse one `ContainerConfig.devices` entry using docker `--device`
 * semantics: `hostPath[:containerPath[:permissions]]`, where a two-part
 * entry whose second segment is a valid permission set (`r`/`w`/`m`
 * letters) means "same path in-container with these permissions".
 * Throws on malformed input — a bad entry is a consumer-plugin bug and
 * should fail loudly at `ensureRunning` time, unlike a merely-unplugged
 * device (see `resolveDeviceRequests`).
 *
 * A `/dev/serial/by-path/` name carries colons of its own
 * (`pci-0000:01:00.0-usb-0:1:1.0-port0`), so its host path ends only where a
 * container path (`:/…`) or a trailing permission set begins.
 */
export function parseDeviceEntry(entry: string): DeviceNodeSpec {
  if (entry.startsWith(SERIAL_BY_PATH_DIR)) {
    return parseByPathEntry(entry);
  }
  const parts = entry.split(":");
  if (parts.length > 3 || parts[0] === "") {
    throw new Error(
      `Invalid device entry "${entry}": expected hostPath[:containerPath[:permissions]]`,
    );
  }
  if (parts.length === 3) {
    if (!DEVICE_PERMISSIONS_RE.test(parts[2])) {
      throw new Error(
        `Invalid device permissions "${parts[2]}" in "${entry}": expected a combination of r, w, m`,
      );
    }
    return {
      pathOnHost: parts[0],
      pathInContainer: parts[1],
      cgroupPermissions: parts[2],
    };
  }
  if (parts.length === 2) {
    return DEVICE_PERMISSIONS_RE.test(parts[1])
      ? {
          pathOnHost: parts[0],
          pathInContainer: parts[0],
          cgroupPermissions: parts[1],
        }
      : {
          pathOnHost: parts[0],
          pathInContainer: parts[1],
          cgroupPermissions: DEFAULT_DEVICE_PERMISSIONS,
        };
  }
  return {
    pathOnHost: entry,
    pathInContainer: entry,
    cgroupPermissions: DEFAULT_DEVICE_PERMISSIONS,
  };
}

function parseByPathEntry(entry: string): DeviceNodeSpec {
  const containerAt = entry.indexOf(":/");
  const permissionsAt = trailingPermissionsAt(entry);
  const hostEnd =
    containerAt !== -1 ? containerAt : (permissionsAt ?? entry.length);
  const pathOnHost = entry.slice(0, hostEnd);
  const cgroupPermissions =
    permissionsAt === undefined
      ? DEFAULT_DEVICE_PERMISSIONS
      : entry.slice(permissionsAt + 1);
  const pathInContainer =
    containerAt === -1
      ? pathOnHost
      : entry.slice(containerAt + 1, permissionsAt ?? entry.length);
  return { pathOnHost, pathInContainer, cgroupPermissions };
}

/** Index of the colon before a trailing permission set, if there is one. */
function trailingPermissionsAt(entry: string): number | undefined {
  const lastColon = entry.lastIndexOf(":");
  return lastColon !== -1 &&
    DEVICE_PERMISSIONS_RE.test(entry.slice(lastColon + 1))
    ? lastColon
    : undefined;
}

/**
 * Device majors to open up for a hot-plug device directory: the union of
 * the majors of the device nodes currently inside it and the well-known
 * class major for the directory (so an empty directory still yields its
 * class rule). Sorted ascending for deterministic emission.
 */
export function directoryDeviceMajors(
  dirPath: string,
  probe: DeviceHostProbe = currentDeviceProbe,
): number[] {
  const majors = new Set<number>();
  const wellKnown = WELL_KNOWN_DIRECTORY_MAJORS[stripTrailingSlashes(dirPath)];
  if (wellKnown !== undefined) majors.add(wellKnown);
  for (const name of probe.readdir(dirPath)) {
    const st = probe.stat(path.posix.join(dirPath, name));
    if (st?.kind === "device-node") majors.add(majorFromRdev(st.rdev));
  }
  return [...majors].sort((a, b) => a - b);
}

/** A hot-plug device-directory bind (host path mounted into the container). */
export interface DeviceDirectoryBind {
  pathOnHost: string;
  pathInContainer: string;
  /**
   * True when the entry was emitted WITHOUT a local stat confirming the
   * host path exists (see the optimistic branch in
   * `resolveDeviceRequests`). The create path uses this to recognize
   * which binds to drop when the runtime rejects the create because the
   * path is missing on the real host.
   */
  unverified?: boolean;
}

/**
 * One per-entry disposition from `resolveDeviceRequests`, for surfacing
 * through logs and the deployment doctor. `skipped` entries were dropped
 * from the emission; `optimistic` entries were emitted unverified.
 */
export interface DeviceRequestIssue {
  /** The original `ContainerConfig.devices` entry string. */
  entry: string;
  /** Canonical host path the entry parsed to (trailing slashes stripped). */
  hostPath: string;
  disposition: "skipped" | "optimistic";
  /** Human-readable explanation; safe to surface to the operator. */
  reason: string;
}

/**
 * Container label recording device entries that the REAL host rejected at
 * create time (fallback path in `ensureRunning`): the manager could not
 * see the path locally, emitted it optimistically, and the runtime failed
 * the create because the path is missing on the host too. Value is a JSON
 * array of canonical host paths. `diffContainerConfig` reads it back from
 * the live container so the reconcile loop doesn't recreate forever over
 * a bind the host can never satisfy; the exclusion holds only while the
 * manager still cannot see the path (see `filterUnresolvedDeviceEntries`).
 */
export const DEVICES_UNRESOLVED_LABEL = "io.signalk.devices-unresolved";

/** Parse the `DEVICES_UNRESOLVED_LABEL` value; invalid/absent → []. */
export function parseUnresolvedDevicesLabel(
  value: string | undefined,
): string[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((p): p is string => typeof p === "string");
  } catch {
    return [];
  }
}

/**
 * Whether a serial device the host rejected at create time has appeared on
 * the host since. A containerized manager cannot see it locally, so
 * `filterUnresolvedDeviceEntries` would keep it excluded and the container
 * would never get it; the caller recreates the container instead.
 * `probeHost` answers for the real host (`probeHostDevice`).
 */
export async function unresolvedSerialDeviceAppeared(
  requestedEntries: readonly string[],
  unresolvedHostPaths: readonly string[],
  runtime: ContainerRuntimeInfo,
  probeHost: (hostPath: string) => Promise<HostDeviceProbeResult | null>,
): Promise<boolean> {
  // Throws on a malformed entry, before the caller removes anything.
  const requested = new Set(
    requestedEntries.map((e) =>
      stripTrailingSlashes(parseDeviceEntry(e).pathOnHost),
    ),
  );
  for (const hostPath of unresolvedHostPaths) {
    if (!requested.has(hostPath)) continue;
    if (!isUnverifiedSerialNode(hostPath, runtime)) continue;
    if ((await probeHost(hostPath))?.exists === true) return true;
  }
  return false;
}

/**
 * Drop device entries recorded as unresolved on the live container — but
 * only while the manager STILL cannot see the host path. The moment the
 * path becomes visible (device plugged in and the path mounted into a
 * containerized manager, or the manager runs bare-metal), the entry is
 * kept, the diff sees the live container lacks it, and the normal drift
 * recreate applies it for real.
 */
export function filterUnresolvedDeviceEntries(
  entries: readonly string[],
  unresolvedHostPaths: readonly string[],
  probe: DeviceHostProbe = currentDeviceProbe,
): string[] {
  if (unresolvedHostPaths.length === 0) return [...entries];
  return entries.filter((entry) => {
    let hostPath: string;
    try {
      hostPath = stripTrailingSlashes(parseDeviceEntry(entry).pathOnHost);
    } catch {
      return true;
    }
    if (!unresolvedHostPaths.includes(hostPath)) return true;
    return probe.stat(hostPath) !== null;
  });
}

/**
 * Drop live node-device entries whose host path is currently absent, for
 * the docker drift comparison. Docker reports `HostConfig.Devices` back
 * through inspect, so a node present at create time but unplugged since
 * (USB serial/GPS dongle pulled) still shows up live while the requested
 * emission — host-probed through `resolveDeviceRequests` — has already
 * dropped it. Comparing the two as-is would fire `devices` drift and
 * recreate the container over the unplug, contradicting the "a missing
 * device must never disturb the container" policy that governs the
 * requested side. Filtering the live side by the same probe restores the
 * symmetry the podman branch gets for free (both its sides are
 * host-probed). Only node devices are subject to this; directory-device
 * binds compare through volumes and are unaffected. A serial node a
 * containerized manager emits unverified is kept: the requested side carries
 * it without a stat, so dropping it here would read as drift on every call.
 */
export function presentLiveDeviceNodes(
  liveNodes: readonly DeviceNodeSpec[],
  runtime: ContainerRuntimeInfo,
  probe: DeviceHostProbe = currentDeviceProbe,
): DeviceNodeSpec[] {
  return liveNodes.filter(
    (n) =>
      isUnverifiedSerialNode(n.pathOnHost, runtime) ||
      probe.stat(n.pathOnHost) !== null,
  );
}

/**
 * The create-payload fragments a `ContainerConfig.devices` list resolves
 * to on this host, given the runtime:
 *
 *   - `nodes` → `HostConfig.Devices` (static device nodes; applied at
 *     create time, so a node replaced by a replug needs a recreate)
 *   - `cgroupRules` → `HostConfig.DeviceCgroupRules` (`c <major>:* rwm`
 *     per device class of each directory entry)
 *   - `directoryBinds` → extra `HostConfig.Binds` entries (the hot-plug
 *     directory itself, so nodes appearing after a replug are visible)
 *
 * `cgroupRules` is always empty under a rootless runtime: the device
 * cgroup controller is not delegated to unprivileged users and rootless
 * podman rejects the field at container create ("device cgroup rules are
 * not supported in rootless mode or in a user namespace" — verified live
 * on podman 5.4.2). Rootless device access is instead gated by plain file
 * permissions on the bound nodes, which is what `groupAdd` +
 * keep-original-groups solve.
 */
export interface ResolvedDeviceRequests {
  nodes: DeviceNodeSpec[];
  cgroupRules: string[];
  directoryBinds: DeviceDirectoryBind[];
  /** Per-entry dispositions worth surfacing (skips and unverified emissions). */
  issues: DeviceRequestIssue[];
}

/**
 * Resolve a `ContainerConfig.devices` list against the current host
 * state. An entry whose host path does not exist (device unplugged) is
 * skipped with a warning — same philosophy as the `ifMissing: "skip"`
 * volume policy: a missing USB device must never prevent container
 * start. An entry that exists but is neither a device node nor a
 * directory is skipped with a warning too (the runtime would reject it
 * at create time).
 *
 * Exception — the optimistic branch: when the manager itself runs inside
 * a container (`runtime.isContainerized`), its filesystem is NOT the
 * filesystem the runtime resolves bind sources against, so "the path
 * does not exist here" proves nothing about the host. A missing path
 * that is a well-known hot-plug directory is then emitted UNVERIFIED
 * (bind + class cgroup rule from `WELL_KNOWN_DIRECTORY_MAJORS` — the
 * exact reason that table exists) and marked `unverified` so the create
 * path can fall back if the real host rejects it. A serial device path
 * (`SERIAL_NODE_PATH_RE`) is emitted unverified the same way, as a node.
 * Other paths stay skipped even when containerized: without a stat there
 * is no way to classify node vs directory, and guessing wrong fails the
 * create on hosts where the device IS present.
 */
export function resolveDeviceRequests(
  devices: readonly string[],
  runtime: ContainerRuntimeInfo,
  warn: (msg: string) => void = () => {},
  probe: DeviceHostProbe = currentDeviceProbe,
): ResolvedDeviceRequests {
  const nodes: DeviceNodeSpec[] = [];
  const cgroupRules = new Set<string>();
  const directoryBinds: DeviceDirectoryBind[] = [];
  const issues: DeviceRequestIssue[] = [];

  for (const entry of devices) {
    const spec = parseDeviceEntry(entry);
    const canonicalHostPath = stripTrailingSlashes(spec.pathOnHost);
    const st = probe.stat(spec.pathOnHost);
    if (st === null) {
      if (isUnverifiedSerialNode(canonicalHostPath, runtime)) {
        const reason =
          `Device "${entry}" is not visible from inside the Signal K ` +
          `container; emitting it unverified — the runtime resolves the ` +
          `device against the real host, where it may exist`;
        warn(reason);
        issues.push({
          entry,
          hostPath: canonicalHostPath,
          disposition: "optimistic",
          reason,
        });
        nodes.push(spec);
        continue;
      }
      if (
        runtime.isContainerized === true &&
        WELL_KNOWN_DIRECTORY_MAJORS[canonicalHostPath] !== undefined
      ) {
        const reason =
          `Device "${entry}" is not visible from inside the Signal K ` +
          `container; emitting it unverified — the runtime resolves the ` +
          `bind against the real host, where it may exist`;
        warn(reason);
        issues.push({
          entry,
          hostPath: canonicalHostPath,
          disposition: "optimistic",
          reason,
        });
        directoryBinds.push({
          pathOnHost: spec.pathOnHost,
          pathInContainer: spec.pathInContainer,
          unverified: true,
        });
        if (isKnownRootful(runtime)) {
          for (const major of directoryDeviceMajors(spec.pathOnHost, probe)) {
            cgroupRules.add(`c ${major}:* rwm`);
          }
        }
        continue;
      }
      const reason = `Skipping device "${entry}": host path ${spec.pathOnHost} does not exist (device unplugged?)`;
      warn(reason);
      issues.push({
        entry,
        hostPath: canonicalHostPath,
        disposition: "skipped",
        reason,
      });
      continue;
    }
    if (st.kind === "device-node") {
      nodes.push(spec);
      continue;
    }
    if (st.kind === "directory") {
      directoryBinds.push({
        pathOnHost: spec.pathOnHost,
        pathInContainer: spec.pathInContainer,
      });
      if (isKnownRootful(runtime)) {
        for (const major of directoryDeviceMajors(spec.pathOnHost, probe)) {
          cgroupRules.add(`c ${major}:* rwm`);
        }
      }
      continue;
    }
    const reason = `Skipping device "${entry}": ${spec.pathOnHost} is neither a device node nor a directory`;
    warn(reason);
    issues.push({
      entry,
      hostPath: canonicalHostPath,
      disposition: "skipped",
      reason,
    });
  }

  return {
    nodes,
    cgroupRules: [...cgroupRules].sort(),
    directoryBinds,
    issues,
  };
}

/**
 * OCI annotation that makes crun keep the container process's original
 * (host) supplementary groups instead of dropping them when it sets up
 * the user namespace. This is the load-bearing half of rootless-podman
 * device access: under rootless, device nodes carry their HOST owner and
 * group (e.g. `root:audio` for `/dev/snd/*`), the userns leaves both
 * unmapped, and any GID passed via `GroupAdd` maps to a meaningless
 * subordinate GID — so the only way the container process can pass the
 * kernel's permission check on the node is to keep the calling user's
 * own host groups. Verified live on rootless podman 5.4.2: with the
 * annotation a keep-id container reads `/dev/snd/timer`; without it the
 * same read fails with EACCES.
 *
 * Note this is deliberately NOT the CLI's `--group-add keep-groups`
 * sugar: over the docker-compat create API podman treats a literal
 * `keep-groups` in `HostConfig.GroupAdd` as a group *name* and fails the
 * container at start ("Unable to find group keep-groups"). The
 * annotation is the API-level spelling. Docker must never receive it
 * (it's crun-specific; runtimes without support ignore annotations, so
 * an old podman degrades to "groups dropped" rather than an error).
 */
export const KEEP_ORIGINAL_GROUPS_ANNOTATION = "run.oci.keep_original_groups";

/** `/etc/group` reader; `null` when unreadable (non-Linux). */
export type EtcGroupReader = () => string | null;

const readEtcGroup: EtcGroupReader = () => {
  try {
    return readFileSync("/etc/group", "utf8");
  } catch {
    return null;
  }
};

let currentEtcGroupReader: EtcGroupReader = readEtcGroup;

/**
 * Test-only override for the `/etc/group` reader. Pass `null` to restore
 * the real file read.
 */
export function _setEtcGroupReaderForTesting(
  reader: EtcGroupReader | null,
): void {
  currentEtcGroupReader = reader ?? readEtcGroup;
}

/** Parse `/etc/group` content into a name → GID map. */
function parseEtcGroup(content: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of content.split("\n")) {
    // Format: `name:password:gid:members`.
    const fields = line.split(":");
    if (fields.length < 3 || fields[0] === "" || fields[0].startsWith("#")) {
      continue;
    }
    const gid = Number(fields[2]);
    if (Number.isInteger(gid) && gid >= 0) out.set(fields[0], gid);
  }
  return out;
}

/**
 * Normalise a `ContainerConfig.capAdd` list to the `CAP_`-prefixed
 * upper-case form the runtimes report back.
 *
 * `--cap-add SYS_ADMIN` and `--cap-add CAP_SYS_ADMIN` request the same
 * capability, and a live container may report either spelling depending
 * on runtime and version. Normalising both the requested and the live
 * list means drift detection compares capabilities rather than spelling,
 * so a consumer editing `"SYS_ADMIN"` to `"CAP_SYS_ADMIN"` does not
 * recreate the container. Blank entries are dropped and duplicates
 * collapse; order is not significant, so callers compare as sets.
 *
 * Unknown names are passed through rather than rejected: the kernel's
 * capability set grows, and the runtime is the authority on what it
 * accepts. An invalid name fails loudly at create time.
 */
export function normalizeCapabilities(capAdd: ReadonlyArray<string>): string[] {
  const out: string[] = [];
  for (const entry of capAdd) {
    const name = entry.trim().toUpperCase();
    if (name === "") continue;
    pushUnique(out, name.startsWith("CAP_") ? name : `CAP_${name}`);
  }
  return out;
}

/**
 * Resolve a `ContainerConfig.groupAdd` list to the numeric-GID strings
 * the runtime should receive in `HostConfig.GroupAdd`.
 *
 * Group NAMES are resolved against the HOST's `/etc/group`, never passed
 * through: docker and podman resolve a name against the CONTAINER
 * image's `/etc/group`, where `audio` may be a different GID than on the
 * host (or absent) — and it is the host GID that the kernel checks when
 * the container process opens a host device node. A name the host does
 * not know is skipped with a warning. Numeric entries (numbers or digit
 * strings) pass through untouched. Duplicates are dropped.
 */
export function resolveGroupAdd(
  groupAdd: ReadonlyArray<string | number>,
  warn: (msg: string) => void = () => {},
  readGroups: EtcGroupReader = currentEtcGroupReader,
): string[] {
  const out: string[] = [];
  let hostGroups: Map<string, number> | undefined;
  for (const entry of groupAdd) {
    if (typeof entry === "number") {
      if (!Number.isInteger(entry) || entry < 0) {
        throw new Error(
          `Invalid groupAdd entry ${String(entry)}: expected a non-negative integer GID or a group name`,
        );
      }
      pushUnique(out, String(entry));
      continue;
    }
    const name = entry.trim();
    if (/^\d+$/.test(name)) {
      pushUnique(out, name);
      continue;
    }
    if (hostGroups === undefined) {
      const content = readGroups();
      hostGroups = content === null ? new Map() : parseEtcGroup(content);
    }
    const gid = hostGroups.get(name);
    if (gid === undefined) {
      warn(
        `Skipping groupAdd entry "${name}": no such group in the host's /etc/group`,
      );
      continue;
    }
    pushUnique(out, String(gid));
  }
  return out;
}

/**
 * The `groupAdd` group names that `resolveGroupAdd` would drop against
 * the current host `/etc/group` — names the host does not know. Numeric
 * entries and resolvable names never appear. Mirrors the `.issues` shape
 * `resolveDeviceRequests` returns so `ensureRunning` can surface group
 * skips through the same operator channel as device skips; kept as a
 * companion probe (rather than folded into `resolveGroupAdd`'s return)
 * so the resolver's `string[]` signature and its call sites stay stable.
 */
export function unresolvedGroupNames(
  groupAdd: ReadonlyArray<string | number>,
  readGroups: EtcGroupReader = currentEtcGroupReader,
): string[] {
  const missing: string[] = [];
  let hostGroups: Map<string, number> | undefined;
  for (const entry of groupAdd) {
    if (typeof entry === "number") continue;
    const name = entry.trim();
    if (/^\d+$/.test(name)) continue;
    if (hostGroups === undefined) {
      const content = readGroups();
      hostGroups = content === null ? new Map() : parseEtcGroup(content);
    }
    if (hostGroups.get(name) === undefined && !missing.includes(name)) {
      missing.push(name);
    }
  }
  return missing;
}

function pushUnique(list: string[], value: string): void {
  if (!list.includes(value)) list.push(value);
}

function stripTrailingSlashes(p: string): string {
  let end = p.length;
  while (end > 1 && p[end - 1] === "/") end--;
  return p.slice(0, end);
}

/** Parse an `/etc/group` body into gid -> name. */
export function parseGroupNames(contents: string): Map<number, string> {
  const byGid = new Map<number, string>();
  for (const line of contents.split("\n")) {
    // name:password:gid:members
    const parts = line.split(":");
    const name = parts[0];
    const gidRaw = parts[2];
    if (!name || gidRaw === undefined) continue;
    // Whole-field match only. `Number.parseInt` stops at the first
    // non-digit, so `44invalid` would parse as 44 — and because the first
    // definition wins, a malformed line ahead of the real one would shadow
    // it and hand groupAdd a name the host does not define.
    if (!/^\d+$/.test(gidRaw)) continue;
    const gid = Number.parseInt(gidRaw, 10);
    // First definition wins: /etc/group may alias a gid to several names, and
    // the earlier entry is the canonical one on every distro we care about.
    if (!Number.isNaN(gid) && !byGid.has(gid)) byGid.set(gid, name);
  }
  return byGid;
}

/**
 * Probe a host path for device nodes and the groups that own them.
 *
 * Why this cannot simply `stat()`: when Signal K runs in a container — the
 * common deployment — the plugin's filesystem is that container's, not the
 * host's. `/dev/dri` is absent there even on a machine that has a GPU, so a
 * direct check reports "no device" and the caller silently degrades. Only
 * something with a view of the host can answer, and that is the runtime.
 *
 * Two paths, cheapest first:
 *
 *  1. Not containerized, or the path happens to be bound into this container
 *     (`/dev/snd` often is): read it directly. No container involved.
 *  2. Containerized and the path is not visible: run a throwaway container
 *     with the path bind-mounted read-only and read it from there. `image`
 *     must already be present on the host — this deliberately never pulls,
 *     because a device check should not depend on the network. When no usable
 *     image is available the probe returns null, meaning "unknown", which is
 *     NOT the same as `{ exists: false }`.
 */
export async function probeHostDevice(
  path: string,
  options: {
    containerized: boolean;
    /** Reads a directory on this process's own filesystem. */
    readDir: (p: string) => Promise<string[]>;
    /** Stats a path on this process's own filesystem. */
    statPath: (
      p: string,
    ) => Promise<{ isCharacterDevice: boolean; gid: number }>;
    /** Reads a file on this process's own filesystem. */
    readFile: (p: string) => Promise<string>;
    /** Runs the probe inside a container; null when none can be run. */
    runInContainer?: (hostPath: string) => Promise<ProbeOutput | null>;
    debug?: (msg: string) => void;
  },
): Promise<HostDeviceProbeResult | null> {
  const debug = options.debug ?? (() => {});

  const fromLocal = await readDeviceDir(path, options);

  if (!options.containerized) {
    // Bare metal: what this process sees IS the host, so the local read is the
    // final answer — including its null, which means the nodes are there but
    // their ownership could not be resolved. Reporting that as `exists: false`
    // would tell the caller there is no device at all.
    return fromLocal;
  }

  // Containerized: only trust a local read that actually found something. An
  // empty or absent path here says nothing about the host — that is the whole
  // reason this probe exists — so fall through and ask the runtime.
  //
  // Even then, the NAMES it resolved came from this container's /etc/group,
  // which need not agree with the host's: the gids on the nodes are the
  // host's, so a container whose group file numbers them differently would
  // produce a name that means nothing to groupAdd. Prefer the runtime, which
  // reads the host's own group file, and fall back to the local read only when
  // no probe can run.
  if (fromLocal?.exists && !options.runInContainer) return fromLocal;

  if (!options.runInContainer) {
    debug(`probeHostDevice: ${path} not visible here and no probe runner`);
    return null;
  }

  const remote = await options.runInContainer(path);
  if (!remote) {
    debug(`probeHostDevice: could not probe ${path} via the runtime`);
    // A local read still beats nothing — the nodes are real even if the names
    // came from the wrong group file.
    return fromLocal?.exists ? fromLocal : null;
  }

  // The links in /dev/serial/by-id point at nodes the probe does not mount, so
  // the group owning each node cannot be read here, and the udev convention is
  // not safe to assume (Arch gives serial nodes to uucp). The names are what a
  // caller listing devices needs; probing one link mounts its node and reads
  // its group.
  if (remote.links !== undefined && remote.links.length > 0) {
    return { exists: true, nodes: [...remote.links].sort(), groups: [] };
  }

  // The probe ran and found nothing: a definite absence, not "could not tell".
  if (remote.nodes.length === 0) {
    return { exists: false, nodes: [], groups: [] };
  }

  const names = parseGroupNames(remote.groupFile);

  // A self-mounted single-node request comes back as PROBE_SELF_MARKER, which
  // is a placeholder rather than a device name. The real runner substitutes it
  // (nameSelfMountedNodes) before returning, but normalize here too so this
  // function behaves the same whichever form it is handed: left raw, the
  // marker would reach the udev rules as a node named "__self__", match no
  // prefix, and turn a resolvable renderD128 into "unknown".
  const nodes = nameSelfMountedNodes([...remote.nodes], path);
  const requestedName = deviceNodeNameOf(path);

  // Under rootless podman every gid read inside the probe comes back as the
  // overflow id, so the numbers carry no information.
  const pairs = nodes.map((node, i) => ({
    node,
    gid: remote.gids[i] ?? OVERFLOW_GID,
  }));

  // Was this a single-node request? After the normalization above, one entry
  // whose name IS the path's last segment is exactly that shape. A single node
  // classifies against its PARENT, since the class lives on the directory.
  const isNode = nodes.length === 1 && nodes[0] === requestedName;
  const groups = resolveNodeGroups(
    pairs,
    names,
    deviceDirectoryOf(path, isNode),
  );

  // Nothing resolvable at all. Answering `exists: true` with no groups would
  // have the caller pass the device through with nothing able to open it,
  // failing silently at runtime. "Unknown" is the honest answer.
  if (groups === null) return null;

  return {
    exists: true,
    nodes: [...nodes].sort(),
    groups,
  };
}

/**
 * Returned when a path is genuinely not present, as distinct from `null`,
 * which a local read uses for "the nodes are there but their ownership could
 * not be resolved". Collapsing the two would report a device that exists as
 * definitely absent.
 */
const ABSENT: HostDeviceProbeResult = { exists: false, nodes: [], groups: [] };

/** Read a device directory on this process's own filesystem. */
async function readDeviceDir(
  devicePath: string,
  options: {
    readDir: (p: string) => Promise<string[]>;
    statPath: (
      p: string,
    ) => Promise<{ isCharacterDevice: boolean; gid: number }>;
    readFile: (p: string) => Promise<string>;
  },
): Promise<HostDeviceProbeResult | null> {
  // A single node (`/dev/dri/card0`) is as valid a thing to ask about as a
  // directory; readdir on one fails with ENOTDIR, which is not "absent".
  try {
    const st = await options.statPath(devicePath);
    if (st.isCharacterDevice) {
      const name = deviceNodeNameOf(devicePath);
      let groupFile = "";
      try {
        groupFile = await options.readFile("/etc/group");
      } catch {
        // Unreadable: numeric gid below.
      }
      const groups = resolveNodeGroups(
        [{ node: name, gid: st.gid }],
        parseGroupNames(groupFile),
        // The class lives on the containing directory, not on this node.
        deviceDirectoryOf(devicePath, true),
      );
      if (groups === null) return null;
      return { exists: true, nodes: [name], groups };
    }
  } catch {
    // Not there, or not statable: fall through to the directory attempt.
  }

  const path = devicePath;
  let entries: string[];
  try {
    entries = await options.readDir(path);
  } catch (err) {
    // Only ENOENT (nothing there) and ENOTDIR (a node, already handled above)
    // prove the path is absent. Anything else — EACCES on a hardened host
    // where Signal K's user is outside the device group, EIO on failing
    // hardware — means we could not look, which is not the same as looking and
    // finding nothing.
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? ABSENT : null;
  }

  // Kept as pairs: a directory can hold a mapped card0 beside an overflow-gid
  // renderD128, and each needs its own group.
  const found: { node: string; gid: number }[] = [];
  for (const entry of entries) {
    try {
      const st = await options.statPath(`${path}/${entry}`);
      // Only character devices are device nodes; skip `by-path/` and friends.
      if (!st.isCharacterDevice) continue;
      found.push({ node: entry, gid: st.gid });
    } catch {
      // Vanished between listing and stat (hot-unplug): ignore it.
    }
  }
  const nodes = found.map((f) => f.node);

  if (nodes.length === 0) return ABSENT;

  let groupFile = "";
  try {
    groupFile = await options.readFile("/etc/group");
  } catch {
    // Unreadable: fall back to numeric gids below.
  }

  const names = parseGroupNames(groupFile);
  // Same per-node rule as a remote read.
  const groups = resolveNodeGroups(found, names, deviceDirectoryOf(path));
  if (groups === null) return null;

  return { exists: true, nodes: nodes.sort(), groups };
}

/**
 * The kernel's "this id is not mapped here" gid, reported by a user namespace
 * for any owner outside its range. 65534 (`nobody`) is the value Linux uses.
 */
export const OVERFLOW_GID = 65534;

/**
 * Last path segment of a device path, ignoring trailing slashes.
 *
 * `/dev/snd/seq` and `/dev/snd/seq/` both name the node `seq`.
 */
export function deviceNodeNameOf(path: string): string {
  const trimmed = stripTrailingSlashes(path);
  return trimmed.slice(trimmed.lastIndexOf("/") + 1);
}

/**
 * The device directory a request should be classified against.
 *
 * `probeHostDevice` accepts either a directory (`/dev/snd`) or a single node
 * inside one (`/dev/snd/seq`). Only the directory carries the class, so a
 * single-node request has to be reduced to its parent before the convention
 * table is consulted.
 *
 * @param path the requested path.
 * @param isNode true when `path` is known to be a node, so the parent is
 * taken unconditionally. When false the path is used as-is: the caller
 * listed it as a directory, and a directory is already what we want.
 */
export function deviceDirectoryOf(path: string, isNode = false): string {
  const trimmed = stripTrailingSlashes(path);
  if (!isNode) return trimmed;
  const cut = trimmed.lastIndexOf("/");
  // No separator, or a top-level path like "/snd": nothing to climb to.
  return cut > 0 ? trimmed.slice(0, cut) : trimmed;
}

/**
 * Device directories whose members all share one owning group.
 *
 * Unlike `/dev/dri`, these have no usable node-name prefix — `/dev/snd` holds
 * `seq`, `timer`, `pcmC0D0p`; `/dev/input` holds `event0`, `js0`, `mice` — so
 * the class is keyed off the directory instead. The `/dev/serial` link
 * directories hold names like `usb-Itead_Sonoff_…-if00-port0` that point at
 * `dialout` tty nodes. Each is uniformly one group on every mainstream
 * distribution's udev rules.
 *
 * `/dev/dri` is deliberately absent: its nodes split between `render` and
 * `video`, so a single directory-wide answer would be wrong for half of them.
 */
export const CONVENTIONAL_DIRECTORY_GROUPS: Readonly<Record<string, string>> = {
  "/dev/snd": "audio",
  "/dev/input": "input",
  "/dev/serial/by-id": "dialout",
  "/dev/serial/by-path": "dialout",
};

/**
 * Conventional owning group for a device node, by udev naming.
 *
 * Needed because **rootless podman remaps ownership**: a rootless user
 * namespace maps only the subgid range (`dirk:100000:65536` here), so host gid
 * 44 falls outside it and every route into that namespace — a probe container,
 * `--userns=host`, `--userns=keep-id`, even `podman unshare` — reports the
 * overflow gid instead of 44. The numeric owner is simply not knowable from
 * inside.
 *
 * The FILE content is undistorted, though, so a name from udev convention can
 * be confirmed against the host's own /etc/group rather than guessed at.
 *
 * Two rule shapes, because the two device classes are named differently:
 *
 * - **By node prefix**, for `/dev/dri`, whose nodes split across two groups by
 *   name: `renderD*` is the render node, `card*` the display one. The
 *   directory alone cannot tell them apart. USB serial nodes (`ttyUSB*`,
 *   `ttyACM*`) sit directly in `/dev`, so they are matched by name too.
 * - **By directory**, for `/dev/snd`, `/dev/input` and the `/dev/serial`
 *   link directories, whose members share no
 *   common prefix at all (`seq`, `timer`, `pcmC0D0p`; `event0`, `js0`, `mice`)
 *   yet are uniformly one group each. Enumerating the node names would be a
 *   losing game; the containing directory is the reliable signal.
 *
 * `directory` is the path the caller asked about. For a single-node request
 * (`/dev/snd/seq`) pass its parent, since that is what carries the class.
 *
 * @returns the conventional group name, or null when no rule applies. The
 * caller must still confirm the name against the host's /etc/group.
 */
export function conventionalDeviceGroup(
  node: string,
  directory?: string,
): string | null {
  if (node.startsWith("renderD")) return "render";
  if (node.startsWith("card")) return "video";
  if (/^tty(?:USB|ACM)\d+$/.test(node)) return "dialout";
  if (directory !== undefined) {
    const known =
      CONVENTIONAL_DIRECTORY_GROUPS[stripTrailingSlashes(directory)];
    if (known !== undefined) return known;
  }
  return null;
}

/**
 * Resolve the group for each device node individually.
 *
 * Per node rather than over a flat set of gids: a directory can hold a mapped
 * `card0` (gid 44 -> video) beside an overflow-gid `renderD128`, and treating
 * the gids as one list drops whichever rule loses. The consumer would then
 * pass `renderD128` through with no group able to open it.
 *
 * A node whose gid is readable resolves by gid. One reported as the overflow
 * id falls back to udev's convention, kept only when the host defines that
 * name. A node that resolves to neither contributes nothing.
 *
 * `directory` is the device directory the nodes were listed from; it lets the
 * convention cover classes whose node names carry no prefix (`/dev/snd`,
 * `/dev/input`). Omit it and only the node-prefix rules apply.
 *
 * @returns the group names, or null when NO node could be resolved — unknown,
 * which is not the same as "no groups needed".
 */
export function resolveNodeGroups(
  pairs: readonly { node: string; gid: number }[],
  names: Map<number, string>,
  directory?: string,
): string[] | null {
  const known = new Set(names.values());
  const groups = new Set<string>();
  let resolvedAny = false;

  for (const { node, gid } of pairs) {
    if (gid !== OVERFLOW_GID) {
      groups.add(names.get(gid) ?? String(gid));
      resolvedAny = true;
      continue;
    }
    const conventional = conventionalDeviceGroup(node, directory);
    if (conventional !== null && known.has(conventional)) {
      groups.add(conventional);
      resolvedAny = true;
    }
  }

  return resolvedAny ? [...groups].sort() : null;
}

/** Where the probed host path is mounted inside the probe container. */
export const PROBE_MOUNT = "/probe";

/**
 * Where the HOST's `/etc/group` is mounted inside the probe container.
 *
 * The gids on host device nodes are the host's, and a probe image does not
 * share them — Alpine has no gid 44, so reading its own group file reported
 * `video` as the bare number "44". The names have to come from the host.
 */
export const PROBE_GROUP_MOUNT = "/probe-group";

/**
 * Stand-in the probe emits when the mount IS the device node.
 *
 * The mount point is named `/probe`, so its basename would name every node
 * "probe"; the caller swaps this for the requested path's real name. A literal
 * marker rather than the path itself, so nothing caller-supplied is ever
 * interpolated into the shell command.
 */
export const PROBE_SELF_MARKER = "__self__";

/**
 * Replace the self-mount marker with the requested path's own name.
 *
 * The probe emits the marker rather than the path so nothing caller-supplied
 * reaches the shell command; the real name is restored here.
 */
export function nameSelfMountedNodes(
  nodes: string[],
  requestedPath: string,
): string[] {
  // Trailing slashes are stripped first: "/dev/snd/seq/" would otherwise take
  // everything after the last "/" and name the node "".
  const name = deviceNodeNameOf(requestedPath);
  return nodes.map((n) => (n === PROBE_SELF_MARKER ? name : n));
}

/**
 * Ceiling on the probe container. Listing a few device nodes is a
 * milliseconds-long job, so a slower one is wedged — and a device check must
 * never hang the plugin that asked for it.
 */
export const PROBE_TIMEOUT_MS = 30_000;

/**
 * How long a probe result is reused. Device topology is near-static, and the
 * containerized path costs a container per call, so a short TTL collapses a
 * polling caller's bursts without meaningfully going stale.
 */
export const PROBE_CACHE_MS = 60_000;

/** What the probe container reported. */
export interface ProbeOutput {
  nodes: string[];
  gids: number[];
  groupFile: string;
  /** Link names in a {@link DEVICE_LINK_DIRECTORIES} entry. */
  links?: string[];
}

/**
 * Host directories whose entries are symlinks to device nodes elsewhere in
 * `/dev`. Inside the probe container a link like `../../ttyUSB0` points at a
 * path that is not mounted, so it can only be reported by name: the group
 * owning its node is not readable there.
 */
export const DEVICE_LINK_DIRECTORIES: ReadonlySet<string> = new Set([
  "/dev/serial/by-id",
  "/dev/serial/by-path",
]);

/**
 * Parse the probe container's stdout.
 *
 * Format, chosen so it can be produced by a plain `sh` in any base image:
 *   N <name> <gid>      one line per character device found
 *   L <name>            one line per symlink found (target not mounted)
 *   ---                 separator
 *   <contents of /etc/group>
 *
 * `L` entries are returned in `links`, and only when `hostPath` is one of
 * {@link DEVICE_LINK_DIRECTORIES}.
 *
 * The group file is the HOST's, bind-mounted in — a probe image's own
 * /etc/group does not carry the host's gids (Alpine has no gid 44), which
 * would report `video` as the bare number "44".
 */
export function parseProbeOutput(
  output: string,
  hostPath?: string,
): ProbeOutput {
  const [devicePart = "", groupFile = ""] = output.split(/^---$/m, 2);
  const nodes: string[] = [];
  const gids: number[] = [];
  const links: string[] = [];
  const keepLinks =
    hostPath !== undefined &&
    DEVICE_LINK_DIRECTORIES.has(
      stripTrailingSlashes(path.posix.normalize(hostPath)),
    );

  for (const line of devicePart.split("\n")) {
    const trimmed = line.trim();
    const link = /^L (\S+)$/.exec(trimmed);
    if (link) {
      const name = link[1];
      if (keepLinks && name !== undefined) links.push(name);
      continue;
    }
    const match = /^N (\S+) (\d+)$/.exec(trimmed);
    if (!match) continue;
    const name = match[1];
    const gid = Number.parseInt(match[2] ?? "", 10);
    if (name === undefined || Number.isNaN(gid)) continue;
    nodes.push(name);
    gids.push(gid);
  }

  return { nodes, gids, groupFile, links };
}

/**
 * Whether a failed probe job failed because `hostPath` does not exist on the
 * host. Podman refuses a bind mount whose source is missing (`statfs <path>:
 * no such file or directory`), and a mount-type bind on Docker says the
 * source path `does not exist`. That is a definite absence, not "could not
 * tell": a USB stick that is unplugged has no node and no by-id link.
 *
 * The path must appear as a whole token. The probe also mounts `/etc/group`,
 * so a probe of `/etc` would otherwise read a missing `/etc/group` as its own
 * absence.
 */
export function isMissingProbeSource(
  error: string | undefined,
  hostPath: string,
): boolean {
  if (error === undefined) return false;
  if (!/no such file or directory|does not exist/i.test(error)) return false;
  return new RegExp(
    `(?:^|[\\s"'])${escapeRegExp(hostPath)}(?=$|[\\s"':,])`,
  ).test(error);
}

/**
 * Whether a failed probe job failed because the runtime could not make the
 * bind source for `hostPath`. Podman's compat create makes a bind source it
 * cannot find, as Docker does for `Binds`, and fails the create when it
 * cannot: `making volume mountpoint for volume <path>: mkdir <path>:
 * permission denied` for a rootless user under the root-owned
 * `/dev/serial/by-id`.
 *
 * That is not proof of absence: a path below a directory the user cannot
 * search fails the same way. It does say that the failure is the path's and
 * not the image's, so every other probe image would fail the same way.
 */
export function isUnmountableProbeSource(
  error: string | undefined,
  hostPath: string,
): boolean {
  if (error === undefined) return false;
  return new RegExp(
    `making volume mountpoint for volume ${escapeRegExp(hostPath)}:`,
  ).test(error);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The probe output of one probe job, or null when the job failed for a
 * reason that says nothing about the device (a probe image without `sh`, a
 * timeout), so the next candidate image should be tried.
 */
export function probeJobOutput(
  result: Pick<ContainerJobResult, "status" | "error" | "log">,
  hostPath: string,
): ProbeOutput | null {
  if (result.status !== "completed") {
    return isMissingProbeSource(result.error, hostPath)
      ? { nodes: [], gids: [], groupFile: "" }
      : null;
  }
  const parsed = parseProbeOutput(result.log.join("\n"), hostPath);
  return { ...parsed, nodes: nameSelfMountedNodes(parsed.nodes, hostPath) };
}

/**
 * Run the probe with each candidate image until one answers.
 *
 * A later image is worth trying when the job failed for a reason of the
 * image's own, such as no `sh`. It is not when the path could not be mounted:
 * every image fails the same way, and a containerized Signal K polling one
 * unplugged dongle would start a failing container per local image on every
 * poll. The answer then is unknown, after one job.
 */
export async function probeAcrossImages(
  images: readonly string[],
  hostPath: string,
  run: (
    image: string,
  ) => Promise<Pick<ContainerJobResult, "status" | "error" | "log">>,
  debug: (msg: string) => void,
): Promise<ProbeOutput | null> {
  for (const image of images) {
    const result = await run(image);
    const output = probeJobOutput(result, hostPath);
    if (output) return output;
    debug(
      `probeHostDevice: probe with ${image} failed: ${result.error ?? "unknown"}`,
    );
    if (isUnmountableProbeSource(result.error, hostPath)) return null;
  }
  return null;
}

/** One cached probe, keyed by path. Holds the in-flight promise, not a result. */
export interface ProbeCacheEntry {
  at: number;
  result: Promise<HostDeviceProbeResult | null>;
}

/**
 * Share one in-flight probe per path, and hold successful answers briefly.
 *
 * The containerized path spawns a container, so a plugin polling a status
 * route would otherwise start one per call, and two concurrent callers would
 * each start their own. A `null` — "could not tell" — is dropped rather than
 * held, so one inconclusive probe does not suppress retries for the whole TTL.
 *
 * Extracted from the manager method so this behaviour is testable without
 * standing up a runtime.
 */
export function cachedProbe(
  cache: Map<string, ProbeCacheEntry>,
  path: string,
  now: number,
  ttlMs: number,
  run: () => Promise<HostDeviceProbeResult | null>,
): Promise<HostDeviceProbeResult | null> {
  for (const [key, entry] of cache) {
    if (now - entry.at >= ttlMs) cache.delete(key);
  }

  const cached = cache.get(path);
  if (cached) return cached.result;

  const pending = run();
  cache.set(path, { at: now, result: pending });
  pending
    .then((r) => {
      if (r === null) cache.delete(path);
    })
    .catch(() => cache.delete(path));
  return pending;
}
