'use strict';

const { setTimeout: sleep } = require('node:timers/promises');

const minTarget = 20;
const maxTarget = 60;
const minComfort = 7;
const maxComfort = 30;
const comfortField = 'CH1RoomTempCom';
const co2ComfortField = 'C113';
const defaultCwuRange = Object.freeze({ min: minTarget, max: maxTarget });
const defaultCo1Range = Object.freeze({ min: minComfort, max: maxComfort });
const cwuBounds = Object.freeze({ min: 20, max: 85 });
const co1Bounds = Object.freeze({ min: 7, max: 50 });

function encodeTarget(value, { min, max }, precision) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) return;
  const ticks = Math.round(value * precision);
  if (Math.abs(value * precision - ticks) < 1e-8) return String(ticks * (100 / precision));
}
function normalizeRange(config, prefix, defaults, bounds, precision, warn) {
  const min = config[prefix + 'MinTemp'] === undefined ? defaults.min : config[prefix + 'MinTemp'];
  const max = config[prefix + 'MaxTemp'] === undefined ? defaults.max : config[prefix + 'MaxTemp'];
  if (min < max && encodeTarget(min, bounds, precision) && encodeTarget(max, bounds, precision)) return Object.freeze({ min, max });
  warn?.(`Invalid ${prefix.toUpperCase()} temperature range; using ${defaults.min}–${defaults.max} °C.`);
  return defaults;
}
function temperatureRanges(config = {}, warn) {
  return {
    cwu: normalizeRange(config,'cwu',defaultCwuRange,cwuBounds,1,warn),
    co1: normalizeRange(config,'co1',defaultCo1Range,co1Bounds,10,warn),
    co2: normalizeRange(config,'co2',defaultCo1Range,co1Bounds,10,warn),
  };
}
const cwuProfile = {
  timing: { duplicateAge: 12000 },
  same: (a, b) => a.mode === b.mode && a.target === b.target,
  canWrite: ({ mode }) => modes.has(mode),
  matches: (actual, expected, field) => field === 'DHWMode' ? actual.mode === expected.mode : actual.target === expected.target,
  command(field, value, range) {
    if (field === 'DHWMode' && modes.has(value)) return { DHWMode: value };
    if (field === 'DHWTempCmd' && targetCommand(value, range)) return { DHWTempCmd: targetCommand(value, range) };
  },
  expected: (baseline, field, value) => ({ ...baseline, [field === 'DHWMode' ? 'mode' : 'target']: value }),
  allowed: (baseline, field, value, range) => !(field === 'DHWMode' && value === 'Still_On' &&
    (baseline.target < range.min || baseline.target > range.max)),
  send: (client, body, signal) => client.postCwu(body, signal),
};
function roomProfile(targetField, transport, roomFields) {
  return {
    timing: { duplicateAge: 5000 },
    same: (a, b) => a.roomMode === b.roomMode && a.circuit === b.circuit && a.target === b.target,
    matches: (actual, expected) => actual.circuit === expected.circuit && actual.roomMode === expected.roomMode && actual.target === expected.target,
    canWrite: ({ roomMode, circuit, actual }) => circuit === 'Active' && roomMode === 'Comfort' && actual !== undefined,
    command(field, value, range) {
      if (field !== targetField) return;
      const encoded = comfortCommand(value, range);
      if (encoded) return { [targetField]: encoded };
    },
    expected: (baseline, _field, value) => ({ ...baseline, target: value }),
    allowed: () => true,
    send: (client, body, signal) => client[transport](body, signal),
    targetField,
    roomFields,
  };
}
const co1Profile = roomProfile(comfortField, 'postCo1', frame => {
  // The official web UI chooses the legacy alias only when C013 is absent.
  if (frame.C013 != null || typeof frame.CH1Mode !== 'string' || typeof frame.CH1RoomMode !== 'string') return;
  return { raw: frame.CH1RoomTempAct, roomMode: frame.CH1RoomMode, circuit: frame.CH1Mode, pumpIndex: 10 };
});
const co2Profile = roomProfile(co2ComfortField, 'postCo2', frame => {
  // The Timel panel writes C113 for CO2. Do not guess a writable legacy alias.
  const circuit = (frame.C112 != null || frame.CH2Mode != null) &&
    (frame.C112 == null || ['1','Active'].includes(String(frame.C112))) &&
    (frame.CH2Mode == null || frame.CH2Mode === 'Active') ? 'Active' : 'Other';
  const roomMode = ['2','Comfort'].includes(String(frame.C116)) &&
    (frame.CH2RoomMode == null || frame.CH2RoomMode === 'Comfort') ? 'Comfort' : 'Other';
  return { raw: frame.C108 ?? frame.CH2RoomTempAct, roomMode, circuit, pumpIndex: 11 };
});
const controlProfiles = Object.freeze({ CWU: cwuProfile, CO1: co1Profile, CO2: co2Profile });

function validControlBody(label, body, range) {
  if (!Object.hasOwn(controlProfiles, label) || !body || typeof body !== 'object') return false;
  const keys = Object.keys(body);
  if (keys.length !== 1) return false;
  const [field] = keys;
  const raw = body[field];
  if (typeof raw !== 'string') return false;
  const value = field === 'DHWMode' ? raw : Number(raw) / 100;
  return controlProfiles[label].command(field, value, range)?.[field] === raw;
}
const controllerReadMax = cwuBounds.max;
const maxAge = 45_000;
const reportMaxAge = 90_000;
const modes = new Set(['Stop', 'Still_On']);


function targetCommand(value, range = defaultCwuRange) { return encodeTarget(value, range, 100); }
function comfortCommand(value, range = defaultCo1Range) { return encodeTarget(value, range, 10); }

function parseFrame(frame, device, profile) {
  if (frame?.FrameType !== 'SkzpData' || frame.DevId !== device ||
      typeof frame.DevType !== 'string' || !/^SKZP-02S[ _-]+V?2\.10(?:[ _-]+\d{4}-\d{2}-\d{2})?$/i.test(frame.DevType.trim())) return;
  const time = typeof frame.TimeStamp === 'string' &&
    /^([01]\d|2[0-3])-([0-5]\d)-([0-5]\d)$/.exec(frame.TimeStamp);
  const uptime = typeof frame.UpTime === 'string' &&
    /^(\d{1,5})d([01]?\d|2[0-3])h([0-5]?\d)m([0-5]?\d)s$/.exec(frame.UpTime);
  const number = (raw, min, max) => typeof raw === 'string' && /^\d{1,5}$/.test(raw) &&
    Number(raw) >= min && Number(raw) <= max;
  if (!time || !uptime) return;
  const seconds = ([, h, m, s]) => Number(h) * 3600 + Number(m) * 60 + Number(s);
  const moment = { clock: seconds(time), uptime: Number(uptime[1]) * 86400 + seconds(uptime.slice(1)) };
  // Legacy status packs actuator outputs after the two three-digit percentages.
  // Leave status unknown if the shape differs from the SKZP-02S frame.
  const status = typeof frame.DevStatus === 'string' && /^[A-Z]{3}\d{6}[01]{5}$/.test(frame.DevStatus)
    ? frame.DevStatus : undefined;
  if (profile.roomFields) {
    const fields = profile.roomFields(frame);
    const rawTarget = frame[profile.targetField];
    if (!fields || !number(rawTarget, minComfort * 100, 5000)) return;
    const { raw, roomMode, circuit, pumpIndex } = fields;
    const actual = typeof raw === 'string' && /^-?\d{1,5}$/.test(raw) && Number(raw) >= -2000 && Number(raw) <= 6500
      ? Number(raw) / 100 : undefined;
    return { ...moment, actual, target: Number(rawTarget) / 100, roomMode, circuit,
      pump: status ? status[pumpIndex] === '1' : undefined };
  }
  if (typeof frame.DHWMode !== 'string' || !/^[A-Za-z_0-9]{1,24}$/.test(frame.DHWMode) ||
      !number(frame.DHWTempCmd, minTarget * 100, controllerReadMax * 100) ||
      !number(frame.DHWTempAct, 0, 10000) || !number(frame.BoilerTempAct, 0, 10000)) return;
  return { ...moment, actual: Number(frame.DHWTempAct) / 100, target: Number(frame.DHWTempCmd) / 100, mode: frame.DHWMode, pump: status ? status[12] === "1" : undefined };
}

// CWU continuity uses device-relative seconds and a local monotonic clock.
// A seed is never authoritative. Midnight wraps the clock, never the uptime.
class VerifiedControl {
  anchor;
  verified;
  latestReport;
  lastIssueAt = -Infinity;
  busy = false;
  reason;

  constructor(client, device, profile, range, { now = () => performance.now(), wait = sleep,
    readbackIntervalMs = 5000, timeoutMs = 60000, onIssue = () => {} } = {}) {
    Object.assign(this, { client, device, profile, range, now, wait, readbackIntervalMs, timeoutMs, onIssue });
    this.shutdown = new AbortController();
  }

  stop() { this.shutdown.abort(); }

  observe(frame) {
    if (frame?.FrameType === 'DataToSend' || frame?.FrameType === 'DataSent') return 'echo';
    const parsed = parseFrame(frame, this.device, this.profile);
    if (!parsed) {
      this.verified = undefined;
      this.latestReport = undefined;
      return 'invalid';
    }
    const next = { ...parsed, received: this.now() };
    const old = this.anchor;
    const previous = this.latestReport;
    // Read-only presentation follows the newest structurally valid report.
    // Repeated or older snapshots cannot extend its freshness indefinitely.
    if (!previous || next.uptime > previous.uptime ||
        (next.uptime < previous.uptime && next.uptime < (next.received - previous.received) / 1000 + 4)) {
      this.latestReport = next;
    }
    if (!old || next.received - old.received >= maxAge) {
      this.anchor = next;
      this.verified = undefined;
      return 'seed';
    }
    const elapsed = next.uptime - old.uptime;
    const clock = (next.clock - old.clock + 86400) % 86400;
    const local = (next.received - old.received) / 1000;
    if (elapsed === 0 && clock === 0 && this.profile.same(next, old) && next.actual === old.actual) return 'duplicate';
    if (elapsed <= 0 || Math.abs(clock - elapsed) > 2 || Math.abs(local - elapsed) > 4) {
      this.anchor = elapsed < 0 && next.uptime < local + 4 ? next : undefined;
      this.verified = undefined;
      if (next.received - this.lastIssueAt >= 60000) {
        this.lastIssueAt = next.received;
        this.onIssue({ uptime: elapsed, clock, local: Math.round(local * 10) / 10 });
      }
      return 'discontinuity';
    }
    this.anchor = this.verified = next;
    return 'fresh';
  }

  current() {
    if (this.verified && this.now() - this.verified.received < maxAge) return this.verified;
  }

  reported() {
    if (this.latestReport && this.now() - this.latestReport.received < reportMaxAge) return this.latestReport;
  }

  canRequest(field, value) {
    const baseline = this.current() ?? this.reported();
    return !this.shutdown.signal.aborted && baseline &&
      this.profile.command(field, value, this.range) && this.profile.canWrite(baseline) &&
      this.profile.allowed(baseline, field, value, this.range);
  }

  canSet(field, value) {
    return !this.busy && this.canRequest(field, value);
  }

  async set(field, value, onFrame = () => {}, {
    superseded, force = false, onIssued = () => {}, timeoutMs = this.timeoutMs
  } = {}) {
    const unconfirmed = reason => {
      this.reason = reason;
      return 'unconfirmed';
    };
    if (superseded?.aborted) return 'superseded';
    if (timeoutMs <= 0 || !this.canSet(field, value)) return unconfirmed('no verified supported setting or another command is in progress');
    this.reason = undefined;
    this.busy = true;
    const started = this.now();
    const writeSignal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(Math.ceil(timeoutMs))]);
    const signal = superseded ? AbortSignal.any([writeSignal, superseded]) : writeSignal;
    const read = async () => {
      // Bound each request independently while respecting the overall deadline.
      const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
      const frame = await this.client.read({ signal: requestSignal, recoverAuth: false });
      if (signal.aborted || this.now() - started >= timeoutMs) return 'expired';
      const result = this.observe(frame);
      onFrame(frame, result);
      return result;
    };
    const pause = async ms => this.wait(ms, undefined, { signal });
    try {
      const { duplicateAge } = this.profile.timing;
      // A 30 s ordinary poll can meet the same cloud snapshot again on a tap.
      // Keep the desired HomeKit value while waiting for proof; never make a
      // stale duplicate fresher, relax the clock check, or send on an echo.
      const preflightEnd = started + Math.max(0, Math.min(40000, timeoutMs - 15000));
      let baseline;
      for (;;) {
        const preflight = await read();
        if (superseded?.aborted) return 'superseded';
        if (signal.aborted || preflight === 'expired' || this.now() > preflightEnd || timeoutMs < 15000) return unconfirmed('preflight deadline expired');
        if (preflight === 'invalid' || !this.reported()) return unconfirmed('preflight has no supported controller report');
        const candidate = this.current();
        if (candidate && (preflight === 'fresh' || (preflight === 'duplicate' && this.now() - candidate.received <= duplicateAge))) {
          if (!this.profile.canWrite(candidate)) return unconfirmed('preflight: controller mode or sensor does not permit this setting');
          baseline = candidate;
          break;
        }
        if (this.now() + 2000 > preflightEnd) return unconfirmed('preflight: no timely advancing controller frames; command not sent');
        await pause(2000);
      }
      const expected = this.profile.expected(baseline, field, value);
      if (!force && this.profile.same(expected, baseline)) return 'confirmed';
      if (!this.profile.allowed(baseline, field, value, this.range)) return unconfirmed('stored setpoint is outside the configured range');
      const issuedAt = this.now();
      const body = this.profile.command(field, value, this.range);
      // One command only: delayed snapshots are not permission to resend.
      let acknowledged = false;
      try {
        // Never cancel an in-flight POST merely because the user corrected
        // the desired state. The next POST waits for this request to settle.
        onIssued();
        acknowledged = await this.profile.send(this.client, body,
          AbortSignal.any([writeSignal, AbortSignal.timeout(8000)])) === true;
      } catch {
        // A lost response may still mean the controller accepted the command.
      }
      if (superseded?.aborted) return 'superseded';
      let nextReadAt = this.now() + this.readbackIntervalMs;
      while (!signal.aborted && this.now() - started < timeoutMs) {
        const remaining = timeoutMs - (this.now() - started);
        await pause(Math.min(Math.max(0, nextReadAt - this.now()), remaining));
        if (signal.aborted || this.now() - started >= timeoutMs) break;
        const readStarted = this.now();
        try {
          const result = await read();
          if (result !== 'fresh') continue;
          const actual = this.current();
          const afterSend = actual && actual.uptime - baseline.uptime >
            Math.floor((issuedAt - baseline.received) / 1000);
          if (afterSend && this.profile.matches(actual, expected, field)) return 'confirmed';
        } catch {
          // Keep the pending display until the deadline despite transient read errors.
        } finally {
          nextReadAt = Math.max(readStarted + this.readbackIntervalMs, this.now());
        }
      }
      if (superseded?.aborted) return 'superseded';
      return unconfirmed(acknowledged ? 'no matching controller frame within 60 seconds' : 'command not confirmed within 60 seconds');
    } catch {
      return superseded?.aborted ? 'superseded' : unconfirmed('readback unavailable');
    } finally {
      this.busy = false;
    }
  }
}

class Cwu extends VerifiedControl {
  constructor(client, device, options) { super(client, device, cwuProfile, options?.range ?? defaultCwuRange, options); }
}

class Co1 extends VerifiedControl {
  constructor(client, device, options) { super(client, device, co1Profile, options?.range ?? defaultCo1Range, options); }
}

class Co2 extends VerifiedControl {
  constructor(client, device, options) { super(client, device, co2Profile, options?.range ?? defaultCo1Range, options); }
}

module.exports = { Cwu, Co1, Co2, co2ComfortField, minTarget, maxTarget, minComfort, maxComfort, comfortField, modes, targetCommand, comfortCommand, temperatureRanges, validControlBody };
