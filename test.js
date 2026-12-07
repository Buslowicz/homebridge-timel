'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readings, TimelClient, sensors } = require('./telemetry');
const frame = { FrameType: 'SkzpData', BoilerTempAct: '6125', WeaTempAct: '-725',
  DHWTempAct: '4850', CH1RoomTempAct: '2000', DevStatus: 99, Alarms: 42 };

test('field decoding, ignored frames and independent expiry', () => {
  const r = new Readings();
  assert.equal(r.get('BoilerTempAct', 0), undefined);
  r.accept(frame, 100);
  for (const type of ['DataToSend', 'DataSent']) {
    r.accept({ ...frame, FrameType: type, BoilerTempAct: '0' }, 170000);
  }
  assert.deepEqual(sensors.map(([key]) => r.get(key, 180099)), [61.25, -7.25, 48.5, 20]);
  r.accept({ FrameType: 'SkzpData', BoilerTempAct: '0', DHWTempAct: '' }, 180100);
  assert.deepEqual(sensors.map(([key]) => r.get(key, 180100)), [0, undefined, undefined, undefined]);
});

test('each sensor enforces inclusive limits and integer string encoding', () => {
  for (const [key, , min, max] of sensors) {
    for (const [raw, expected] of [[String(min*100),min],[String(max*100),max],
      [String(min*100-1),undefined],[String(max*100+1),undefined],
      [false,undefined],[2000,undefined],['2e3',undefined],['20.01',undefined]]) {
      const r = new Readings();
      r.accept({ FrameType: 'SkzpData', [key]: raw }, 0);
      assert.equal(r.get(key, 1), expected);
    }
  }
});

function transport(statuses) {
  const calls = [];
  let tokenIndex = 0;
  const client = new TimelClient('abc', { TIMEL_EMAIL: 'fixture@example.invalid', TIMEL_PASSWORD: 'fixture' },
    async (url, options) => {
      const { method, headers, body, redirect, signal } = options;
      assert.equal(redirect, 'error');
      assert.ok(signal instanceof AbortSignal);
      calls.push(method);
      if (method === 'POST') {
        assert.equal(url, 'https://e.timel.pl/api/auth/login');
        assert.deepEqual(JSON.parse(body), {email:'fixture@example.invalid',password:'fixture'});
        return Response.json({token:'fixture-' + ++tokenIndex});
      }
      assert.equal(method, 'GET');
      assert.equal(url, 'https://e.timel.pl/api/controllers/abc/data');
      assert.equal(body, undefined);
      assert.equal(headers.Authorization, 'Bearer fixture-' + tokenIndex);
      return Response.json(frame, {status: statuses.shift()});
    });
  return { client, calls };
}

test('only login and telemetry requests, token reuse and recovery', async () => {
  const { client, calls } = transport([200, 401, 200]);
  assert.deepEqual(await client.read(), frame);
  assert.deepEqual(await client.read(), frame);
  assert.deepEqual(calls, ['POST','GET','GET','POST','GET']);
});

test('a second 401 stops the poll and other errors do not reauthenticate', async () => {
  for (const [statuses, expected] of [[[401,401],['POST','GET','POST','GET']], [[503],['POST','GET']]]) {
    const { client, calls } = transport(statuses);
    await assert.rejects(client.read());
    assert.deepEqual(calls, expected);
  }
  assert.throws(() => new TimelClient('../settings'));
});

test('dynamic platform restores stable read-only sensors and removes disabled outdoor accessory', () => {
  let Platform;
  require('./index')({ registerPlatform(plugin, alias, klass) {
    assert.equal(plugin, '@buslowicz/homebridge-timel');
    assert.equal(alias, require('./config.schema.json').pluginAlias);
    Platform = klass;
  }});
  const added = [], removed = [];
  class Accessory {
    constructor(name, uuid) { this.displayName = name; this.UUID = uuid; }
    getService() { return this.service; }
    addService(type) {
      assert.equal(type, 'TemperatureSensor');
      const chars = new Map();
      this.service = { getCharacteristic(key) {
        assert.ok(['CurrentTemperature','StatusFault'].includes(key));
        if (!chars.has(key)) chars.set(key, {setProps(p){this.props=p;},onGet(fn){this.get=fn;},updateValue(v){this.value=v;}});
        return chars.get(key);
      }};
      return this.service;
    }
  }
  const api = { on(){}, platformAccessory:Accessory, hap:{uuid:{generate:s=>s},
    Service:{TemperatureSensor:'TemperatureSensor'}, Characteristic:{CurrentTemperature:'CurrentTemperature',StatusFault:'StatusFault'},
    HapStatusError:Error, HAPStatus:{SERVICE_COMMUNICATION_FAILURE:-70402}},
    registerPlatformAccessories(p,a,items){added.push(...items);},
    unregisterPlatformAccessories(p,a,items){removed.push(...items);} };
  const first = new Platform({}, {controllerId:'abc'}, api);
  first.configureSensors();
  first.refresh();
  assert.deepEqual(added.map(a=>a.displayName), ['Boiler','Outdoor','CWU','CO1']);
  for (const ch of first.channels) {
    assert.throws(ch.temp.get);
    assert.equal(ch.fault.value, 1);
  }
  first.readings.accept(frame, performance.now());
  first.refresh();
  assert.deepEqual(first.channels.map(c=>c.temp.get()), [61.25,-7.25,48.5,20]);
  assert.deepEqual(first.channels.map(c=>c.fault.value), [0,0,0,0]);
  const restarted = new Platform({}, {controllerId:'abc', outdoor:false}, api);
  added.forEach(a=>restarted.configureAccessory(a));
  restarted.configureSensors();
  assert.equal(added.length,4);
  assert.deepEqual(removed,[added[1]]);
});
