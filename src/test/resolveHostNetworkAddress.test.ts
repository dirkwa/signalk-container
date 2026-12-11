import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import containerManagerPlugin from "../index.js";
import { _setClientForTesting } from "../client.js";
import {
  _setContainerizedForTesting,
  _setDetectRuntimeForTesting,
} from "../runtime.js";
import {
  HTTP_INTERNAL_SERVER_ERROR,
  HTTP_NOT_FOUND,
  httpError,
  makeMockClient,
  type MockContainerBehaviour,
} from "./helpers/mockClient.js";
import type {
  ContainerConfig,
  ContainerManagerApi,
  ContainerRuntimeInfo,
  PluginConfig,
} from "../types.js";

// A running container on the host network listens on the runtime host's own
// interfaces, so resolveContainerAddress() answers for its ports without a
// signalkAccessiblePorts declaration, as long as the Signal K process is
// known to share that network.

const PODMAN: ContainerRuntimeInfo = {
  runtime: "podman",
  version: "5.8.6",
  isPodmanDockerShim: false,
  isRootless: true,
};
const ROOTLESS_DOCKER: ContainerRuntimeInfo = {
  runtime: "docker",
  version: "27.0.0",
  isPodmanDockerShim: false,
  isRootless: true,
};

const CONFIG = { disableUserNamespaceRemap: true } as PluginConfig;
const NAME = "go2rtc";
const FULL_NAME = "sk-go2rtc";
const SELF_ID = "signalk-self";
const IMAGE = "docker.io/alexxit/go2rtc";
const TAG = "1.10.0";
const API_PORT = 1984;
const LOOPBACK = `127.0.0.1:${API_PORT}`;
// Off Linux the runtime runs in a VM whose host network is not this host's.
const BARE_METAL_ANSWER = process.platform === "linux" ? LOOPBACK : null;
const EPERM = "sending SIGTERM to container: operation not permitted";
// The first read of a container ensureRunning has just started is its check
// of the container's network.
const NETWORK_CHECK_INSPECT = 1;

const HOST_NETWORKED: ContainerConfig = {
  image: IMAGE,
  tag: TAG,
  networkMode: "host",
};

/**
 * The managed container's network and state. A test changes them the way a
 * recreate or a wedged runtime would. A running container exists; a stopped
 * one still inspects, with its network, until it is removed.
 */
interface Live {
  mode: string;
  exists?: boolean;
  running?: boolean;
  refuseStop?: boolean;
  /** The network the next created container starts on, as a recreate does. */
  modeOnStart?: string;
  /** The container exits as soon as it starts. */
  exitOnStart?: boolean;
  /** Fails the n-th inspect after each start of the container. */
  failInspectAfterStart?: number;
  inspectsAfterStart?: number;
  failedInspects?: number;
}

function managed(live: Live): MockContainerBehaviour {
  let started = false;
  return {
    inspect: () => {
      if (started) {
        live.inspectsAfterStart = (live.inspectsAfterStart ?? 0) + 1;
        if (live.inspectsAfterStart === live.failInspectAfterStart) {
          live.failedInspects = (live.failedInspects ?? 0) + 1;
          return Promise.reject(
            httpError("API busy", HTTP_INTERNAL_SERVER_ERROR),
          );
        }
      }
      return live.exists || live.running
        ? Promise.resolve({
            State: live.running
              ? { Status: "running", Running: true, Pid: 4242 }
              : { Status: "exited", Running: false, Pid: 0 },
            Config: { Image: `${IMAGE}:${TAG}`, Env: [], Labels: {} },
            HostConfig: { NetworkMode: live.mode },
            Mounts: [],
          })
        : Promise.reject(
            httpError(`no such container ${FULL_NAME}`, HTTP_NOT_FOUND),
          );
    },
    start: () => {
      if (live.modeOnStart !== undefined) live.mode = live.modeOnStart;
      live.exists = true;
      live.running = live.exitOnStart !== true;
      started = true;
      live.inspectsAfterStart = 0;
      return Promise.resolve();
    },
    stop: () => {
      if (live.refuseStop) return Promise.reject(new Error(EPERM));
      live.running = false;
      return Promise.resolve();
    },
    remove: () => {
      live.exists = false;
      live.running = false;
      return Promise.resolve();
    },
  };
}

/** The Signal K container's own inspect. */
function selfInfo(networkMode: string, networks: string[]) {
  return {
    Id: SELF_ID,
    State: { Status: "running", Running: true, Pid: 1 },
    Config: { Image: "signalk/signalk-server:latest", Env: [] },
    HostConfig: { NetworkMode: networkMode },
    NetworkSettings: {
      Networks: Object.fromEntries(networks.map((n) => [n, {}])),
    },
    Mounts: [],
  };
}

/** The Signal K container itself. */
function signalkSelf(
  networkMode: string,
  networks: string[],
): MockContainerBehaviour {
  return { inspect: selfInfo(networkMode, networks) };
}

async function bootPlugin(
  containers: Record<string, MockContainerBehaviour>,
  runtime: ContainerRuntimeInfo = PODMAN,
): Promise<{
  api: ContainerManagerApi;
  /** Starts the plugin again, without a stop, on `next`. */
  restart: (next: ContainerRuntimeInfo) => Promise<void>;
  shutdown: () => Promise<void>;
}> {
  _setClientForTesting(
    makeMockClient({
      containers,
      images: { [`${IMAGE}:${TAG}`]: { Id: "sha256:abc", Config: {} } },
    }),
  );
  _setDetectRuntimeForTesting(() => Promise.resolve(runtime));
  // FULL_NAME carries the default namespace, which start() reads from here.
  delete process.env.SIGNALK_CONTAINER_NAMESPACE;
  const dataDir = mkdtempSync(join(tmpdir(), "skc-host-network-"));
  const noop = () => {};
  const plugin = containerManagerPlugin({
    debug: noop,
    error: noop,
    setPluginStatus: noop,
    setPluginError: noop,
    getDataDirPath: () => dataDir,
    config: { configPath: dataDir },
  });
  plugin.start(CONFIG);
  const api = (
    globalThis as { __signalk_containerManager?: ContainerManagerApi }
  ).__signalk_containerManager;
  if (!api) throw new Error("plugin did not expose containerManager API");
  await api.whenReady();
  return {
    api,
    restart: async (next) => {
      _setDetectRuntimeForTesting(() => Promise.resolve(next));
      plugin.start(CONFIG);
      await api.whenReady();
    },
    shutdown: async () => {
      if (plugin.stop) await plugin.stop();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

const savedContainerId = process.env.SIGNALK_CONTAINER_ID;
const savedNamespace = process.env.SIGNALK_CONTAINER_NAMESPACE;

/** Makes this process look like the Signal K container `SELF_ID`. */
function runAsSignalkContainer(): void {
  _setContainerizedForTesting(true);
  process.env.SIGNALK_CONTAINER_ID = SELF_ID;
}

/** Holds `port` on the loopback until the returned server is closed. */
function occupy(port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

afterEach(() => {
  if (savedContainerId === undefined) delete process.env.SIGNALK_CONTAINER_ID;
  else process.env.SIGNALK_CONTAINER_ID = savedContainerId;
  if (savedNamespace === undefined) {
    delete process.env.SIGNALK_CONTAINER_NAMESPACE;
  } else {
    process.env.SIGNALK_CONTAINER_NAMESPACE = savedNamespace;
  }
  _setContainerizedForTesting(null);
  _setClientForTesting(null);
  _setDetectRuntimeForTesting(null);
});

describe("resolveContainerAddress — a container on the host network", () => {
  describe("Signal K on the host", () => {
    afterEach(() => _setContainerizedForTesting(null));

    it("answers on the loopback, where the runtime runs on the host", async () => {
      _setContainerizedForTesting(false);
      const { api, shutdown } = await bootPlugin({
        [FULL_NAME]: managed({ mode: "host" }),
      });
      try {
        await api.ensureRunning(NAME, HOST_NETWORKED);
        assert.equal(
          await api.resolveContainerAddress(NAME, API_PORT),
          BARE_METAL_ANSWER,
        );
      } finally {
        await shutdown();
      }
    });

    it("answers from the live container, without ensureRunning this session", async () => {
      _setContainerizedForTesting(false);
      const { api, shutdown } = await bootPlugin({
        [FULL_NAME]: managed({ mode: "host", running: true }),
      });
      try {
        assert.equal(
          await api.resolveContainerAddress(NAME, API_PORT),
          BARE_METAL_ANSWER,
        );
      } finally {
        await shutdown();
      }
    });

    it("gives no address under rootless Docker, whose host network is RootlessKit's", async () => {
      _setContainerizedForTesting(false);
      const { api, shutdown } = await bootPlugin(
        { [FULL_NAME]: managed({ mode: "host", running: true }) },
        ROOTLESS_DOCKER,
      );
      try {
        assert.equal(await api.resolveContainerAddress(NAME, API_PORT), null);
      } finally {
        await shutdown();
      }
    });

    it("gives no address for Docker whose rootless reading is unknown", async () => {
      _setContainerizedForTesting(false);
      const { api, shutdown } = await bootPlugin(
        { [FULL_NAME]: managed({ mode: "host", running: true }) },
        { ...ROOTLESS_DOCKER, isRootless: null },
      );
      try {
        assert.equal(await api.resolveContainerAddress(NAME, API_PORT), null);
      } finally {
        await shutdown();
      }
    });

    it("gives no address while a wedged container stays on its old network", async () => {
      _setContainerizedForTesting(false);
      const { api, shutdown } = await bootPlugin({
        [FULL_NAME]: managed({
          mode: "bridge",
          running: true,
          refuseStop: true,
        }),
      });
      try {
        await api.ensureRunning(NAME, HOST_NETWORKED);
        assert.equal(await api.resolveContainerAddress(NAME, API_PORT), null);
      } finally {
        await shutdown();
      }
    });

    it("forgets the container once it is stopped", async () => {
      _setContainerizedForTesting(false);
      const { api, shutdown } = await bootPlugin({
        [FULL_NAME]: managed({ mode: "host" }),
      });
      try {
        await api.ensureRunning(NAME, HOST_NETWORKED);
        assert.equal(
          await api.resolveContainerAddress(NAME, API_PORT),
          BARE_METAL_ANSWER,
        );
        await api.stop(NAME);
        assert.equal(await api.resolveContainerAddress(NAME, API_PORT), null);
      } finally {
        await shutdown();
      }
    });

    it("still gives no address for an undeclared port off the host network", async () => {
      _setContainerizedForTesting(false);
      const { api, shutdown } = await bootPlugin({
        [FULL_NAME]: managed({ mode: "bridge" }),
      });
      try {
        await api.ensureRunning(NAME, { image: IMAGE, tag: TAG });
        assert.equal(await api.resolveContainerAddress(NAME, API_PORT), null);
      } finally {
        await shutdown();
      }
    });

    it("drops the published port of an earlier signalkAccessiblePorts start", async () => {
      _setContainerizedForTesting(false);
      const live: Live = { mode: "bridge" };
      const { api, shutdown } = await bootPlugin({
        [FULL_NAME]: managed(live),
      });
      // Held, the declared port is published on the next free one, so the
      // earlier start's address differs from the host-network answer.
      const holder = await occupy(API_PORT).catch(() => null);
      try {
        await api.ensureRunning(NAME, {
          image: IMAGE,
          tag: TAG,
          signalkAccessiblePorts: [API_PORT],
        });
        const published = await api.resolveContainerAddress(NAME, API_PORT);
        assert.notEqual(published, LOOPBACK);
        live.modeOnStart = "host";
        await api.ensureRunning(NAME, HOST_NETWORKED);
        assert.equal(
          await api.resolveContainerAddress(NAME, API_PORT),
          BARE_METAL_ANSWER,
        );
      } finally {
        holder?.close();
        await shutdown();
      }
    });

    it("drops the published port when the switched container cannot be read", async () => {
      _setContainerizedForTesting(false);
      const live: Live = { mode: "bridge" };
      const { api, shutdown } = await bootPlugin({
        [FULL_NAME]: managed(live),
      });
      const holder = await occupy(API_PORT).catch(() => null);
      try {
        await api.ensureRunning(NAME, {
          image: IMAGE,
          tag: TAG,
          signalkAccessiblePorts: [API_PORT],
        });
        assert.notEqual(
          await api.resolveContainerAddress(NAME, API_PORT),
          LOOPBACK,
        );
        live.modeOnStart = "host";
        // ensureRunning's check of the switched container's network fails,
        // and the old address goes anyway.
        live.failInspectAfterStart = NETWORK_CHECK_INSPECT;
        await api.ensureRunning(NAME, HOST_NETWORKED);
        assert.equal(live.failedInspects, 1);
        assert.equal(
          await api.resolveContainerAddress(NAME, API_PORT),
          BARE_METAL_ANSWER,
        );
      } finally {
        holder?.close();
        await shutdown();
      }
    });

    it("drops the published port when the switched container exits at once", async () => {
      _setContainerizedForTesting(false);
      const live: Live = { mode: "bridge" };
      const { api, shutdown } = await bootPlugin({
        [FULL_NAME]: managed(live),
      });
      const holder = await occupy(API_PORT).catch(() => null);
      try {
        await api.ensureRunning(NAME, {
          image: IMAGE,
          tag: TAG,
          signalkAccessiblePorts: [API_PORT],
        });
        assert.notEqual(
          await api.resolveContainerAddress(NAME, API_PORT),
          LOOPBACK,
        );
        live.modeOnStart = "host";
        live.exitOnStart = true;
        await api.ensureRunning(NAME, HOST_NETWORKED);
        assert.equal(await api.resolveContainerAddress(NAME, API_PORT), null);
      } finally {
        holder?.close();
        await shutdown();
      }
    });

    it("asks again after a start that may have found another runtime", async () => {
      _setContainerizedForTesting(false);
      const { api, restart, shutdown } = await bootPlugin({
        [FULL_NAME]: managed({ mode: "host", running: true }),
      });
      try {
        assert.equal(
          await api.resolveContainerAddress(NAME, API_PORT),
          BARE_METAL_ANSWER,
        );
        await restart(ROOTLESS_DOCKER);
        assert.equal(await api.resolveContainerAddress(NAME, API_PORT), null);
      } finally {
        await shutdown();
      }
    });

    it("keeps the published port while a wedged container stays on its old network", async () => {
      _setContainerizedForTesting(false);
      const live: Live = { mode: "bridge" };
      const { api, shutdown } = await bootPlugin({
        [FULL_NAME]: managed(live),
      });
      try {
        await api.ensureRunning(NAME, {
          image: IMAGE,
          tag: TAG,
          signalkAccessiblePorts: [API_PORT],
        });
        const published = await api.resolveContainerAddress(NAME, API_PORT);
        assert.ok(published);
        live.refuseStop = true;
        await api.ensureRunning(NAME, HOST_NETWORKED);
        assert.equal(
          await api.resolveContainerAddress(NAME, API_PORT),
          published,
        );
      } finally {
        await shutdown();
      }
    });
  });

  describe("Signal K in a container", () => {
    it("answers on the loopback when it shares the host network", async () => {
      runAsSignalkContainer();
      const { api, shutdown } = await bootPlugin({
        [FULL_NAME]: managed({ mode: "host" }),
        [SELF_ID]: signalkSelf("host", ["host"]),
      });
      try {
        await api.ensureRunning(NAME, HOST_NETWORKED);
        assert.equal(
          await api.resolveContainerAddress(NAME, API_PORT),
          LOOPBACK,
        );
      } finally {
        await shutdown();
      }
    });

    it("gives no address when it is on a network of its own", async () => {
      runAsSignalkContainer();
      const { api, shutdown } = await bootPlugin({
        [FULL_NAME]: managed({ mode: "host" }),
        [SELF_ID]: signalkSelf("bridge", ["sk-network"]),
      });
      try {
        await api.ensureRunning(NAME, HOST_NETWORKED);
        assert.equal(await api.resolveContainerAddress(NAME, API_PORT), null);
      } finally {
        await shutdown();
      }
    });

    it("gives no address when it cannot find its own container", async () => {
      _setContainerizedForTesting(true);
      delete process.env.SIGNALK_CONTAINER_ID;
      const { api, shutdown } = await bootPlugin({
        [FULL_NAME]: managed({ mode: "host" }),
      });
      try {
        await api.ensureRunning(NAME, HOST_NETWORKED);
        assert.equal(await api.resolveContainerAddress(NAME, API_PORT), null);
      } finally {
        await shutdown();
      }
    });

    it("gives no address when its recorded container does not inspect", async () => {
      runAsSignalkContainer();
      const { api, shutdown } = await bootPlugin({
        [FULL_NAME]: managed({ mode: "host" }),
      });
      try {
        await api.ensureRunning(NAME, HOST_NETWORKED);
        assert.equal(await api.resolveContainerAddress(NAME, API_PORT), null);
      } finally {
        await shutdown();
      }
    });

    it("keeps a known answer and asks again after an unknown one", async () => {
      runAsSignalkContainer();
      // Not found once: an unknown answer, not an error.
      const gone = httpError(`no such container ${SELF_ID}`, HTTP_NOT_FOUND);
      let inspections = 0;
      const { api, shutdown } = await bootPlugin({
        [FULL_NAME]: managed({ mode: "host", running: true }),
        [SELF_ID]: {
          inspect: () =>
            ++inspections === 1
              ? Promise.reject(gone)
              : Promise.resolve(selfInfo("host", ["host"])),
        },
      });
      try {
        assert.equal(await api.resolveContainerAddress(NAME, API_PORT), null);
        assert.equal(
          await api.resolveContainerAddress(NAME, API_PORT),
          LOOPBACK,
        );
        assert.equal(
          await api.resolveContainerAddress(NAME, API_PORT),
          LOOPBACK,
        );
        assert.equal(inspections, 2);
      } finally {
        await shutdown();
      }
    });

    it("does not keep an answer a retired run was still waiting for", async () => {
      runAsSignalkContainer();
      let inspections = 0;
      let release: () => void = () => {};
      const { api, restart, shutdown } = await bootPlugin({
        [FULL_NAME]: managed({ mode: "host", running: true }),
        [SELF_ID]: {
          inspect: () =>
            ++inspections === 1
              ? new Promise((resolve) => {
                  release = () => resolve(selfInfo("host", ["host"]));
                })
              : Promise.resolve(selfInfo("host", ["host"])),
        },
      });
      try {
        const pending = api.resolveContainerAddress(NAME, API_PORT);
        for (let i = 0; i < 100 && inspections === 0; i++) {
          await new Promise((r) => setImmediate(r));
        }
        assert.equal(inspections, 1);
        await restart(PODMAN);
        release();
        await pending;
        assert.equal(
          await api.resolveContainerAddress(NAME, API_PORT),
          LOOPBACK,
        );
        assert.equal(inspections, 2);
      } finally {
        await shutdown();
      }
    });

    it("gives no address, without throwing, when inspecting itself fails", async () => {
      runAsSignalkContainer();
      const { api, shutdown } = await bootPlugin({
        [FULL_NAME]: managed({ mode: "host" }),
        [SELF_ID]: {
          inspect: httpError("API busy", HTTP_INTERNAL_SERVER_ERROR),
        },
      });
      try {
        await api.ensureRunning(NAME, HOST_NETWORKED);
        assert.equal(await api.resolveContainerAddress(NAME, API_PORT), null);
      } finally {
        await shutdown();
      }
    });
  });
});
