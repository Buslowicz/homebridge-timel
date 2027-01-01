'use strict';

const { setTimeout: sleep } = require('node:timers/promises');

const minTarget = 20;
const maxTarget = 60;
const minComfort = 7;
const maxComfort = 30;
const comfortField = 'CH1RoomTempCom';
const codedComfortField = 'C013';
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
  label: 'CWU',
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
    label: targetField === comfortField ? 'CO1' : 'CO2',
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
// Coded fields win by default. Some older SKZP-02S controllers also report
// an independent C013 cloud-panel value. Use the actual named setting only
// with positive evidence from the controller's effective comfort command.
function supportedController(frame) {
  return typeof frame?.DevType === 'string' &&
    /^SKZP-02S[ _-]+V?2\.10(?:[ _-]+\d{4}-\d{2}-\d{2})?$/i.test(frame.DevType.trim());
}
function validComfortRaw(raw) {
  return typeof raw === 'string' && /^\d{1,5}$/.test(raw) &&
    comfortCommand(Number(raw) / 100, co1Bounds) === raw;
}
function roomSensor(raw) {
  return typeof raw === 'string' && /^-?\d{1,5}$/.test(raw) && Number(raw) >= -2000 && Number(raw) <= 6500
    ? Number(raw) / 100 : undefined;
}
function co1Target(frame) {
  const hasCodedTarget = frame.C013 != null;
  const legacyMode = supportedController(frame) && frame.C008 == null && frame.C012 == null && frame.C016 == null &&
    frame.CH1Mode === 'Active' && frame.CH1RoomMode === 'Comfort';
  const legacyAuthority = legacyMode && roomSensor(frame.CH1RoomTempAct) !== undefined &&
    validComfortRaw(frame.CH1RoomTempCom) && frame.CH1RoomTempCmd === frame.CH1RoomTempCom &&
    (!hasCodedTarget || validComfortRaw(frame.C013));
  const legacyMismatch = legacyMode && frame.CH1RoomTempCmd != null && !legacyAuthority;
  const wireField = hasCodedTarget && !legacyAuthority ? codedComfortField : comfortField;
  return { wireField, legacyAuthority, legacyMismatch };
}
const circuitModes = new Map([['0', 'Stop'], ['1', 'Active'], ['2', 'Timer']]);
const roomModes = new Map([['0', 'Off'], ['1', 'Economy'], ['2', 'Comfort'], ['3', 'Timer']]);
function co1Mode(raw, codes) {
  if (typeof raw !== 'string' && !Number.isInteger(raw)) return;
  return codes.get(String(raw)) ?? (typeof raw === 'string' ? raw : undefined);
}
function aliasesAgree(a, b, decode = x => x) {
  return a == null || b == null || decode(a) === decode(b);
}
const co1Base = roomProfile(comfortField, 'postCo1', frame => {
  const target = co1Target(frame);
  return {
    raw: frame.C008 ?? frame.CH1RoomTempAct, pumpIndex: 10,
    circuit: co1Mode(frame.C012 ?? frame.CH1Mode, circuitModes),
    roomMode: co1Mode(frame.C016 ?? frame.CH1RoomMode, roomModes),
    ...target,
    consistent: !target.legacyMismatch && (target.legacyAuthority || aliasesAgree(frame.C013, frame[comfortField])) &&
      aliasesAgree(frame.C008, frame.CH1RoomTempAct) &&
      aliasesAgree(frame.C012, frame.CH1Mode, x => co1Mode(x, circuitModes)) &&
      aliasesAgree(frame.C016, frame.CH1RoomMode, x => co1Mode(x, roomModes)),
  };
});
const co1Profile = {
  ...co1Base,
  same: (a, b) => co1Base.same(a, b) && a.wireField === b.wireField && a.consistent === b.consistent &&
    a.legacyAuthority === b.legacyAuthority && a.legacyMismatch === b.legacyMismatch,
  canWrite: state => state.consistent && co1Base.canWrite(state) && !!comfortCommand(state.target, co1Bounds),
  writeBlockReason(state) {
    if (state.circuit === undefined || state.roomMode === undefined) return 'missing or malformed CO1 mode';
    if (state.circuit !== 'Active' || state.roomMode !== 'Comfort') return 'CO1 not active in Comfort mode';
    if (state.actual === undefined) return 'missing or malformed CO1 room sensor';
    if (state.legacyMismatch) return 'legacy CO1 effective setpoint not corroborated; read-only';
    if (!state.consistent) return 'conflicting coded and legacy CO1 fields; read-only';
    if (!comfortCommand(state.target, co1Bounds)) return 'unsupported CO1 stored setpoint precision';
  },
  matches(actual, expected) {
    return this.canWrite(actual) && actual.wireField === expected.wireField &&
      (!expected.legacyAuthority || actual.legacyAuthority) && co1Base.matches(actual, expected);
  },
  wireBody: (body, baseline) => ({ [baseline.wireField]: body[comfortField] }),
};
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
  // The actual Timel web panel sends this exact two-field Stop payload.
  // No evidence establishes atomic activation or arbitrary cross-circuit writes.
  if (keys.length !== 1 && !(label === 'CWU' && keys.length === 2 &&
      Object.hasOwn(body, 'DHWTempCmd') && body.DHWMode === 'Stop' && Object.hasOwn(body, 'DHWMode'))) return false;
  return keys.every(field => {
    const raw = body[field];
    if (typeof raw !== 'string') return false;
    const value = field === 'DHWMode' ? raw : Number(raw) / 100;
    const logical = label === 'CO1' && field === codedComfortField ? comfortField : field;
    return controlProfiles[label].command(logical, value, range)?.[logical] === raw;
  });
}
// Allow a CWU group plus exactly one CO1 comfort key. CO2 stays separate.
function validCombinedControlBody(body, ranges, enabled) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || !enabled.has('CWU') || !enabled.has('CO1')) return false;
  const groups = { CWU: [], CO1: [] };
  for (const [field, raw] of Object.entries(body)) {
    if (field === 'DHWMode' || field === 'DHWTempCmd') groups.CWU.push([field, raw]);
    else if (field === comfortField || field === codedComfortField) groups.CO1.push([field, raw]);
    else return false;
  }
  return Object.entries(groups).every(([label, entries]) => entries.length && validControlBody(label, Object.fromEntries(entries), ranges[label]));
}
const controllerReadMax = cwuBounds.max;
const maxAge = 45_000;
const reportMaxAge = 90_000;
const modes = new Set(['Stop', 'Still_On']);


function targetCommand(value, range = defaultCwuRange) { return encodeTarget(value, range, 100); }
function comfortCommand(value, range = defaultCo1Range) { return encodeTarget(value, range, 10); }

function parseFrame(frame, device, profile, invalid) {
  const reject = reason => { invalid(reason); };
  if (frame?.FrameType !== 'SkzpData') return reject('missing or unsupported controller frame type');
  if (frame.DevId !== device || !supportedController(frame)) return reject('unsupported controller report');
  const time = typeof frame.TimeStamp === 'string' &&
    /^([01]\d|2[0-3])-([0-5]\d)-([0-5]\d)$/.exec(frame.TimeStamp);
  const uptime = typeof frame.UpTime === 'string' &&
    /^(\d{1,5})d([01]?\d|2[0-3])h([0-5]?\d)m([0-5]?\d)s$/.exec(frame.UpTime);
  const number = (raw, min, max) => typeof raw === 'string' && /^\d{1,5}$/.test(raw) &&
    Number(raw) >= min && Number(raw) <= max;
  if (!time || !uptime) return reject('missing or malformed controller timestamps');
  const seconds = ([, h, m, s]) => Number(h) * 3600 + Number(m) * 60 + Number(s);
  const moment = { clock: seconds(time), uptime: Number(uptime[1]) * 86400 + seconds(uptime.slice(1)) };
  // Legacy status packs actuator outputs after the two three-digit percentages.
  // Leave status unknown if the shape differs from the SKZP-02S frame.
  const status = typeof frame.DevStatus === 'string' && /^[A-Z]{3}\d{6}[01]{5}$/.test(frame.DevStatus)
    ? frame.DevStatus : undefined;
  if (profile.roomFields) {
    const fields = profile.roomFields(frame);
    const rawTarget = frame[fields?.wireField ?? profile.targetField];
    if (!fields) return reject('missing or malformed room report');
    if (!number(rawTarget, minComfort * 100, 5000)) return reject(rawTarget == null ?
      'missing room comfort setpoint' : 'malformed room comfort setpoint');
    const { raw, roomMode, circuit, pumpIndex } = fields;
    const actual = roomSensor(raw);
    return { ...moment, actual, target: Number(rawTarget) / 100, roomMode, circuit,
      ...(fields.wireField ? { wireField: fields.wireField, consistent: fields.consistent,
        legacyAuthority: fields.legacyAuthority, legacyMismatch: fields.legacyMismatch } : {}),
      pump: status ? status[pumpIndex] === '1' : undefined };
  }
  if (typeof frame.DHWMode !== 'string' || !/^[A-Za-z_0-9]{1,24}$/.test(frame.DHWMode) ||
      !number(frame.DHWTempCmd, minTarget * 100, controllerReadMax * 100) ||
      !number(frame.DHWTempAct, 0, 10000) || !number(frame.BoilerTempAct, 0, 10000)) return reject('missing or malformed CWU setting or sensor');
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
    const parsed = parseFrame(frame, this.device, this.profile, reason => { this.invalidReason = reason; });
    if (!parsed) {
      this.verified = undefined;
      this.latestReport = undefined;
      return 'invalid';
    }
    this.invalidReason = undefined;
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

  writeBlockReason(state = this.current() ?? this.reported()) {
    if (this.shutdown.signal.aborted) return 'controller shutdown';
    if (!state) return this.invalidReason ?? (this.latestReport ? 'stale controller report' : 'no controller report');
    return this.profile.writeBlockReason?.(state) ??
      (!this.profile.canWrite(state) ? 'controller mode or sensor does not permit this setting' : undefined);
  }

  requestBlockReason(field, value) {
    if (!this.profile.command(field, value, this.range)) return 'unsupported or out-of-range requested setting';
    const baseline = this.current() ?? this.reported();
    return this.writeBlockReason(baseline) ??
      (!this.profile.allowed(baseline, field, value, this.range) ? 'stored setpoint is outside the configured range' : undefined);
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

  set(field, value, onFrame, options) {
    return this.setBatch({ [field]: value }, onFrame, options);
  }

  setBatch(values, onFrame = () => {}, options) {
    return setCombined([{ control: this, values }], (frame, outcomes) => onFrame(frame, outcomes.get(this)), options);
  }
}

// One verified, serialized transaction, even for multiple opted-in controls.
// A full frame from the shared client must independently prove every field.
async function setCombined(groups, onFrame = () => {}, options = {}) {
  if (!Array.isArray(groups) || !groups.length) return 'unconfirmed';
  const controls = groups.map(group => group.control);
  const primary = controls[0];
  const { superseded, force = false, onIssued = () => {}, timeoutMs = primary.timeoutMs } = options;
  const unconfirmed = reason => {
    for (const control of controls) control.reason = reason;
    return 'unconfirmed';
  };
  if (superseded?.aborted) return 'superseded';
  const plans = groups.map(({control, values}) => {
    const entries = values && typeof values === 'object' && !Array.isArray(values) ? Object.entries(values) : [];
    const body = Object.fromEntries(entries.flatMap(([field, value]) => Object.entries(control.profile.command(field, value, control.range) ?? {})));
    const requiresLegacyAuthority = (control.current() ?? control.reported())?.legacyAuthority === true;
    return {control, entries, body, requiresLegacyAuthority};
  });
  const labels = new Set(controls.map(control => control.profile.label));
  const ranges = Object.fromEntries(controls.map(control => [control.profile.label, control.range]));
  const logicalBody = Object.assign({}, ...plans.map(plan => plan.body));
  if (timeoutMs <= 0 || labels.size !== controls.length ||
      controls.some(control => control.client !== primary.client || control.device !== primary.device) ||
      plans.some(({control, entries, body}) => !entries.length || entries.length !== Object.keys(body).length ||
        !validControlBody(control.profile.label, body, control.range) || !entries.every(([field, value]) => control.canSet(field, value))) ||
      (controls.length > 1 && !validCombinedControlBody(logicalBody, ranges, labels))) {
    for (const {control, entries} of plans) {
      for (const [field, value] of entries) {
        const reason = control.requestBlockReason(field, value);
        if (reason) return unconfirmed(control.profile.label + ': ' + reason);
      }
    }
    return unconfirmed('no verified supported setting or another command is in progress');
  }
  for (const control of controls) { control.reason = undefined; control.busy = true; }
  const started = primary.now();
  const writeSignal = AbortSignal.any([...controls.map(control => control.shutdown.signal), AbortSignal.timeout(Math.ceil(timeoutMs))]);
  const signal = superseded ? AbortSignal.any([writeSignal, superseded]) : writeSignal;
  const read = async () => {
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
    const frame = await primary.client.read({ signal: requestSignal, recoverAuth: false });
    if (signal.aborted || primary.now() - started >= timeoutMs) return;
    const outcomes = new Map(controls.map(control => [control, control.observe(frame)]));
    onFrame(frame, outcomes);
    return outcomes;
  };
  const pause = async ms => primary.wait(ms, undefined, { signal });
  try {
    const preflightEnd = started + Math.max(0, Math.min(40000, timeoutMs - 15000));
    for (;;) {
      const outcomes = await read();
      if (superseded?.aborted) return 'superseded';
      if (signal.aborted || !outcomes || primary.now() > preflightEnd || timeoutMs < 15000) return unconfirmed('preflight deadline expired');
      const invalid = controls.find(control => outcomes.get(control) === 'invalid' || !control.reported());
      if (invalid) return unconfirmed('preflight: ' + invalid.profile.label + ': ' +
        (invalid.writeBlockReason() ?? 'no supported controller report'));
      let ready = true;
      for (const plan of plans) {
        const {control} = plan;
        const result = outcomes.get(control);
        const candidate = control.current();
        if (!candidate || !(result === 'fresh' || (result === 'duplicate' && control.now() - candidate.received <= control.profile.timing.duplicateAge))) {
          ready = false; continue;
        }
        if (!control.profile.canWrite(candidate)) return unconfirmed('preflight: ' + control.profile.label + ': ' +
          (control.writeBlockReason(candidate) ?? 'controller mode or sensor does not permit this setting'));
        if (plan.requiresLegacyAuthority && !candidate.legacyAuthority) {
          return unconfirmed('preflight: legacy CO1 effective setpoint not corroborated');
        }
        plan.baseline = candidate;
      }
      if (ready) break;
      if (primary.now() + 2000 > preflightEnd) return unconfirmed('preflight: no timely advancing controller frames; command not sent');
      await pause(2000);
    }
    for (const plan of plans) {
      const { control, entries, baseline, body } = plan;
      // HAP can supply e.g. 21.700000000000003. Compare with the validated
      // value that will actually be sent, not the floating-point input.
      plan.expected = entries.reduce((state, [field, value]) =>
        control.profile.expected(state, field, typeof value === 'number' ? Number(body[field]) / 100 : value), baseline);
      if (!entries.every(([field, value]) => control.profile.allowed(baseline, field, value, control.range))) return unconfirmed('stored setpoint is outside the configured range');
      plan.issuedAt = control.now();
    }
    if (!force && plans.every(({control, expected, baseline}) => control.profile.same(expected, baseline))) return 'confirmed';
    const body = {};
    for (const { control, body: logical, baseline } of plans) {
      const wire = control.profile.wireBody ? control.profile.wireBody(logical, baseline) : logical;
      if (!validControlBody(control.profile.label, wire, control.range)) return unconfirmed('unsupported controller wire format');
      Object.assign(body, wire);
    }
    if (controls.length > 1 && !validCombinedControlBody(body, ranges, labels)) return unconfirmed('unsupported combined wire format');
    let acknowledged = false;
    try {
      // Do not cancel an in-flight POST merely because a setting was corrected.
      // Never replay it after timeout, partial application, or lost response.
      onIssued();
      const deadline = AbortSignal.any([writeSignal, AbortSignal.timeout(8000)]);
      acknowledged = (controls.length === 1 ? await primary.profile.send(primary.client, body, deadline) :
        await primary.client.postCombined(body, deadline)) === true;
    } catch { /* a lost response may still mean some or all fields applied */ }
    if (superseded?.aborted) return 'superseded';
    let readbackReason = 'no fresh confirming controller frame';
    let nextReadAt = primary.now() + primary.readbackIntervalMs;
    while (!signal.aborted && primary.now() - started < timeoutMs) {
      const remaining = timeoutMs - (primary.now() - started);
      await pause(Math.min(Math.max(0, nextReadAt - primary.now()), remaining));
      if (signal.aborted || primary.now() - started >= timeoutMs) break;
      const readStarted = primary.now();
      try {
        const outcomes = await read();
        if (outcomes) {
          const failures = [];
          for (const {control, entries, baseline, expected, issuedAt} of plans) {
            const actual = control.current();
            const afterSend = actual && actual.uptime - baseline.uptime > Math.floor((issuedAt - baseline.received) / 1000);
            const outcome = outcomes.get(control);
            if (outcome === 'fresh' && afterSend && entries.every(([field]) => control.profile.matches(actual, expected, field))) continue;
            const reason = outcome === 'invalid' ? control.invalidReason :
              outcome !== 'fresh' || !afterSend ? 'no fresh confirming controller frame' :
              control.writeBlockReason(actual) ??
              (expected.legacyAuthority && !actual.legacyAuthority ? 'legacy CO1 effective setpoint not corroborated' :
              expected.wireField && actual.wireField !== expected.wireField ? 'CO1 wire alias changed' : 'controller reported a different setting');
            failures.push(control.profile.label + ': ' + reason);
          }
          if (!failures.length) return 'confirmed';
          readbackReason = failures.join('; ');
        }
      } catch { readbackReason = 'readback unavailable'; /* transient errors do not extend the deadline */ }
      finally { nextReadAt = Math.max(readStarted + primary.readbackIntervalMs, primary.now()); }
    }
    if (superseded?.aborted) return 'superseded';
    return unconfirmed((acknowledged ? 'no matching controller frame within 60 seconds' : 'command not confirmed within 60 seconds') + ': ' + readbackReason);
  } catch {
    return superseded?.aborted ? 'superseded' : unconfirmed('readback unavailable');
  } finally {
    for (const control of controls) control.busy = false;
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

module.exports = { co1Target, Cwu, Co1, Co2, co2ComfortField, minTarget, maxTarget, minComfort, maxComfort, comfortField, modes, targetCommand, comfortCommand, temperatureRanges, validControlBody, validCombinedControlBody, setCombined };
