'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Cwu, targetCommand } = require('./cwu');
const { TimelClient } = require('./telemetry');

const device = 'fixture-cwu';
const base = {
  FrameType: 'SkzpData', DevType: 'SKZP-02S V2.10', DevId: device,
  DHWMode: 'Stop', DHWTempCmd: '4700', DHWTempAct: '4100', BoilerTempAct: '6200',
};
function sample(sec, changes = {}, utc = 86398 + sec, up = 100 + sec) {
  const hhmmss = new Date(((utc + 86400) % 86400) * 1000).toISOString().slice(11, 19).replaceAll(':', '-');
  return { ...base, TimeStamp: hhmmss, UpTime: `0d0h${Math.floor(up / 60)}m${up % 60}s`, ...changes };
}

function setup(reads = [], acknowledgments = []) {
  let now = 0;
  const posts = [];
  const cwu = new Cwu({
    async read({ signal, recoverAuth }) {
      assert.ok(signal instanceof AbortSignal);
      assert.equal(recoverAuth, false);
      const next = reads.shift();
      if (next instanceof Error) throw next;
      return next;
    },
    async postCwu(body, signal) {
      assert.ok(signal instanceof AbortSignal);
      posts.push(body);
      const next = acknowledgments.shift();
      if (next instanceof Error) throw next;
      return next ?? true;
    },
  }, device, { now: () => now, wait: async ms => { now += ms; } });
  const advance = ms => { now += ms; };
  const prime = (changes = {}) => {
    assert.equal(cwu.observe(sample(0, changes)), 'seed');
    advance(1000);
    assert.equal(cwu.observe(sample(1, changes)), 'fresh');
  };
  return { cwu, advance, posts, prime };
}

test('freshness follows uptime and midnight without using receipt wall time', () => {
  const { cwu, advance } = setup();
  assert.equal(cwu.observe(sample(0, {}, 86399)), 'seed');
  assert.equal(cwu.current(), undefined);
  advance(1000);
  assert.equal(cwu.observe(sample(1, {}, 0)), 'fresh');
  assert.equal(cwu.observe(sample(1, {}, 0)), 'duplicate');
  advance(45_000);
  assert.equal(cwu.current(), undefined);
  assert.equal(cwu.observe(sample(1, {}, 0)), 'seed');
  assert.equal(cwu.current(), undefined);
});

test('replay, mismatched clock and reboot discard readiness', () => {
  for (const invalid of [sample(0), sample(2, {}, 25), sample(2, {}, 10000, 1)]) {
    const { cwu, prime, advance } = setup();
    prime();
    advance(1000);
    assert.equal(cwu.observe(invalid), 'discontinuity');
    assert.equal(cwu.current(), undefined);
  }
});

test('one-field mode and target writes accept authoritative readback with optional echoes', async () => {
  for (const [field, value, change] of [
    ['DHWMode', 'Still_On', { DHWMode: 'Still_On' }],
    ['DHWTempCmd', 49, { DHWTempCmd: '4900' }],
  ]) {
    for (const echo of [[], [{ FrameType: 'DataToSend' }, { FrameType: 'DataSent' }]]) {
      const { cwu, prime, posts } = setup([sample(1), ...echo, sample(3, change)]);
      prime();
      assert.equal(await cwu.set(field, value), 'confirmed');
      assert.deepEqual(posts, [change]);
    }
  }
});

test('one settled old full reading allows one resend and next full reading is authoritative', async () => {
  const { cwu, prime, posts } = setup([sample(1), sample(3), sample(4, { DHWTempCmd: '5100' })]);
  prime();
  assert.equal(await cwu.set('DHWTempCmd', 49), 'reconciled');
  assert.equal(cwu.current().target, 51);
  assert.deepEqual(posts, [{ DHWTempCmd: '4900' }, { DHWTempCmd: '4900' }]);
});

test('no second POST for timeout, invalid data, duplicate, restart or an unrelated change', async () => {
  const original = sample(1);
  for (const [reads, acknowledgment] of [
    [[sample(3)], new Error('timeout')], [[sample(3)], false],
    [[sample(1), sample(3)], true], [[sample(3, { BoilerTempAct: undefined }), sample(4)], true],
    [[sample(3, {}, 20, 1)], true], [[sample(3, { DHWTempCmd: '5000' })], true],
    [[new Error('offline')], true],
  ]) {
    const { cwu, prime, posts } = setup([original, ...reads], [acknowledgment]);
    prime();
    assert.equal(await cwu.set('DHWMode', 'Still_On'), 'unconfirmed');
    assert.equal(posts.length, 1);
  }
});

test('schedule, unsupported firmware, invalid target and missing precondition block writes', async () => {
  const changes = { DHWMode: 'Timer' };
  const { cwu, prime, posts } = setup([sample(1, changes), sample(1, changes)]);
  prime(changes);
  assert.equal(await cwu.set('DHWMode', 'Stop'), 'unconfirmed');
  assert.equal(await cwu.set('DHWTempCmd', 51), 'unconfirmed');
  for (const input of [19, 61, 86, 47.5, '48', NaN]) assert.equal(targetCommand(input), undefined);
  assert.equal(targetCommand(20), '2000');
  assert.equal(targetCommand(60), '6000');
  assert.deepEqual(posts, []);
  assert.equal(cwu.observe(sample(2, { DevType: 'SKZP-02S V9.99' })), 'invalid');
  assert.equal(cwu.current(), undefined);
});

test('a conflicting HAP command blocks automatic replay', async () => {
  const { cwu, prime, posts } = setup([sample(1), sample(3)]);
  prime();
  const wait = cwu.wait;
  cwu.wait = async (...args) => {
    assert.equal(await cwu.set('DHWMode', 'Stop'), 'unconfirmed');
    return wait(...args);
  };
  assert.equal(await cwu.set('DHWMode', 'Still_On'), 'unconfirmed');
  assert.equal(posts.length, 1);
});

test('transport is off by default and opt-in sends only the authenticated CWU field', async () => {
  const calls = [];
  const request = async (url, options) => {
    calls.push({ url, ...options });
    return Response.json(url.endsWith('/login') ? { token: 'fixture' } : base);
  };
  const env = { TIMEL_EMAIL: 'fixture@example.invalid', TIMEL_PASSWORD: 'fixture' };
  const make = enabled => new TimelClient(device, env, request, undefined, enabled);
  await assert.rejects(make().postCwu({ DHWMode: 'Stop' }));
  assert.equal(calls.length, 0);
  const client = make(true);
  await client.read();
  await assert.rejects(client.postCwu({ DHWMode: 'Stop', DHWTempCmd: '4700' }));
  for (const invalid of ['6001', '6100', '8500', 'NaN', '1900']) {
    await assert.rejects(client.postCwu({ DHWTempCmd: invalid }));
  }
  assert.ok(await client.postCwu({ DHWTempCmd: '6000' }));
  assert.equal(calls.length, 3);
  assert.equal(calls[2].url, `https://e.timel.pl/api/controllers/${device}/data`);
  assert.deepEqual(JSON.parse(calls[2].body), { DHWTempCmd: '6000' });
  assert.equal(calls[2].headers.Authorization, 'Bearer fixture');
  assert.equal(calls[2].redirect, 'error');
});

test('old targets above 60 remain readable and can be lowered with no mode write', async () => {
  const high = { DHWTempCmd: '7150' };
  const { cwu, prime, posts } = setup([
    sample(1, high), sample(1, high), sample(3, { DHWTempCmd: '6000' }),
  ]);
  prime(high);
  assert.equal(cwu.current().target, 71.5);
  assert.equal(await cwu.set('DHWMode', 'Still_On'), 'unconfirmed');
  assert.equal(await cwu.set('DHWTempCmd', 60), 'confirmed');
  assert.deepEqual(posts, [{ DHWTempCmd: '6000' }]);
  assert.equal(cwu.current().mode, 'Stop');
});
