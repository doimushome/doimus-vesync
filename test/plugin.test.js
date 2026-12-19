"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const plugin = require("../index");
const mapping = require("../vesync");

function makeFakeApi() {
  const registered = [];
  const updates = [];
  const logs = [];
  return {
    registered, updates, logs, config: {},
    log(level, msg) { logs.push({ level, msg }); },
    registerDevice(device) { registered.push(device); },
    updateDeviceState(deviceId, state) { updates.push({ deviceId, state }); },
    getConfig() { return this.config; },
    onCommand(handler) { this.commandHandler = handler; return () => { this.commandHandler = null; }; },
    onAction(handler) { this.actionHandler = handler; return () => { this.actionHandler = null; }; },
  };
}

function fakeFan() {
  const calls = [];
  return {
    calls, cid: "fan-1", deviceName: "Levoit Core 400S", deviceType: "Core400S",
    deviceStatus: "on", mode: "auto", speed: 2,
    getMaxFanSpeed: () => 4,
    getSupportedModes: () => ["auto", "sleep", "manual"],
    airQualityLevel: "good", pm1: 3, pm10: 5, filterLife: 80, humidity: 45,
    async update() { calls.push(["update"]); },
    async turnOn() { calls.push(["turnOn"]); this.deviceStatus = "on"; return true; },
    async turnOff() { calls.push(["turnOff"]); this.deviceStatus = "off"; return true; },
    async changeFanSpeed(level) { calls.push(["changeFanSpeed", level]); this.speed = level; return true; },
    async setMode(mode) { calls.push(["setMode", mode]); this.mode = mode; return true; },
  };
}

function fakeOutlet() {
  const calls = [];
  return {
    calls, cid: "plug-1", deviceName: "Etekcity plug", deviceType: "ESW01-EU",
    deviceStatus: "off",
    async update() { calls.push(["update"]); },
    async turnOn() { calls.push(["turnOn"]); this.deviceStatus = "on"; return true; },
    async turnOff() { calls.push(["turnOff"]); this.deviceStatus = "off"; return true; },
    async getEnergyUsage() { return { power: 12, voltage: 230, current: 0.05 }; },
  };
}

function fakeManager(devices, fail = null) {
  const calls = [];
  return {
    devices, calls,
    token: "cached-token",
    isTokenExpired: () => false,
    async login() { calls.push(["login"]); if (fail) throw new Error(fail); },
    async getDevices() {},
  };
}

function setup(config, manager) {
  const api = makeFakeApi();
  api.config = config;
  plugin.__setTransport(() => manager);
  plugin.start(config, api);
  return api;
}

test.afterEach(() => plugin.stop());

test("maps a purifier to an air purifier plus an air-quality device", async () => {
  const fan = fakeFan();
  const api = setup({ username: "user@example.com", password: "secret" }, fakeManager([fan]));
  await plugin.__pollOnce();
  assert.strictEqual(api.registered.length, 2);
  assert.strictEqual(api.registered[0].type, "air_purifier");
  assert.strictEqual(api.registered[1].type, "air_quality");
  assert.strictEqual(api.registered[0].id, "vesync-fan-1");
  assert.ok(api.registered[0].capabilities.includes("rotation_speed"));
  assert.ok(api.updates.some((u) => u.state.pm10 === 5));
});

test("maps an outlet and publishes energy telemetry", async () => {
  const api = setup(
    { username: "user@example.com", password: "secret" },
    fakeManager([fakeOutlet()]),
  );
  await plugin.__pollOnce();
  assert.strictEqual(api.registered[0].type, "outlet");
  assert.strictEqual(api.updates.at(-1).state.power, 12);
});

test("fan speed command is mapped into the library's level range", async () => {
  const fan = fakeFan();
  const api = setup({ username: "user@example.com", password: "secret" }, fakeManager([fan]));
  await plugin.__pollOnce();
  await api.commandHandler("vesync-fan-1", "rotation_speed", 50);
  assert.deepStrictEqual(fan.calls.at(-1), ["changeFanSpeed", 2]);
});

test("commands for unknown devices are ignored", async () => {
  const api = setup({ username: "user@example.com", password: "secret" }, fakeManager([fakeFan()]));
  await plugin.__pollOnce();
  const updates = api.updates.length;
  await api.commandHandler("other-device", "on", true);
  assert.strictEqual(api.updates.length, updates);
});

test("an offline purifier removes stale air-quality values", async () => {
  const fan = fakeFan();
  fan.deviceStatus = "off";
  const api = setup({ username: "user@example.com", password: "secret" }, fakeManager([fan]));
  await plugin.__pollOnce();
  const removals = api.updates.filter((u) => u.deviceId.endsWith("_air") && u.state._remove_state);
  assert.ok(removals.length > 0);
  assert.ok(removals.at(-1).state._remove_state.includes("pm10"));
});

test("a valid cached session avoids a fresh login on poll and config test", async () => {
  const manager = fakeManager([fakeFan()]);
  const api = setup({ username: "user@example.com", password: "secret" }, manager);
  await plugin.__pollOnce();
  await api.actionHandler("testConfig");
  assert.deepStrictEqual(manager.calls.filter((c) => c[0] === "login"), []);
});

test("an expired token logs in once, keeping the same terminal identity", async () => {
  const manager = fakeManager([fakeFan()]);
  manager.isTokenExpired = () => true;
  setup({ username: "user@example.com", password: "secret" }, manager);
  await plugin.__pollOnce();
  assert.strictEqual(manager.calls.filter((c) => c[0] === "login").length, 1);
});

test("the session file keeps the terminal id and stays private", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "doimus-vesync-test-"));
  const previous = process.env.DOIMUS_DATA;
  process.env.DOIMUS_DATA = dir;
  try {
    const store = new mapping.FileSessionStore();
    await store.save({ token: "t", accountId: "a", terminalId: "stable-terminal" });
    const session = await store.load();
    assert.strictEqual(session.terminalId, "stable-terminal");
    assert.strictEqual(fs.statSync(mapping.sessionFile()).mode & 0o777, 0o600);
    await store.clear();
    assert.strictEqual(await store.load(), null);
  } finally {
    if (previous === undefined) delete process.env.DOIMUS_DATA;
    else process.env.DOIMUS_DATA = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("testConfig signs in and counts devices", async () => {
  const api = setup({ username: "user@example.com", password: "secret" }, fakeManager([fakeFan(), fakeOutlet()]));
  const result = await api.actionHandler("testConfig");
  assert.strictEqual(result.ok, true);
  assert.match(result.message, /2 devices/);
});

test("missing credentials are explained and sign-in failures are surfaced", async () => {
  const api = setup({}, fakeManager([]));
  assert.strictEqual(api.registered.length, 0);
  assert.match((await api.actionHandler("testConfig")).message, /email and password/);

  const expired = fakeManager([], "invalid credentials");
  expired.isTokenExpired = () => true;
  const failed = setup(
    { username: "user@example.com", password: "wrong" },
    expired,
  );
  assert.match((await failed.actionHandler("testConfig")).message, /invalid credentials/);
});

test("device identity is stable and derived from the vendor id", () => {
  assert.strictEqual(mapping.stableId({ cid: "abc:123" }), "vesync-abc123");
  assert.strictEqual(mapping.deviceKind(fakeFan()), "fan");
  assert.strictEqual(mapping.deviceKind(fakeOutlet()), "outlet");
});
