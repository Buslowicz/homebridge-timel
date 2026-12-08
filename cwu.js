'use strict';

const { setTimeout: sleep } = require('node:timers/promises');

const minTarget = 20;
const maxTarget = 60;
const controllerReadMax = 85;
const maxAge = 45_000;
const modes = new Set(['Stop', 'Still_On']);
const sameCommandState = (a, b) => a.mode === b.mode && a.target === b.target;

function targetCommand(value) {
  if (Number.isInteger(value) && value >= minTarget && value <= maxTarget) return String(value * 100);
}

function parseFrame(frame, device) {
  if (frame?.FrameType !== 'SkzpData' || frame.DevId !== device ||
      typeof frame.DevType !== 'string' || !/^SKZP-02S[ _-]+V?2\.10$/i.test(frame.DevType.trim())) return;
  const time = typeof frame.TimeStamp === 'string' &&
    /^([01]\d|2[0-3])-([0-5]\d)-([0-5]\d)$/.exec(frame.TimeStamp);
  const uptime = typeof frame.UpTime === 'string' &&
    /^(\d{1,5})d([01]?\d|2[0-3])h([0-5]?\d)m([0-5]?\d)s$/.exec(frame.UpTime);
  const number = (raw, min, max) => typeof raw === 'string' && /^\d{1,5}$/.test(raw) &&
    Number(raw) >= min && Number(raw) <= max;
  if (!time || !uptime || typeof frame.DHWMode !== 'string' || !/^[A-Za-z_0-9]{1,24}$/.test(frame.DHWMode) ||
      !number(frame.DHWTempCmd, minTarget * 100, controllerReadMax * 100) ||
      !number(frame.DHWTempAct, 0, 10000) || !number(frame.BoilerTempAct, 0, 10000)) return;
  const seconds = ([, h, m, s]) => Number(h) * 3600 + Number(m) * 60 + Number(s);
  return { clock: seconds(time), uptime: Number(uptime[1]) * 86400 + seconds(uptime.slice(1)),
    actual: Number(frame.DHWTempAct) / 100, target: Number(frame.DHWTempCmd) / 100, mode: frame.DHWMode };
}

// CWU continuity uses device-relative seconds and a local monotonic clock.
// A seed is never authoritative. Midnight wraps the clock, never the uptime.
class Cwu {
  anchor;
  verified;
  busy = false;
  revision = 0;
  conflict = false;

  constructor(client, device, { now = () => performance.now(), wait = sleep,
    settleMs = 1600, timeoutMs = 7500 } = {}) {
    Object.assign(this, { client, device, now, wait, settleMs, timeoutMs });
    this.shutdown = new AbortController();
  }

  stop() { this.shutdown.abort(); }

  observe(frame) {
    if (frame?.FrameType === 'DataToSend' || frame?.FrameType === 'DataSent') return 'echo';
    const parsed = parseFrame(frame, this.device);
    if (!parsed) {
      this.verified = undefined;
      return 'invalid';
    }
    const next = { ...parsed, received: this.now() };
    const old = this.anchor;
    if (!old || next.received - old.received >= maxAge) {
      this.anchor = next;
      this.verified = undefined;
      return 'seed';
    }
    const elapsed = next.uptime - old.uptime;
    const clock = (next.clock - old.clock + 86400) % 86400;
    const local = (next.received - old.received) / 1000;
    if (elapsed === 0 && clock === 0 && sameCommandState(next, old) && next.actual === old.actual) return 'duplicate';
    if (elapsed <= 0 || Math.abs(clock - elapsed) > 2 || Math.abs(local - elapsed) > 4) {
      this.anchor = elapsed < 0 && next.uptime < local + 4 ? next : undefined;
      this.verified = undefined;
      return 'discontinuity';
    }
    this.anchor = this.verified = next;
    return 'fresh';
  }

  current() {
    if (this.verified && this.now() - this.verified.received < maxAge) return this.verified;
  }

  async set(field, value) {
    if (this.busy) {
      this.conflict = true;
      return 'unconfirmed';
    }
    const body = field === 'DHWMode' && modes.has(value) ? { DHWMode: value }
      : field === 'DHWTempCmd' && targetCommand(value) ? { DHWTempCmd: targetCommand(value) } : undefined;
    if (!body || !this.current() || this.shutdown.signal.aborted) return 'unconfirmed';
    this.busy = true;
    this.revision++;
    this.conflict = false;
    const started = this.now();
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(this.timeoutMs)]);
    const read = async () => this.observe(await this.client.read({ signal, recoverAuth: false }));
    const pause = async ms => this.wait(ms, undefined, { signal });
    let issuedAt;
    let issuedAgainst;
    const post = async () => {
      issuedAt = this.now();
      issuedAgainst = this.current();
      try { return await this.client.postCwu(body, signal) === true; } catch { return false; }
    };
    try {
      const preflight = await read();
      const baseline = this.current();
      if (!baseline || !modes.has(baseline.mode) || this.conflict || signal.aborted ||
          (preflight !== 'fresh' && !(preflight === 'duplicate' && this.now() - baseline.received <= 5000))) {
        return 'unconfirmed';
      }
      const expected = { ...baseline, [field === 'DHWMode' ? 'mode' : 'target']: value };
      if (sameCommandState(expected, baseline)) return 'confirmed';
      // A pre-existing out-of-range setpoint is kept as telemetry. Never
      // turn that stored setpoint on as a side effect of enabling CWU.
      if (field === 'DHWMode' && value === 'Still_On' && baseline.target > maxTarget) return 'unconfirmed';
      let eligible = await post();
      let retried = false;
      await pause(this.settleMs);
      for (let attempt = 0; attempt < 8 && !signal.aborted; attempt++) {
        const result = await read();
        if (result === 'discontinuity' || result === 'seed') return 'unconfirmed';
        if (result === 'fresh') {
          const actual = this.current();
          // A relative uptime must advance far enough to locate the
          // sample after this send even with the clock offset.
          const afterSend = actual.uptime - issuedAgainst.uptime >
            Math.floor((issuedAt - issuedAgainst.received) / 1000);
          if (!afterSend) {
            eligible = false;
            await pause(400);
            continue;
          }
          if (retried) return 'reconciled';
          if (sameCommandState(actual, expected)) return 'confirmed';
          if (!sameCommandState(actual, baseline) || !eligible || this.conflict || signal.aborted) {
            return 'unconfirmed';
          }
          if (this.now() - started + this.settleMs + 750 >= this.timeoutMs) return 'unconfirmed';
          retried = true;
          await post();
          await pause(this.settleMs);
          continue;
        }
        if (result !== 'echo') eligible = false;
        await pause(400);
      }
      return 'unconfirmed';
    } catch {
      return 'unconfirmed';
    } finally {
      this.busy = false;
    }
  }
}

module.exports = { Cwu, minTarget, maxTarget, modes, targetCommand };
