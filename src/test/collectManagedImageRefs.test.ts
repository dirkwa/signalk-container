import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { collectManagedImageRefs } from "../containers.js";
import type { ContainerRuntimeInfo } from "../types.js";
import {
  makeMockClient,
  storageCorrupt500 as corrupt500,
} from "./helpers/mockClient.js";

const docker: ContainerRuntimeInfo = {
  runtime: "docker",
  version: "27.0.0",
  isPodmanDockerShim: false,
};

const manifests: Array<{ containers: Record<string, { image: string }> }> = [
  { containers: { questdb: { image: "questdb/questdb" } } },
  { containers: { grafana: { image: "grafana/grafana" } } },
];

describe("collectManagedImageRefs", () => {
  it("returns the running image id for every healthy container", async () => {
    const client = makeMockClient({
      containers: {
        "sk-questdb": { inspect: { Image: "sha256:live-questdb" } },
        "sk-grafana": { inspect: { Image: "sha256:live-grafana" } },
      },
    });
    const refs = await collectManagedImageRefs(
      docker,
      manifests,
      () => {},
      client,
    );
    assert.deepEqual(refs, [
      { image: "questdb/questdb", runningImageId: "sha256:live-questdb" },
      { image: "grafana/grafana", runningImageId: "sha256:live-grafana" },
    ]);
  });

  it("reads the container's image even when an image shares the container's name", async () => {
    // A local image tagged "sk-questdb" must not shadow the container:
    // the ref anchors what the container actually runs, not a lookalike.
    const client = makeMockClient({
      containers: {
        "sk-questdb": { inspect: { Image: "sha256:live-questdb" } },
        "sk-grafana": { inspect: { Image: "sha256:live-grafana" } },
      },
      images: { "sk-questdb": { Id: "sha256:decoy-image" } },
    });
    const refs = await collectManagedImageRefs(
      docker,
      manifests,
      () => {},
      client,
    );
    assert.equal(refs[0].runningImageId, "sha256:live-questdb");
  });

  it("degrades a corrupt container to runningImageId null instead of aborting (issue #219)", async () => {
    // One container's storage is corrupt — its inspect 500s. The whole
    // refs list must still be produced; the corrupt entry becomes
    // unanchored (null), which the reaper treats as "keep every version".
    const client = makeMockClient({
      containers: {
        "sk-questdb": { inspect: { Image: "sha256:live-questdb" } },
        "sk-grafana": { inspect: () => Promise.reject(corrupt500()) },
      },
    });
    const debugLines: string[] = [];
    const refs = await collectManagedImageRefs(
      docker,
      manifests,
      (m) => debugLines.push(m),
      client,
    );
    assert.deepEqual(refs, [
      { image: "questdb/questdb", runningImageId: "sha256:live-questdb" },
      { image: "grafana/grafana", runningImageId: null },
    ]);
    assert.ok(
      debugLines.some((l) => l.includes("keeping all versions")),
      `expected a keep-all debug line, got: ${debugLines.join(" | ")}`,
    );
  });

  it("marks a missing container gone, and keeps none of its repo once its owner is uninstalled", async () => {
    const client = makeMockClient({
      containers: {
        "sk-questdb": { inspect: { Image: "sha256:live-questdb" } },
      },
    });
    const refs = await collectManagedImageRefs(
      docker,
      [
        { containers: { grafana: { image: "grafana/grafana" } } },
        {
          ownerUninstalled: true,
          containers: { whisper: { image: "rhasspy/wyoming-whisper" } },
        },
      ],
      () => {},
      client,
    );
    assert.deepEqual(refs, [
      { image: "grafana/grafana", runningImageId: null, containerGone: true },
      {
        image: "rhasspy/wyoming-whisper",
        runningImageId: null,
        containerGone: true,
        keep: 0,
      },
    ]);
  });

  it("keeps the repos of an uninstalled owner whose container still exists", async () => {
    const client = makeMockClient({
      containers: {
        "sk-whisper": { inspect: { Image: "sha256:live-whisper" } },
      },
    });
    const refs = await collectManagedImageRefs(
      docker,
      [
        {
          ownerUninstalled: true,
          containers: { whisper: { image: "rhasspy/wyoming-whisper" } },
        },
      ],
      () => {},
      client,
    );
    assert.deepEqual(refs, [
      {
        image: "rhasspy/wyoming-whisper",
        runningImageId: "sha256:live-whisper",
      },
    ]);
  });

  it("lists the repos a container ran from before, to keep none of them", async () => {
    const client = makeMockClient({
      containers: {
        "sk-zigbee2mqtt": { inspect: { Image: "sha256:live-z2m" } },
      },
    });
    const refs = await collectManagedImageRefs(
      docker,
      [
        {
          containers: {
            zigbee2mqtt: {
              image: "ghcr.io/tostmann/zigbee2mqtt-esp32",
              retiredImages: ["ghcr.io/koenkk/zigbee2mqtt"],
            },
          },
        },
      ],
      () => {},
      client,
    );
    assert.deepEqual(refs, [
      {
        image: "ghcr.io/tostmann/zigbee2mqtt-esp32",
        runningImageId: "sha256:live-z2m",
      },
      {
        image: "ghcr.io/koenkk/zigbee2mqtt",
        runningImageId: "sha256:live-z2m",
        keep: 0,
      },
    ]);
  });

  it("anchors a gone container on the image of its declared tag", async () => {
    const client = makeMockClient({
      containers: {},
      images: {
        "ghcr.io/dirkwa/signalk-tailscale-server:latest": {
          Id: "sha256:declared",
        },
      },
    });
    const refs = await collectManagedImageRefs(
      docker,
      [
        {
          containers: {
            "tailscale-server": {
              image: "ghcr.io/dirkwa/signalk-tailscale-server",
              declaredTag: "latest",
            },
          },
        },
      ],
      () => {},
      client,
    );
    assert.deepEqual(refs, [
      {
        image: "ghcr.io/dirkwa/signalk-tailscale-server",
        runningImageId: "sha256:declared",
        containerGone: true,
      },
    ]);
  });

  it("keeps a gone container's repo whole when its declared image cannot be read", async () => {
    const client = makeMockClient({
      containers: {},
      images: { "grafana/grafana:latest": corrupt500() },
    });
    const refs = await collectManagedImageRefs(
      docker,
      [
        {
          containers: {
            grafana: { image: "grafana/grafana", declaredTag: "latest" },
          },
        },
      ],
      () => {},
      client,
    );
    assert.deepEqual(refs, [
      { image: "grafana/grafana", runningImageId: null },
    ]);
  });

  it("skips a retired repo that only differs from the current one in spelling", async () => {
    const client = makeMockClient({
      containers: { "sk-mosquitto": { inspect: { Image: "sha256:live" } } },
    });
    const refs = await collectManagedImageRefs(
      docker,
      [
        {
          containers: {
            mosquitto: {
              image: "docker.io/library/eclipse-mosquitto",
              retiredImages: ["eclipse-mosquitto"],
            },
          },
        },
      ],
      () => {},
      client,
    );
    assert.deepEqual(refs, [
      {
        image: "docker.io/library/eclipse-mosquitto",
        runningImageId: "sha256:live",
      },
    ]);
  });
});
