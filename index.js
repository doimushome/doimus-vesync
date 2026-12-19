"use strict";

// Doimus plugin for VeSync devices (Levoit, Etekcity). Cloud-only by design:
// the vendor API is the only documented way to reach these devices.

const mapping = require("./vesync");

const MAX_POLL_MS = 60000;
let active = null;
let disposeCommand = null;
let disposeAction = null;
let log = null;

let transport = mapping.createManager;

function __setTransport(factory) {
  transport = factory || mapping.createManager;
}

async function connect(config) {
  const manager = await transport(config);
  await mapping.ensureAuthenticated(manager);
  await manager.getDevices();
  return manager;
}

async function discover(state) {
  state.manager = await connect(state.config);
  const devices = state.manager.devices || [];
  state.byId.clear();
  for (const device of devices) {
    const id = mapping.stableId(device);
    state.byId.set(id, device);
    const registered = mapping.registration(device, id);
    if (registered) state.api.registerDevice(registered);
    if (mapping.deviceKind(device) === "fan") {
      state.api.registerDevice(mapping.sensorRegistration(device, id));
    }
  }
  state.deviceCount = devices.length;
  log("info", `Discovered ${devices.length} VeSync device(s)`);
}

async function pushState(state, id, device) {
  const kind = mapping.deviceKind(device);
  if (kind === "fan") {
    state.api.updateDeviceState(id, mapping.fanState(device));
    const sensor = mapping.sensorState(device);
    const keys = Object.keys(sensor);
    const stale = keys.filter((key) => sensor[key] === null);
    if (stale.length) state.api.updateDeviceState(`${id}_air`, { _remove_state: stale });
    const live = {};
    for (const key of keys) if (sensor[key] !== null) live[key] = sensor[key];
    if (Object.keys(live).length) state.api.updateDeviceState(`${id}_air`, live);
  } else if (kind === "bulb") {
    state.api.updateDeviceState(id, mapping.bulbState(device));
  } else if (kind === "outlet") {
    state.api.updateDeviceState(id, await mapping.outletState(device));
  } else {
    state.api.updateDeviceState(id, { on: device.deviceStatus === "on" });
  }
}

async function refresh(state) {
  if (state.inflight || state.stopped) return;
  state.inflight = true;
  try {
    if (!state.manager) await discover(state);
    for (const [id, device] of state.byId) {
      if (device.update) await device.update();
      await pushState(state, id, device);
    }
    state.backoff = state.baseMs;
  } catch (err) {
    log("warn", `VeSync poll failed: ${err.message}`);
    state.backoff = Math.min(state.backoff * 2, MAX_POLL_MS);
  } finally {
    state.inflight = false;
    schedule(state);
  }
}

function schedule(state) {
  if (state.stopped) return;
  state.timer = setTimeout(() => refresh(state), state.backoff);
  state.timer.unref();
}

function __pollOnce() {
  return active ? refresh(active) : Promise.resolve();
}

let restartTimer = null;

function scheduleRestart() {
  const state = active;
  if (!state || !state.api) return;
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = setTimeout(() => {
    restartTimer = null;
    try {
      const api = state.api;
      const cfg = state.config;
      stop();
      start(cfg, api);
    } catch (err) {
      log && log("error", `VeSync restart after sign-in failed: ${err.message}`);
    }
  }, 500);
  restartTimer.unref();
}

function wireActions(api) {
  return api.onAction(async (action, params = {}) => {
    if (action === "vesync.status") {
      const count = active ? active.deviceCount : 0;
      if (count > 0) return { state: "linked", deviceCount: count };
      return { state: "waiting" };
    }
    if (action === "vesync.login") {
      const username = String(params.username || "").trim();
      const password = String(params.password || "");
      if (!username || !password) {
        return { ok: false, message: "Enter your VeSync email and password, then tap Sign in." };
      }
      const base = (active && active.config) || api.getConfig() || {};
      try {
        const manager = await connect({ ...base, username, password });
        const count = (manager.devices || []).length;
        scheduleRestart();
        return { ok: true, message: `Signed in — ${count} device${count === 1 ? "" : "s"} found.` };
      } catch (err) {
        return { ok: false, message: `VeSync sign-in failed: ${err.message}` };
      }
    }
    if (action !== "testConfig") throw new Error(`unknown action: ${action}`);
    const config = api.getConfig() || {};
    if (!config.username || !config.password) {
      return { ok: false, message: "Enter your VeSync email and password first." };
    }
    try {
      const manager = await connect(config);
      const count = (manager.devices || []).length;
      return { ok: true, message: `Connected — ${count} device${count === 1 ? "" : "s"} found.` };
    } catch (err) {
      return { ok: false, message: `VeSync sign-in failed: ${err.message}` };
    }
  });
}

function start(config, api) {
  log = (level, msg) => api.log(level, `[VeSync] ${msg}`);
  disposeAction = wireActions(api);
  active = {
    api, config, manager: null, byId: new Map(), deviceCount: 0, timer: null,
    baseMs: Math.max(10, Number(config.pollInterval) || 60) * 1000,
    backoff: 0, inflight: false, stopped: true,
  };
  active.backoff = active.baseMs;
  if (!config.username || !config.password) {
    log("error", "Missing VeSync credentials — set them in the plugin config");
    return;
  }

  disposeCommand = api.onCommand(async (id, key, value) => {
    const device = active && active.byId.get(id);
    if (!device) return;
    try {
      await mapping.command(device, key, value);
      await pushState(active, id, device);
    } catch (err) {
      log("error", `Command ${key} failed: ${err.message}`);
    }
  });

  active.stopped = false;
  schedule(active);
}

function setConfig(config) {
  const api = active && active.api;
  if (!api) return;
  stop();
  start(config, api);
}

function stop() {
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  if (active) {
    active.stopped = true;
    if (active.timer) clearTimeout(active.timer);
    active = null;
  }
  if (disposeCommand) { disposeCommand(); disposeCommand = null; }
  if (disposeAction) { disposeAction(); disposeAction = null; }
  log = null;
}

module.exports = { start, setConfig, stop, __setTransport: __setTransport, __pollOnce };
