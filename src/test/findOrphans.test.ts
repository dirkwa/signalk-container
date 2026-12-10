import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  findOrphans,
  isUninstalledOwner,
  markUninstalledOwners,
  type OrphanCheckInput,
} from "../orphans.js";

function input(overrides: Partial<OrphanCheckInput> = {}): OrphanCheckInput {
  return {
    owners: new Map([
      ["whisper", "signalk-wyoming"],
      ["mayara-server", "mayara-server-signalk-plugin"],
    ]),
    present: ["whisper", "mayara-server"],
    installedPluginIds: new Set(["mayara-server-signalk-plugin"]),
    claimed: new Set(),
    packageInstalled: () => false,
    ...overrides,
  };
}

describe("findOrphans", () => {
  it("flags a container whose recorded owner is not installed", () => {
    assert.deepEqual(findOrphans(input()), [
      { name: "whisper", owner: "signalk-wyoming" },
    ]);
  });

  it("flags nothing when the server cannot list its plugins", () => {
    assert.deepEqual(findOrphans(input({ installedPluginIds: null })), []);
  });

  it("flags nothing when the plugin list is empty", () => {
    // An empty list says nothing about what is installed; trusting it would
    // flag every container.
    assert.deepEqual(findOrphans(input({ installedPluginIds: new Set() })), []);
  });

  it("leaves a container with no recorded owner alone", () => {
    assert.deepEqual(findOrphans(input({ present: ["questdb"] })), []);
  });

  it("leaves a container its owner brought up this session alone", () => {
    assert.deepEqual(findOrphans(input({ claimed: new Set(["whisper"]) })), []);
  });

  it("treats an owner recorded by package name as installed", () => {
    assert.deepEqual(
      findOrphans(
        input({ packageInstalled: (name) => name === "signalk-wyoming" }),
      ),
      [],
    );
  });

  it("only considers containers that are on the runtime", () => {
    assert.deepEqual(findOrphans(input({ present: ["mayara-server"] })), []);
  });
});

describe("isUninstalledOwner", () => {
  const installed = new Set(["mayara-server-signalk-plugin"]);
  const noPackage = () => false;

  it("is true for an owner neither listed nor installed as a package", () => {
    assert.equal(
      isUninstalledOwner("signalk-wyoming", installed, noPackage),
      true,
    );
  });

  it("is false for a listed plugin or an installed package", () => {
    assert.equal(
      isUninstalledOwner("mayara-server-signalk-plugin", installed, noPackage),
      false,
    );
    assert.equal(
      isUninstalledOwner("signalk-wyoming", installed, () => true),
      false,
    );
  });

  it("is false when the server gives no list or an empty one", () => {
    assert.equal(isUninstalledOwner("signalk-wyoming", null, noPackage), false);
    assert.equal(
      isUninstalledOwner("signalk-wyoming", new Set(), noPackage),
      false,
    );
  });
});

describe("markUninstalledOwners", () => {
  const manifests = [
    { pluginId: "signalk-wyoming" },
    { pluginId: "mayara-server-signalk-plugin" },
    { pluginId: "signalk-packaged" },
    { pluginId: "container:grafana" },
  ];
  const installed = new Set(["mayara-server-signalk-plugin"]);
  const packaged = (name: string) => name === "signalk-packaged";

  it("flags only real owners that are neither loaded nor installed as a package", () => {
    assert.deepEqual(
      markUninstalledOwners(manifests, installed, packaged, "container:").map(
        (m) => [m.pluginId, m.ownerUninstalled],
      ),
      [
        ["signalk-wyoming", true],
        ["mayara-server-signalk-plugin", false],
        ["signalk-packaged", false],
        ["container:grafana", false],
      ],
    );
  });

  it("flags nothing when the server cannot say what is installed", () => {
    for (const list of [null, new Set<string>()]) {
      assert.ok(
        markUninstalledOwners(manifests, list, packaged, "container:").every(
          (m) => !m.ownerUninstalled,
        ),
      );
    }
  });
});
