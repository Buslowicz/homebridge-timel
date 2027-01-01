'use strict';

const { constants } = require('node:fs');
const { open } = require('node:fs/promises');
const { co1Target, validControlBody, validCombinedControlBody } = require('./cwu');
const { isAbsolute } = require('node:path');

const maxCredentialsBytes = 4096;

class CredentialsError extends Error {}

function credentialPair(email, password) {
  if (typeof email !== 'string' || !email.trim() ||
      typeof password !== 'string' || !password.trim()) {
    throw new CredentialsError('Timel credentials require a complete email and password pair.');
  }
  return { email, password };
}

async function readCredentialsFile(path) {
  if (typeof path !== 'string' || !isAbsolute(path) ||
      typeof process.geteuid !== 'function' || !constants.O_NOFOLLOW) {
    throw new CredentialsError('Timel credentials file requires an absolute path and POSIX file protection.');
  }
  let data;
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.uid !== process.geteuid() || (stat.mode & 0o077) ||
          stat.size > maxCredentialsBytes) throw new Error();
      const buffer = Buffer.alloc(maxCredentialsBytes + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, null);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      if (offset > maxCredentialsBytes) throw new Error();
      data = buffer.toString('utf8', 0, offset);
    } finally {
      await file.close();
    }
  } catch {
    throw new CredentialsError('Timel credentials file is inaccessible or fails ownership, type, mode, or size checks.');
  }
  let parsed;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw new CredentialsError('Timel credentials file contains invalid JSON.');
  }
  return credentialPair(parsed?.email, parsed?.password);
}

const sensors = [
  ['BoilerTempAct', 'Boiler', 0, 100],
  ['WeaTempAct', 'Outdoor', -55, 65],
  ['DHWTempAct', 'CWU', 0, 100],
  ['CH1RoomTempAct', 'CO1', -20, 65, { extract: frame => frame.C008 ?? frame.CH1RoomTempAct }],
];

// C108 is the second circuit's room sensor in the Timel web panel.
const co2Sensor = ['CH2RoomTempAct', 'CO2', -20, 65,
  { extract: frame => frame.C108 ?? frame.CH2RoomTempAct, clearWhenUnavailable: true }];

// Timel sends hundredths of a kilogram, the same encoding used by the fuel dashboard.
const fuelReadings = [
  ['Bu24hFuel', 'Fuel Used Last 24 Hours (kg)', 0, 10_000],
  ['BuTotalFuel', 'Total Fuel Used (kg)', 0, 100_000_000],
];
const maxFuelCorrection = 10;
const minFuelCorrection = 0.01;
function validFuelCorrection(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= minFuelCorrection && value <= maxFuelCorrection;
}
function burnerStatus(frame) {
  // The public panel reads the mode and modulation from positions 1–3
  // and 4–6. Require the complete SKZP-02 status and a recognized mode.
  const status = frame.DevStatus;
  if (typeof status !== 'string') return;
  const match = /^(MOD|PRA|STO|CZU|ROZ|WYG|OFF|KON|PAU|STA|DOP)([0-9]{3})[0-9]{3}[01]{5}$/.exec(status);
  if (match && Number(match[2]) <= 100) return match;
}

function modulation(frame) {
  return burnerStatus(frame)?.[2];
}

function burnerHeating(frame) {
  const mode = burnerStatus(frame)?.[1];
  if (mode === 'MOD' || mode === 'PRA') return '1';
  if (mode === 'STO' || mode === 'OFF' || mode === 'CZU') return '0';
}

// Boiler alarm labels and ordering from Timel's public Polish web panel.
const alarmLabels = new Map([
  ['A', 'Przegrzanie kotła'], ['B', 'Przegrzanie palnika'], ['C', 'Zanik płomienia'],
  ['D', 'Błąd czujnika kotła'], ['E', 'Błąd czujnika podajnika'], ['F', 'Błąd czujnika spalin'],
  ['G', 'Błąd czujnika mieszacza'], ['H', 'Błąd czujnika CWU'], ['O', 'Błąd czujnika powrotu'],
  ['P', 'Błąd czujnika pokojowego'], ['R', 'Blokada tłoka'], ['S', 'Blokada tłoka'],
  ['T', 'Błąd rozpalania'], ['U', 'Niski poziom paliwa'], ['X', 'Wysoka temperatura kotła'],
  ['7', 'Brak paliwa'],
]);
const alarmTextMaxBytes = 256;

function alarmCodes(value) {
  // L is a telemetry marker outside the panel's boiler alarm list.
  if (typeof value !== 'string' || (value.length !== 18 && value.length !== 21)) return;
  const seen = new Set(value);
  seen.delete('0');
  seen.delete('L');
  if ([...seen].some(code => !alarmLabels.has(code))) return;
  return [...alarmLabels.keys()].filter(code => seen.has(code));
}

function joinDescriptions(codes) {
  const labels = codes.map(code => alarmLabels.get(code));
  const full = labels.join('; ');
  if (Buffer.byteLength(full) <= alarmTextMaxBytes) return full;
  // Keep complete labels and reserve room for the omission marker.
  while (Buffer.byteLength(labels.join('; ') + '; …') > alarmTextMaxBytes) labels.pop();
  return labels.join('; ') + '; …';
}

// The flue probe is a Timel PT-1000 rated up to 350 °C.
const boilerDiagnostics = [
  ['BoilerTempCmd', 'Boiler Target Temperature (°C)', 0, 100],
  ['ExhaustTempAct', 'Flue Gas Temperature (°C)', 0, 350],
  ['BurnerModulation', 'Burner Modulation (%)', 0, 100,
    { divisor: 1, unit: 'percentage', extract: modulation }],
  ['BurnerHeating', 'Kocioł grzeje', 0, 1, { divisor: 1, boolean: true, extract: burnerHeating }],
  ['BoilerAlarm', 'Alarm kotła', 0, 1, { divisor: 1, boolean: true }],
];
// Configured modes from the public Timel panel, not heating activity.
const dhwModes = new Map([
  ['Still_On', 'Automatyczne'], ['Stop', 'Stop'], ['Timer', 'Program czasowy'],
  ['PumpStillOn', 'Pompa stale wł.'],
]);
const cwuDiagnostics = [
  ['DHWTempCmd', 'Temperatura zadana CWU (°C)', 20, 85, { clearWhenUnavailable: true }],
  ['DHWMode', 'Tryb CWU', undefined, undefined,
    { maxLen: 64, extract: frame => dhwModes.get(frame.DHWMode), clearWhenUnavailable: true }],
];
const co1Diagnostics = [
  ['CH1MixTempAct', 'CO1 Supply Temperature (°C)', 0, 100, { extract: frame => frame.C006 ?? frame.CH1MixTempAct }],
  ['CH1MixTempCmd', 'CO1 Supply Target Temperature (°C)', 0, 100, { extract: frame => frame.C007 ?? frame.CH1MixTempCmd }],
  ['CH1MixValueAct', 'CO1 Mixing Valve Opening (%)', 0, 100, { divisor: 1, unit: 'percentage', extract: frame => frame.C001 ?? frame.CH1MixValueAct }],
  ['CH1RoomTempCom', 'Temperatura komfortowa pokoju CO1 (°C)', 7, 50, { extract: frame => frame[co1Target(frame).wireField], clearWhenUnavailable: true }],
];
const readingDefinitions = [...sensors, co2Sensor, ...fuelReadings,
  ...boilerDiagnostics.filter(([field]) => field !== 'BoilerAlarm'), ...cwuDiagnostics, ...co1Diagnostics];

class Readings {
  values = new Map();

  accept(frame, now) {
    if (frame?.FrameType !== 'SkzpData') return;
    for (const [field, , min, max, { divisor = 100, extract, boolean = false, maxLen, clearWhenUnavailable } = {}] of readingDefinitions) {
      const raw = extract ? extract(frame) : frame[field];
      if (maxLen !== undefined) {
        if (typeof raw === 'string' && Buffer.byteLength(raw) <= maxLen) this.values.set(field, { value: raw, now });
        else this.values.delete(field);
        continue;
      }
      const value = typeof raw === 'string' && /^-?\d+$/.test(raw) ? Number(raw) / divisor : NaN;
      if (value >= min && value <= max) {
        this.values.set(field, { value: boolean ? value === 1 : value, now });
      } else if (boolean || clearWhenUnavailable) {
        // An authoritative frame with unknown status supersedes a prior state.
        this.values.delete(field);
      }
    }
    const codes = alarmCodes(frame.Alarms);
    const fields = {
      BoilerAlarm: codes && codes.length > 0,
      BoilerAlarmCode: codes && (codes.length ? codes.join(', ') : '—'),
      BoilerAlarmDescription: codes && (codes.length ? joinDescriptions(codes) : 'Brak alarmów'),
    };
    for (const [field, value] of Object.entries(fields)) {
      if (value === undefined) this.values.delete(field);
      else this.values.set(field, { value, now });
    }
  }

  get(field, now) {
    const sample = this.values.get(field);
    if (sample && now - sample.now < 180_000) return sample.value;
  }
}

class TimelClient {
  #token;
  #cwuEnabled;
  #co1Enabled;
  #co2Enabled;
  #ranges;
  constructor(id, env = process.env, request = fetch, credentialsFile, cwuEnabled = false, co1Enabled = false, ranges, co2Enabled = false) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id)) throw Error('Invalid controller ID');
    this.id = id;
    this.env = env;
    this.request = request;
    this.credentialsFile = credentialsFile;
    this.#cwuEnabled = cwuEnabled === true;
    this.#co1Enabled = co1Enabled === true;
    this.#co2Enabled = co2Enabled === true;
    this.#ranges = ranges;
  }

  async call(path, options, signal = AbortSignal.timeout(8000)) {
    return this.request('https://e.timel.pl/api/' + path, {
      ...options, redirect: 'error', signal,
    });
  }

  async login() {
    const { email, password } = this.credentialsFile === undefined
      ? credentialPair(this.env.TIMEL_EMAIL, this.env.TIMEL_PASSWORD)
      : await readCredentialsFile(this.credentialsFile);
    const res = await this.call('auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    if (!res.ok) throw Error('Login failed');
    const data = await res.json();
    const token = data?.token ?? data?.access_token ?? data?.accessToken;
    if (typeof token !== 'string' || !token.trim()) throw Error('Missing login token');
    this.#token = token;
  }

  async postCwu(body, signal) {
    return this.#postValidatedControl(body, signal, 'CWU', this.#ranges?.cwu, this.#cwuEnabled);
  }

  async postCo1(body, signal) {
    return this.#postValidatedControl(body, signal, 'CO1', this.#ranges?.co1, this.#co1Enabled);
  }

  async postCo2(body, signal) {
    return this.#postValidatedControl(body, signal, 'CO2', this.#ranges?.co2, this.#co2Enabled);
  }

  async postCombined(body, signal) {
    const enabled = new Set([...(this.#cwuEnabled ? ['CWU'] : []), ...(this.#co1Enabled ? ['CO1'] : [])]);
    const ranges = { CWU: this.#ranges?.cwu, CO1: this.#ranges?.co1 };
    if (!this.#token || !validCombinedControlBody(body, ranges, enabled)) throw Error('Combined write unavailable');
    return this.#postControl(body, signal);
  }

  async #postValidatedControl(body, signal, label, range, enabled) {
    if (!enabled || !this.#token || !validControlBody(label, body, range)) {
      throw Error(`${label} write unavailable`);
    }
    return this.#postControl(body, signal);
  }

  async #postControl(body, signal) {
    const res = await this.call('controllers/' + this.id + '/data', {
      method: 'POST', headers: { Authorization: 'Bearer ' + this.#token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }, signal);
    if (res.status === 401) this.#token = undefined;
    return res.ok;
  }

  async read({ signal, recoverAuth = true } = {}) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!this.#token) {
        if (!recoverAuth) throw Error('Telemetry authentication unavailable');
        await this.login();
      }
      const res = await this.call('controllers/' + this.id + '/data', {
        method: 'GET', headers: { Authorization: 'Bearer ' + this.#token },
      }, signal);
      if (res.status === 401) {
        this.#token = undefined;
        if (!recoverAuth) throw Error('Telemetry authentication failed');
        continue;
      }
      if (!res.ok) throw Error('Telemetry unavailable');
      return res.json();
    }
    throw Error('Telemetry authentication failed');
  }
}

module.exports = { sensors, co2Sensor, fuelReadings, validFuelCorrection, boilerDiagnostics, cwuDiagnostics, co1Diagnostics, alarmTextMaxBytes, Readings, TimelClient, CredentialsError };
