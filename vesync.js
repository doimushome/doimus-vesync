"use strict";

// Cloud transport for VeSync devices. The vendor protocol lives in the MIT
// `tsvesync` dependency; everything here is Doimus mapping, written independently.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function sessionFile() {
  const dir = process.env.DOIMUS_DATA || path.join(os.homedir(), ".doimus");
  return path.join(dir, "doimus-vesync-session.json");
}

class FileSessionStore {
  async load() {
    try {
      const session = JSON.parse(fs.readFileSync(sessionFile(), "utf8"));
      return session && session.token && session.accountId ? session : null;
    } catch (_) {
      return null;
    }
  }

  async save(session) {
    const file = sessionFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(session), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  async clear() {
    try {
      fs.unlinkSync(sessionFile());
    } catch (_) {
      // Already absent.
    }
  }
}

async function createManager(config) {
  const { VeSync } = require("tsvesync");
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "America/New_York";
  const options = { redact: true, sessionStore: new FileSessionStore() };
  if (config.countryCode) options.countryCode = config.countryCode;
  const manager = new VeSync(config.username, config.password, timeZone, options);
  const session = await options.sessionStore.load();
  if (session) manager.hydrateSession(session);
  return manager;
}

async function ensureAuthenticated(manager) {
  if (manager.token && typeof manager.isTokenExpired === "function" && !manager.isTokenExpired()) {
    return false;
  }
  await manager.login();
  return true;
}

function deviceKind(device) {
  if (typeof device.getMaxFanSpeed === "function" && typeof device.mode === "string") return "fan";
  if (typeof device.getBrightness === "function") return "bulb";
  if (typeof device.getEnergyUsage === "function") return "outlet";
  return "switch";
}

function stableId(device) {
  const key = device.cid || device.uuid || device.macId;
  return `vesync-${String(key).replace(/[^a-zA-Z0-9_-]/g, "")}`;
}

function fanState(device) {
  const on = device.deviceStatus === "on";
  const speed = Number(device.speed) || 0;
  const max = Number(device.getMaxFanSpeed()) || 4;
  return {
    on,
    active: on && speed > 0,
    mode: device.mode || "manual",
    rotation_speed: max > 0 ? Math.round((speed / max) * 100) : 0,
  };
}

function numberOrNull(value) {
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function sensorState(device) {
  const live = device.deviceStatus === "on";
  const filterLife = numberOrNull(device.filterLife);
  return {
    air_quality: live && device.airQualityLevel ? String(device.airQualityLevel) : null,
    pm25: live ? numberOrNull(device.pm1) : null,
    pm10: live ? numberOrNull(device.pm10) : null,
    filter_life: live && filterLife && filterLife > 0 ? filterLife : null,
    humidity: live ? numberOrNull(device.humidity) : null,
  };
}

function bulbState(device) {
  return {
    on: device.deviceStatus === "on",
    brightness: device.getBrightness(),
    color_temp: device.getColorTempKelvin ? device.getColorTempKelvin() : null,
  };
}

async function outletState(device) {
  const state = { on: device.deviceStatus === "on" };
  try {
    const energy = await device.getEnergyUsage();
    if (energy) {
      for (const key of ["power", "voltage", "current"]) {
        if (energy[key] !== undefined && energy[key] !== null) state[key] = Number(energy[key]);
      }
    }
  } catch (_) {
    // Energy is optional; the on/off state still comes from the device list.
  }
  return state;
}

function fanDescriptor(device) {
  const modes = device.getSupportedModes ? device.getSupportedModes() : [];
  return {
    ui: {
      sections: [
        {
          title: "Air treatment",
          rows: [
            { type: "toggle", key: "on", label: "On/Off" },
            ...(modes.length
              ? [{ type: "segment", key: "mode", label: "Mode", options: modes.map((m) => ({ value: String(m), label: String(m) })) }]
              : []),
            { type: "slider", key: "rotation_speed", label: "Fan speed", min: 0, max: 100, step: 25, unit: "%" },
          ],
        },
      ],
    },
  };
}

function registration(device, id) {
  const kind = deviceKind(device);
  if (kind === "fan") {
    return {
      id,
      name: device.deviceName,
      type: "air_purifier",
      capabilities: ["on", "mode", "rotation_speed"],
      state: fanState(device),
      metadata: fanDescriptor(device),
    };
  }
  if (kind === "bulb") {
    return {
      id,
      name: device.deviceName,
      type: "light",
      capabilities: ["on", "brightness", "color_temp"],
      state: bulbState(device),
    };
  }
  if (kind === "outlet") {
    return {
      id,
      name: device.deviceName,
      type: "outlet",
      capabilities: ["on", "power", "voltage", "current"],
      state: { on: device.deviceStatus === "on" },
    };
  }
  return {
    id,
    name: device.deviceName,
    type: "switch",
    capabilities: ["on"],
    state: { on: device.deviceStatus === "on" },
  };
}

function sensorRegistration(device, id) {
  return {
    id: `${id}_air`,
    name: `${device.deviceName} air quality`,
    type: "air_quality",
    capabilities: ["air_quality", "pm25", "pm10", "filter_life", "humidity"],
    state: sensorState(device),
    metadata: {
      activity: {
        pm25: { label: "PM1", threshold: 2 },
        pm10: { label: "PM10", threshold: 2 },
        filter_life: { label: "Filter life", threshold: 1 },
      },
    },
  };
}

async function command(device, key, value) {
  if (typeof device.turnOn !== "function" || typeof device.turnOff !== "function") {
    return false;
  }
  if (key === "on") {
    return value ? device.turnOn() : device.turnOff();
  }
  if (key === "rotation_speed" && typeof device.changeFanSpeed === "function") {
    const max = Number(device.getMaxFanSpeed()) || 4;
    const level = Math.max(1, Math.min(max, Math.round((Number(value) / 100) * max)));
    return device.changeFanSpeed(level);
  }
  if (key === "mode" && typeof device.setMode === "function") {
    return device.setMode(String(value));
  }
  if (key === "brightness" && typeof device.setBrightness === "function") {
    return device.setBrightness(Number(value));
  }
  if (key === "color_temp" && typeof device.setColorTemperature === "function") {
    return device.setColorTemperature(Number(value));
  }
  return false;
}

module.exports = {
  createManager, ensureAuthenticated, FileSessionStore, sessionFile,
  deviceKind, stableId, fanState, sensorState, bulbState, outletState,
  registration, sensorRegistration, command,
};
