'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readings, TimelClient, sensors, fuelReadings, boilerDiagnostics, cwuDiagnostics, co1Diagnostics } = require('./telemetry');
const frame = { FrameType: 'SkzpData', BoilerTempAct: '6125', WeaTempAct: '-725',
  DHWTempAct: '4850', DHWTempCmd: '5125', DHWMode: 'Timer', CH1RoomTempAct: '2000', CH1RoomTempCom: '2270', Bu24hFuel: '0', BuTotalFuel: '123456', BoilerTempCmd: '5732', ExhaustTempAct: '15678', CH1MixTempAct: '3662', CH1MixTempCmd: '3415',
  CH1MixValueAct: '47', DevStatus: 'MOD04703110100', Alarms: '00000000000L000000' };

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

test('each reading enforces inclusive limits and integer string encoding', () => {
  for (const [key, , min, max, { divisor = 100, extract } = {}] of [...sensors, ...fuelReadings, ...boilerDiagnostics, ...cwuDiagnostics, ...co1Diagnostics]) {
    if (extract || key === 'BoilerAlarm') continue;
    for (const [raw, expected] of [[String(min*divisor),min],[String(max*divisor),max],
      [String(min*divisor-1),undefined],[String(max*divisor+1),undefined],
      [false,undefined],[2000,undefined],['2e3',undefined],['20.01',undefined]]) {
      const r = new Readings();
      r.accept({ FrameType: 'SkzpData', [key]: raw }, 0);
      assert.equal(r.get(key, 1), expected);
    }
  }
});

test('burner modulation requires a complete recognized status in a full frame', () => {
  for (const [status, expected] of [
    ['MOD04703110100', 47], ['OFF00000000000', 0], ['PRA10005011000', 100],
    ['MOD10103110100', undefined], ['MOD04X03110100', undefined], ['MOD047', undefined],
    ['NEW04703110100', undefined], ['MOD04703110120', undefined], [undefined, undefined],
  ]) {
    const readings = new Readings();
    readings.accept({ FrameType: 'DataSent', DevStatus: frame.DevStatus }, 0);
    readings.accept({ FrameType: 'SkzpData', DevStatus: status, BurnerModulation: '50' }, 0);
    assert.equal(readings.get('BurnerModulation', 1), expected);
    assert.equal(readings.get('BurnerModulation', 180_000), undefined);
  }
});

test('burner and alarm indicators match the confirmed panel states and keep unknown unavailable', () => {
  for (const [status, alarms, expected] of [
    ['MOD06904411000', '00000000000L000000', [69, true, false]],
    ['PRA03102011000', '00000000000A000000', [31, true, true]],
    ['STO00000000000', '000000000000000000', [0, false, false]],
    ['OFF00000000000', '000000000000000000007', [0, false, true]],
    ['CZU00000000000', '00000000000?000000', [0, false, undefined]],
    ['ROZ04409900000', '0', [44, undefined, undefined]],
    ['NEW00000000000', undefined, [undefined, undefined, undefined]],
    ['MOD', '00000000000Z000000', [undefined, undefined, undefined]],
  ]) {
    const r = new Readings();
    const keys = ['BurnerModulation', 'BurnerHeating', 'BoilerAlarm'];
    r.accept({ ...frame, FrameType: 'DataToSend' }, 0);
    assert.deepEqual(keys.map(k => r.get(k, 0)), [undefined, undefined, undefined]);
    r.accept({ FrameType: 'SkzpData', DevStatus: status, Alarms: alarms }, 1);
    assert.deepEqual(keys.map(k => r.get(k, 1)), expected);
    assert.deepEqual(keys.map(k => r.get(k, 180_001)), [undefined, undefined, undefined]);
  }
});

test('alarm details match panel order and status, deduplicate codes, and bound Polish text', () => {
  const r = new Readings();
  const values = now => ['BoilerAlarm', 'BoilerAlarmCode', 'BoilerAlarmDescription'].map(k => r.get(k, now));
  const accept = (Alarms, now = 1, FrameType = 'SkzpData') => r.accept({ FrameType, Alarms }, now);
  accept('00C00000000L000000');
  assert.deepEqual(values(1), [true, 'C', 'Zanik płomienia']);
  accept('00C0000000LAC00000', 2);
  assert.deepEqual(values(2), [true, 'A, C', 'Przegrzanie kotła; Zanik płomienia']);
  accept('00000000000L000000', 3, 'DataSent');
  assert.deepEqual(values(3), [true, 'A, C', 'Przegrzanie kotła; Zanik płomienia']);
  accept('00000000000L000000', 4);
  assert.deepEqual(values(4), [false, '—', 'Brak alarmów']);
  accept('ABCDEFGHOPRSTUX700', 5);
  const [present, codes, descriptions] = values(5);
  assert.equal(present, true);
  assert.equal(codes, 'A, B, C, D, E, F, G, H, O, P, R, S, T, U, X, 7');
  assert.ok(Buffer.byteLength(descriptions) <= 256);
  assert.match(descriptions, /łą|łąd/);
  assert.match(descriptions, /; …$/);
  assert.doesNotMatch(descriptions, /�/);
  assert.deepEqual(values(180_005), [undefined, undefined, undefined]);
  for (const invalid of [undefined, '000', '00C00000000Z000000']) {
    accept('00C00000000L000000');
    accept(invalid, 2);
    assert.deepEqual(values(2), [undefined, undefined, undefined]);
  }
});

test('room comfort and CWU target are independent readouts with no optimistic defaults', () => {
  const r = new Readings();
  const read = now => ['DHWTempAct', 'DHWTempCmd', 'DHWMode', 'CH1RoomTempAct',
    'CH1RoomTempCom', 'CH1MixTempCmd'].map(k => r.get(k, now));
  r.accept({ ...frame, DHWMode: 'Still_On', CH1RoomMode: 'Economy', CH1RoomTempCmd: '1800' }, 0);
  assert.deepEqual(read(1), [48.5, 51.25, 'Automatyczne', 20, 22.7, 34.15]);
  r.accept({ ...frame, FrameType: 'DataSent', DHWTempCmd: '7400', CH1RoomTempCom: '3450' }, 2);
  assert.deepEqual(read(2), [48.5, 51.25, 'Automatyczne', 20, 22.7, 34.15]);
  r.accept({ ...frame, DHWTempCmd: 'bogus', DHWMode: 'unrecognized', CH1RoomTempCom: undefined }, 3);
  assert.deepEqual(read(3), [48.5, undefined, undefined, 20, undefined, 34.15]);
  assert.deepEqual(read(180_003), Array(6).fill(undefined));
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

test('CO2 only reports fresh room readings and rejects the absent-sensor sentinel',()=>{
  const readings = new Readings();
  readings.accept({FrameType:'SkzpData',C108:'1844',CH1RoomTempAct:'2100'},0);
  assert.equal(readings.get('CH2RoomTempAct',1),18.44);
  assert.equal(readings.get('CH1RoomTempAct',1),21);
  readings.accept({FrameType:'SkzpData',C108:'30000'},2);
  assert.equal(readings.get('CH2RoomTempAct',3),undefined);
  readings.accept({FrameType:'SkzpData',CH2RoomTempAct:'2070'},4);
  assert.equal(readings.get('CH2RoomTempAct',5),20.7);
  assert.equal(readings.get('CH2RoomTempAct',180004),undefined);
});

test('dynamic platform restores stable read-only sensors and removes disabled outdoor accessory', () => {
  let Platform;
  require('./index')({ registerPlatform(plugin, alias, klass) {
    assert.equal(plugin, '@buslowicz/homebridge-timel');
    assert.equal(alias, require('./config.schema.json').pluginAlias);
    Platform = klass;
  }});
  const added = [], removed = [];
  class Characteristic {
    static CurrentTemperature = 'CurrentTemperature';
    static Name = 'Name';
    static StatusFault = 'StatusFault';
    static ContactSensorState = class {
      static CONTACT_DETECTED = 0;
      static CONTACT_NOT_DETECTED = 1;
    };
    constructor(displayName, uuid, props) { Object.assign(this, { displayName, UUID: uuid, props }); }
    setProps(props) { this.props = props; }
    onGet(get) { this.get = get; }
    updateValue(value) { this.value = value; }
  }
  class Service {
    static TemperatureSensor = 'TemperatureSensor';
    static ContactSensor = 'ContactSensor';
    characteristics = [];
    constructor(displayName, uuid) { Object.assign(this, { displayName, UUID: uuid }); }
    addCharacteristic(characteristic) {
      assert.ok(!this.characteristics.some(item => item.UUID === characteristic.UUID));
      this.characteristics.push(characteristic);
      return characteristic;
    }
    getCharacteristic(uuid) {
      return this.characteristics.find(c => c.UUID === uuid)
        ?? this.addCharacteristic(new Characteristic(uuid, uuid));
    }
    setPrimaryService(primary) { this.primary = primary; }
  }
  class Accessory {
    services = [];
    constructor(name, uuid) { this.displayName = name; this.UUID = uuid; }
    getService(uuid) { return this.services.find(item => item.UUID === uuid); }
    addService(type, name) {
      const service = type instanceof Service ? type : new Service(name, type);
      assert.ok(!this.getService(service.UUID));
      this.services.push(service);
      return service;
    }
  }
  const api = { on(){}, platformAccessory:Accessory, hap:{uuid:{generate:s=>s},
    Service, Characteristic, Categories: { SENSOR: 10 }, Formats: { FLOAT: 'float', BOOL: 'bool', STRING: 'string' }, Units: { CELSIUS: 'celsius' }, Perms: { PAIRED_READ: 'pr', NOTIFY: 'ev' },
    HapStatusError:Error, HAPStatus:{SERVICE_COMMUNICATION_FAILURE:-70402}},
    registerPlatformAccessories(p,a,items){added.push(...items);},
    unregisterPlatformAccessories(p,a,items){removed.push(...items);} };
  const first = new Platform({}, {controllerId:'abc'}, api);
  first.configureSensors();
  first.refresh();
  assert.deepEqual(added.map(a=>a.displayName), ['Boiler','Outdoor','CWU','CO1','Kocioł grzeje','Alarm kotła']);
  const [boiler, outdoor, hotWater, co1, heatingAccessory, alarmAccessory] = added;
  const contactAccess = (accessory, key) => {
    assert.equal(accessory.UUID, 'homebridge-timel-contact/abc/' + key);
    const service = accessory.getService(Service.ContactSensor);
    assert.equal(service.primary, true);
    return { state: service.getCharacteristic(Characteristic.ContactSensorState),
      fault: service.getCharacteristic(Characteristic.StatusFault) };
  };
  const heatingContact = contactAccess(heatingAccessory, 'BurnerHeating');
  const alarmContact = contactAccess(alarmAccessory, 'BoilerAlarm');
  const alarmService = alarmAccessory.getService(Service.ContactSensor);
  const alarmDetails = alarmService.characteristics.filter(c => typeof c.UUID === 'string' &&
    c.UUID.startsWith('homebridge-timel/alarm-details/'));
  assert.deepEqual(alarmDetails.map(c => [c.displayName, c.props]), [
    ['Kod alarmu', { format: 'string', perms: ['pr', 'ev'], maxLen: 256 }],
    ['Opis alarmu', { format: 'string', perms: ['pr', 'ev'], maxLen: 256 }],
  ]);
  assert.equal(heatingAccessory.getService(Service.ContactSensor).characteristics.length, 2);
  for (const c of alarmDetails) assert.throws(c.get);
  for (const contact of [heatingContact, alarmContact]) {
    assert.throws(contact.state.get);
    assert.equal(contact.state.getDefaultValue(), null);
    assert.equal(contact.fault.get(), 1);
  }
  assert.equal(boiler.UUID, 'homebridge-timel-readonly/abc/BoilerTempAct');
  assert.equal(boiler.getService(Service.TemperatureSensor).primary, true);
  assert.equal(outdoor.services.length, 1);
  assert.equal(hotWater.UUID, 'homebridge-timel-readonly/abc/DHWTempAct');
  assert.equal(hotWater.getService(Service.TemperatureSensor).primary, true);
  const cwu = hotWater.getService('homebridge-timel/cwu-diagnostics');
  const [waterTarget, waterMode] = cwu.characteristics;
  assert.deepEqual(cwu.characteristics.map(c => [c.displayName, c.props]), [
    ['Temperatura zadana CWU (°C)', { format: 'float', perms: ['pr', 'ev'],
      minValue: 20, maxValue: 85, minStep: 0.01, unit: 'celsius' }],
    ['Tryb CWU', { format: 'string', perms: ['pr', 'ev'], maxLen: 64 }],
  ]);
  const fuel = boiler.getService('homebridge-timel/fuel-usage');
  const [daily, total] = fuel.characteristics;
  assert.equal(fuel.displayName, 'Timel Fuel Usage');
  assert.deepEqual(fuel.characteristics.map(c => [c.UUID, c.displayName]), [
    ['homebridge-timel/fuel-usage/Bu24hFuel', 'Fuel Used Last 24 Hours (kg)'],
    ['homebridge-timel/fuel-usage/BuTotalFuel', 'Total Fuel Used (kg)'],
  ]);
  assert.ok(fuel.characteristics.every(c => c.props.format === 'float' &&
    JSON.stringify(c.props.perms) === JSON.stringify(['pr', 'ev'])));

  const diagnostics = boiler.getService('homebridge-timel/boiler-diagnostics');
  const [target, flue, modulation, heating, alarm] = diagnostics.characteristics;
  assert.equal(diagnostics.displayName, 'Timel Boiler Diagnostics');
  assert.deepEqual(diagnostics.characteristics.map(c => [c.UUID, c.displayName, c.props]), [
    ['homebridge-timel/boiler-diagnostics/BoilerTempCmd', 'Boiler Target Temperature (°C)',
      { format: 'float', perms: ['pr', 'ev'], minValue: 0, maxValue: 100, minStep: 0.01, unit: 'celsius' }],
    ['homebridge-timel/boiler-diagnostics/ExhaustTempAct', 'Flue Gas Temperature (°C)',
      { format: 'float', perms: ['pr', 'ev'], minValue: 0, maxValue: 350, minStep: 0.01, unit: 'celsius' }],
    ['homebridge-timel/boiler-diagnostics/BurnerModulation', 'Burner Modulation (%)',
      { format: 'float', perms: ['pr', 'ev'], minValue: 0, maxValue: 100, minStep: 1, unit: 'percentage' }],
    ['homebridge-timel/boiler-diagnostics/BurnerHeating', 'Kocioł grzeje',
      { format: 'bool', perms: ['pr', 'ev'] }],
    ['homebridge-timel/boiler-diagnostics/BoilerAlarm', 'Alarm kotła',
      { format: 'bool', perms: ['pr', 'ev'] }],
  ]);
  assert.equal(co1.UUID, 'homebridge-timel-readonly/abc/CH1RoomTempAct');
  assert.equal(co1.getService(Service.TemperatureSensor).primary, true);
  const co1Service = co1.getService('homebridge-timel/co1-diagnostics');
  const [supply, supplyTarget, opening, comfort] = co1Service.characteristics;
  assert.equal(co1Service.displayName, 'Timel CO1 Diagnostics');
  assert.deepEqual(co1Service.characteristics.map(c => [c.UUID, c.displayName, c.props]), [
    ['homebridge-timel/co1-diagnostics/CH1MixTempAct', 'CO1 Supply Temperature (°C)',
      { format: 'float', perms: ['pr', 'ev'], minValue: 0, maxValue: 100, minStep: 0.01, unit: 'celsius' }],
    ['homebridge-timel/co1-diagnostics/CH1MixTempCmd', 'CO1 Supply Target Temperature (°C)',
      { format: 'float', perms: ['pr', 'ev'], minValue: 0, maxValue: 100, minStep: 0.01, unit: 'celsius' }],
    ['homebridge-timel/co1-diagnostics/CH1MixValueAct', 'CO1 Mixing Valve Opening (%)',
      { format: 'float', perms: ['pr', 'ev'], minValue: 0, maxValue: 100, minStep: 1, unit: 'percentage' }],
    ['homebridge-timel/co1-diagnostics/CH1RoomTempCom', 'Temperatura komfortowa pokoju CO1 (°C)',
      { format: 'float', perms: ['pr', 'ev'], minValue: 7, maxValue: 50, minStep: 0.01, unit: 'celsius' }],
  ]);
  const temperatureChannels = first.channels.filter(c => c.fault && !c.clearWhenUnavailable);
  for (const ch of first.channels) assert.throws(ch.characteristic.get);
  assert.deepEqual(temperatureChannels.map(c => c.fault.value), [1, 1, 1, 1]);
  first.readings.accept(frame, performance.now());
  first.refresh();
  assert.deepEqual(temperatureChannels.map(c => c.characteristic.get()), [61.25, -7.25, 48.5, 20]);
  assert.deepEqual(temperatureChannels.map(c => c.fault.value), [0, 0, 0, 0]);
  assert.equal(daily.get(), 0);
  assert.equal(total.get(), 1234.56);
  assert.equal(target.get(), 57.32);
  assert.equal(flue.get(), 156.78);
  assert.equal(waterTarget.get(), 51.25);
  assert.equal(waterMode.get(), 'Program czasowy');
  assert.equal(comfort.get(), 22.7);
  assert.equal(modulation.get(), 47);
  assert.equal(heating.get(), true);
  assert.equal(alarm.get(), false);
  assert.deepEqual([supply.get(), supplyTarget.get(), opening.get()], [36.62, 34.15, 47]);
  assert.equal(heatingContact.state.get(), 1);
  assert.equal(alarmContact.state.get(), 0);
  assert.deepEqual(alarmDetails.map(c => c.get()), ['—', 'Brak alarmów']);
  first.readings.accept({ FrameType: 'SkzpData', DevStatus: 'STO00000000000',
    Alarms: '00000000000A000000' }, performance.now());
  assert.equal(heatingContact.state.get(), 0);
  assert.equal(alarmContact.state.get(), 1);
  assert.deepEqual(alarmDetails.map(c => c.get()), ['A', 'Przegrzanie kotła']);
  first.readings.accept({ ...frame, FrameType: 'DataSent' }, performance.now());
  assert.equal(heatingContact.state.get(), 0);
  assert.equal(alarmContact.state.get(), 1);
  first.readings.accept({ FrameType: 'SkzpData', DevStatus: 'MOD10006001000' }, performance.now());
  first.refresh();
  assert.equal(heatingContact.state.get(), 1);
  first.readings.accept({ FrameType: 'SkzpData', DevStatus: 'CZU00000001000' }, performance.now());
  first.refresh();
  assert.equal(heatingContact.state.get(), 0);
  assert.equal(heatingContact.fault.get(), 0);
  assert.equal(heating.get(), false);
  assert.throws(alarmContact.state.get);
  assert.equal(alarmContact.fault.get(), 1);
  first.readings.accept({ FrameType: 'SkzpData', DevStatus: 'ROZ00000001000' }, performance.now());
  first.refresh();
  assert.throws(heatingContact.state.get);
  assert.equal(heatingContact.fault.get(), 1);
  first.readings.accept(frame, performance.now() - 180_001);
  for (const contact of [heatingContact, alarmContact]) assert.throws(contact.state.get);

  const expired = performance.now() - 180_001;
  first.readings.accept(frame, expired);
  for (const type of ['DataToSend', 'DataSent', 'Unknown']) {
    first.readings.accept({ ...frame, FrameType: type, Bu24hFuel: '900', ExhaustTempAct: '19800' }, performance.now());
  }
  first.readings.accept({ FrameType: 'SkzpData', BuTotalFuel: '123500', Bu24hFuel: '', BoilerTempCmd: '5825', ExhaustTempAct: 'invalid', CH1MixTempAct: '30000', CH1MixValueAct: '101' }, performance.now());
  first.refresh();
  assert.throws(daily.get);
  assert.ok(daily.value instanceof Error);
  assert.equal(total.get(), 1235);
  assert.equal(target.get(), 58.25);
  assert.throws(flue.get);
  assert.ok(flue.value instanceof Error);
  for (const c of [supply, supplyTarget, opening, comfort]) {
    assert.throws(c.get);
    assert.ok(c.value instanceof Error);
  }

  const restarted = new Platform({}, {controllerId:'abc', outdoor:false}, api);
  added.forEach(a=>restarted.configureAccessory(a));
  restarted.configureSensors();
  assert.equal(added.length,6);
  assert.deepEqual(removed,[added[1]]);
  assert.equal(heatingAccessory.services.length, 1);
  assert.equal(alarmAccessory.services.length, 1);
  assert.equal(alarmService.characteristics.length, 4);
  for (const c of alarmDetails) assert.throws(c.get);
  assert.throws(heatingContact.state.get);
  assert.throws(alarmContact.state.get);
  assert.equal(boiler.services.length, 3);
  assert.equal(co1.services.length, 2);
  assert.equal(hotWater.services.length, 2);
  assert.deepEqual(cwu.characteristics, [waterTarget, waterMode]);
  for (const type of ['Thermostat', 'HeaterCooler', 'Switch']) {
    assert.equal(hotWater.getService(type), undefined);
    assert.equal(co1.getService(type), undefined);
  }
  assert.deepEqual(co1Service.characteristics, [supply, supplyTarget, opening, comfort]);
  assert.deepEqual(fuel.characteristics, [daily, total]);
  assert.deepEqual(diagnostics.characteristics, [target, flue, modulation, heating, alarm]);
  assert.throws(flue.get);
  assert.throws(total.get);
  restarted.readings.accept({ ...frame, Bu24hFuel: '345', CH1MixValueAct: '0' }, performance.now());
  assert.equal(daily.get(), 3.45);
  assert.equal(opening.get(), 0);
  const adjusted = new Platform({}, {controllerId:'abc',fuelCorrectionFactor:0.715}, api);
  for (const accessory of added) adjusted.configureAccessory(accessory);
  adjusted.configureSensors();
  adjusted.readings.accept({ ...frame, Bu24hFuel:'10000', BuTotalFuel:'100000' }, performance.now());
  assert.equal(daily.get(),71.5);
  assert.equal(total.get(),715);
  assert.equal(adjusted.readings.get('BuTotalFuel',performance.now()),1000);
  assert.equal(supply.get(),36.62);
  assert.equal(new Platform({}, {controllerId:'abc',fuelCorrectionFactor:'0.715'}, api).fuelFactor,1);
  const named = new Platform({}, {controllerId:'abc',outdoor:false, cwuName:'  Ciepła woda  ', co1Name:'Dół'}, api);
  for (const accessory of added.filter(a => a !== outdoor)) named.configureAccessory(accessory);
  named.configureSensors();
  assert.equal(hotWater.displayName,'Ciepła woda');
  assert.equal(co1.displayName,'Dół');
  assert.equal(hotWater.getService(Service.TemperatureSensor).getCharacteristic(Characteristic.Name).value,'Ciepła woda');
  assert.equal(hotWater.UUID,'homebridge-timel-readonly/abc/DHWTempAct');
  assert.equal(co1.UUID,'homebridge-timel-readonly/abc/CH1RoomTempAct');
  const reset = new Platform({}, {controllerId:'abc',outdoor:false}, api);
  for (const accessory of added.filter(a => a !== outdoor)) reset.configureAccessory(accessory);
  reset.configureSensors();
  assert.equal(hotWater.displayName,'CWU');
  assert.equal(co1.displayName,'CO1');

});

test('credential file overrides environment and sends secrets only to HTTPS login', async t => {
  const { mkdtemp, writeFile, rm } = require('node:fs/promises');
  const dir = await mkdtemp(require('node:path').join(require('node:os').tmpdir(), 'timel-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = dir + '/credentials.json';
  const credentials = { email: 'file@example.invalid', password: 'file-fixture' };
  await writeFile(path, JSON.stringify(credentials), { mode: 0o600 });
  let calls = 0;
  const client = new TimelClient('abc', { TIMEL_EMAIL: 'env', TIMEL_PASSWORD: 'env' }, async (url, options) => {
    calls++;
    if (options.method === 'POST') {
      assert.equal(url, 'https://e.timel.pl/api/auth/login');
      assert.deepEqual(JSON.parse(options.body), credentials);
      return Response.json({ token: 'fixture' });
    }
    assert.equal(options.body, undefined);
    assert.deepEqual(options.headers, { Authorization: 'Bearer fixture' });
    return Response.json(frame);
  }, path);
  assert.deepEqual(await client.read(), frame);
  assert.equal(calls, 2);
});

test('invalid explicit files never fall back or make a network request', async t => {
  const { mkdtemp, writeFile, symlink, rm } = require('node:fs/promises');
  const dir = await mkdtemp(require('node:path').join(require('node:os').tmpdir(), 'timel-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fixture = '{"email":"fixture@example.invalid","password":"test-secret"}';
  const fixtures = [
    ['readable.json', fixture, 0o644, /ownership/],
    ['broken.json', 'test-secret invalid JSON', 0o600, /invalid JSON/],
    ['missing.json', '{"email":"fixture@example.invalid"}', 0o600, /complete email/],
    ['large.json', 'x'.repeat(4097), 0o600, /size checks/],
    ['target.json', fixture, 0o600, null],
  ];
  for (const [name, content, mode] of fixtures) await writeFile(dir + '/' + name, content, { mode });
  // Ensure the permissive fixture remains permissive under a restrictive test runner umask.
  await require('node:fs/promises').chmod(dir + '/readable.json', 0o644);
  await symlink(dir + '/target.json', dir + '/link.json');
  let calls = 0;
  const request = () => { calls++; };
  const env = { TIMEL_EMAIL: 'env', TIMEL_PASSWORD: 'env' };
  for (const [path, message] of [
    ...fixtures.filter(entry => entry[3]).map(([name, , , reason]) => [dir + '/' + name, reason]),
    [dir + '/link.json', /inaccessible/], [dir, /type/], ['relative.json', /absolute/],
  ]) {
    await assert.rejects(new TimelClient('abc', env, request, path).read(), error => {
      assert.match(error.message, message);
      assert.doesNotMatch(error.message, /test-secret|fixture@example|\.json/);
      return true;
    });
  }
  await assert.rejects(new TimelClient('abc', { TIMEL_EMAIL: 'env' }, request).read(), /complete email/);
  assert.equal(calls, 0);
});

test('all controls expose optimistic values immediately, keep actual telemetry, and reconcile on failure', {timeout: 5000}, async () => {
  let Platform;
  require('./index')({registerPlatform(_plugin,_alias,klass){Platform=klass;}});
  const C = {CurrentTemperature:'current',TargetTemperature:'target',HeatingThresholdTemperature:'threshold',
    Active:{ACTIVE:1,INACTIVE:0},CurrentHeaterCoolerState:{INACTIVE:0,IDLE:1,HEATING:2},TargetHeaterCoolerState:{HEAT:1},
    TargetHeatingCoolingState:{HEAT:1},CurrentHeatingCoolingState:{HEAT:1,OFF:0},TemperatureDisplayUnits:{CELSIUS:0}};
  const events = [];
  const warnings = [];
  const chars = new Map();
  const service = {setPrimaryService(){},getCharacteristic(key){
    if (!chars.has(key)) chars.set(key,{props:{perms:['pr','pw','ev']},
      setProps(props){this.props={...this.props,...props};},onGet(fn){this.get=fn;},onSet(fn){this.set=fn;},
      updateValue(value){this.value=value;},sendEventNotification(value){events.push([key,value]);}});
    return chars.get(key);
  }};
  const api = {on(){},hap:{Service:{Thermostat:'thermostat',HeaterCooler:'heatercooler'},Characteristic:C,Perms:{WRITE_RESPONSE:'wr'},
    HapStatusError:Error,HAPStatus:{SERVICE_COMMUNICATION_FAILURE:'unconfirmed',INVALID_VALUE_IN_REQUEST:'invalid'}}};
  for (const [label,field] of [['CO1','CH1RoomTempCom'],['CO2','C113'],['CWU','DHWTempCmd']]) {
    chars.clear(); events.length=0; warnings.length=0;
    const platform = new Platform({warn:message=>warnings.push(message)},{controllerId:'fixture'},api);
    platform.controlWindowMs=0;
    let target=21; let result='confirmed'; let mode='Stop';
    let complete;
    const received = [];
    const attempts = [];
    const control={canRequest:()=>true,reported:()=>({target,actual:20,pump:false,roomMode:'Comfort',circuit:'Active',mode}),
      reason:'no fresh confirming controller frame',async set(key,value,onFrame,options){
        received.push([key,value]);
        attempts.push(options);
        options.onIssued();
        await new Promise(resolve=>{complete=resolve;});
        if(result==='confirmed') {
          if(key==='DHWMode')mode=value;
          else target=value;
        }
        return result;
      }};
    const accessory={getService:()=>service};
    const temp={setHiddenService(){}};
    if(label==='CWU') {
      platform.cwu=control;
      platform.configureCwu(accessory,temp);
    } else platform.configureRoomThermostat(accessory,temp,control,{min:7,max:30},label,field,label);
    const targetKey = label==='CWU' ? C.HeatingThresholdTemperature : C.TargetTemperature;
    const characteristic = chars.get(targetKey);
    assert.ok(characteristic.props.perms.includes('wr'));
    platform.refresh();
    assert.equal(characteristic.get(),21);
    platform.notifyControlReadback();
    const setting = characteristic.set(22);
    let guard;
    try {
      assert.equal(await Promise.race([setting,new Promise((_,reject)=>{
        guard=setTimeout(()=>reject(new Error('HAP set blocked on controller readback')),100);
      })]),22);
    } finally { clearTimeout(guard); }
    assert.equal(characteristic.get(),22);
    assert.equal(characteristic.value,22);
    assert.equal(chars.get(C.CurrentTemperature).get(),20);
    assert.equal(platform.writeInProgress,true);
    assert.equal(await characteristic.set(22),22);
    assert.equal(await characteristic.set(23),23);
    assert.equal(await characteristic.set(24),24);
    assert.equal(characteristic.get(),24);
    assert.equal(attempts[0].superseded.aborted,true);
    assert.deepEqual(received,[[field,22]]);
    // The existing supersession sequence concerns only one characteristic.
    await new Promise(resolve=>setTimeout(resolve,300));
    assert.ok(!events.some(([key,value])=>key===targetKey&&value!==24));
    target=21.5;
    platform.refresh();
    assert.equal(characteristic.value,24);
    assert.equal(characteristic.get(),24);
    // Old acknowledgement arrives after the correction; it must not win.
    complete();
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(received,[[field,22],[field,24]]);
    assert.equal(attempts[1].force,true);
    assert.equal(characteristic.get(),24);
    assert.equal(characteristic.value,24);
    complete();
    await platform.confirmation;
    assert.equal(characteristic.get(),24);
    assert.deepEqual(received,[[field,22],[field,24]]);
    assert.equal(platform.writeInProgress,false);
    assert.ok(platform.next);
    assert.equal(platform.controlReadbackUntil,0);
    await new Promise(resolve=>setTimeout(resolve,300));
    assert.ok(events.some(([key,value])=>key===targetKey&&value===24));
    result='unconfirmed';
    assert.equal(await characteristic.set(23),23);
    assert.equal(characteristic.get(),23);
    complete();
    await platform.confirmation;
    assert.equal(characteristic.get(),24);
    assert.equal(characteristic.value,24);
    assert.ok(warnings.some(message=>message.includes(label)&&message.includes('no fresh confirming')));
    if(label==='CWU') {
      assert.equal(chars.get(C.Active).get(),C.Active.INACTIVE);
      assert.equal(mode,'Stop');
      assert.throws(()=>characteristic.set(99),/invalid/);
      assert.throws(()=>chars.get(C.Active).set(2),/unconfirmed/);
      result='confirmed';
      const enabling=chars.get(C.Active).set(C.Active.ACTIVE);
      assert.equal(await enabling,C.Active.ACTIVE);
      assert.equal(chars.get(C.Active).get(),C.Active.ACTIVE);
      assert.equal(mode,'Stop');
      complete();
      await platform.confirmation;
      assert.equal(mode,'Still_On');
      assert.equal(target,24);
      assert.deepEqual(received,[[field,22],[field,24],[field,23],['DHWMode','Still_On']]);
    }
    clearTimeout(platform.next);clearTimeout(platform.controlNotifyTimer);
  }
});


// Apple Home commonly writes Active and immediately drags HeatingThresholdTemperature.
// A slow physical mode response must not make any target write bounce back.
test('enabling CWU and dragging the target temperature in the same interaction preserves both optimistic values', {timeout:5000}, async () => {
  let Platform;
  require('./index')({registerPlatform(_plugin,_alias,klass){Platform=klass;}});
  const C = {CurrentTemperature:'current', HeatingThresholdTemperature:'threshold',
    Active:{ACTIVE:1,INACTIVE:0},CurrentHeaterCoolerState:{INACTIVE:0,IDLE:1,HEATING:2},TargetHeaterCoolerState:{HEAT:1}};
  const chars=new Map();
  const notifications=[];
  const service={setPrimaryService(){},getCharacteristic(key){
    if(!chars.has(key)) chars.set(key,{props:{perms:['pr','pw','ev']},
      setProps(p){this.props={...this.props,...p};},onGet(fn){this.get=fn;},onSet(fn){this.set=fn;},
      updateValue(v){this.value=v;},sendEventNotification(v){notifications.push([key,v]);}});
    return chars.get(key);
  }};
  const api={on(){},hap:{Service:{HeaterCooler:'heatercooler'},Characteristic:C,Perms:{WRITE_RESPONSE:'wr'},
    HapStatusError:Error,HAPStatus:{SERVICE_COMMUNICATION_FAILURE:'unconfirmed',INVALID_VALUE_IN_REQUEST:'invalid'}}};
  const warnings=[];
  const p=new Platform({warn:msg=>warnings.push(msg)},{controllerId:'fixture'},api);
  let now=0;p.controlNow=()=>now;
  const sent=[];
  const completions=[];
  let mode='Stop'; let target=50; let actual=34;
  p.cwu={canRequest:()=>true,reported:()=>({target,actual,pump:false,roomMode:'Comfort',circuit:'Active',mode}),async set(field,value,onFrame,options){
    options.onIssued(); sent.push([field,value]);
    const result=await new Promise(resolve=>completions.push(resolve));
    if(result==='confirmed') {if(field==='DHWMode')mode=value;else target=value;}
    return result;
  }};
  p.configureCwu({getService:()=>service},{setHiddenService(){}});
  const a=chars.get(C.Active), t=chars.get(C.HeatingThresholdTemperature);
  p.refresh();
  try {
    assert.equal(a.get(),0);assert.equal(t.get(),50);
    assert.equal(await a.set(1),1);
    assert.equal(await t.set(44.5),44.5);
    assert.equal(await t.set(46),46);
    assert.equal(a.get(),1);assert.equal(t.get(),46);assert.equal(t.value,46);
    assert.deepEqual(sent,[]);
    now=4999;p.scheduleControls();assert.deepEqual(sent,[]);
    now=5000;p.scheduleControls();assert.deepEqual(sent,[['DHWTempCmd',46]]);
    p.notifyControlReadback();
    await new Promise(resolve=>setTimeout(resolve,300));
    assert.ok(!notifications.some(([key,value])=>key===C.HeatingThresholdTemperature&&value!==46));
    actual=33.9;p.refresh();assert.equal(t.get(),46);
    completions.shift()('confirmed'); await Promise.resolve();await Promise.resolve();
    assert.deepEqual(sent,[['DHWTempCmd',46],['DHWMode','Still_On']]);
    assert.equal(t.get(),46);assert.equal(a.get(),1);
    completions.shift()('confirmed');await p.confirmation;
    assert.equal(mode,'Still_On');assert.equal(target,46);assert.equal(t.get(),46);
    assert.deepEqual(warnings,[]);
  } finally {p.stopped=true; for(const done of completions)done('unconfirmed');clearTimeout(p.next);clearTimeout(p.controlNotifyTimer);clearTimeout(p.controlFlushTimer);}
});

test('independent requests coalesce in a fixed five-second window; expired ones never reach transport', async () => {
  let Platform; require('./index')({registerPlatform(_plugin,_alias,klass){Platform=klass;}});
  const api={on(){},hap:{HapStatusError:Error,HAPStatus:{SERVICE_COMMUNICATION_FAILURE:'unconfirmed'}}};
  const warnings=[], sent=[], complete=[];
  const create=()=>({canRequest:()=>true});
  const p=new Platform({warn:m=>warnings.push(m)},{controllerId:'fixture'},api);
  let now=0;p.controlNow=()=>now;
  p.writeBatch=async (requests,onFrame,options)=>{
    options.onIssued();sent.push(Object.fromEntries(requests.map(r=>[r.field,r.target])));
    return new Promise(resolve=>complete.push(resolve));
  };
  const cwu=create(), co1=create(), co2=create();
  const a={},t={},room={},room2={};
  try {
    await p.setControl(cwu,'CWU','DHWMode','Still_On',a,1);
    now=1000;await p.setControl(cwu,'CWU','DHWTempCmd',46,t,46);
    now=2000;await p.setControl(co1,'CO1','CH1RoomTempCom',21,room,21);
    now=4000;await p.setControl(co1,'CO1','CH1RoomTempCom',22,room,22);
    await p.setControl(co2,'CO2','C113',20,room2,20);
    p.pendingWrites.get(room2).queuedAt-=66000;
    assert.deepEqual(sent,[]);
    now=4999;p.scheduleControls();assert.deepEqual(sent,[]);
    now=5000;p.scheduleControls();
    // Set target first (possibly with CO1), but never unproven Heat+target.
    assert.deepEqual(sent,[{DHWTempCmd:46,CH1RoomTempCom:22}]);
    complete.shift()('confirmed'); await new Promise(setImmediate);
    assert.deepEqual(sent.at(-1),{DHWMode:'Still_On'});
    complete.shift()('confirmed');await p.confirmation;
    assert.equal(p.pendingWrites.size,0);
    assert.ok(warnings.some(m=>m.includes('CO2')&&m.includes('expired before sending')));
    assert.equal(p.idleSyncDue,34000);
    assert.equal(p.nextPollDue,34000);
  } finally {p.stopped=true; for(const done of complete)done('unconfirmed');clearTimeout(p.next);clearTimeout(p.controlNotifyTimer);clearTimeout(p.controlFlushTimer);}
});

test('explicit CWU stop interrupts verification but never overlaps the prior POST or replays it', async () => {
  let Platform; require('./index')({registerPlatform(_plugin,_alias,klass){Platform=klass;}});
  const api={on(){},hap:{HapStatusError:Error,HAPStatus:{SERVICE_COMMUNICATION_FAILURE:'unconfirmed'}}};
  const sent=[],complete=[];
  let interrupted;
  const control={canRequest:()=>true,async set(field,value,onFrame,options){
    if(field==='DHWTempCmd') interrupted=options.superseded;
    options.onIssued();sent.push([field,value]);return new Promise(resolve=>complete.push(resolve));
  }};
  const p=new Platform({}, {controllerId:'fixture'},api);
  p.controlWindowMs=0;
  const active={},target={};
  try {
    await p.setControl(control,'CWU','DHWTempCmd',51,target,51);
    await p.setControl(control,'CWU','DHWMode','Stop',active,0);
    assert.equal(interrupted.aborted,true);
    assert.equal(p.pendingWrites.has(target),false);
    assert.deepEqual(sent,[['DHWTempCmd',51]]);
    complete.shift()('superseded');await new Promise(setImmediate);
    assert.deepEqual(sent,[['DHWTempCmd',51],['DHWMode','Stop']]);
    complete.shift()('confirmed');await p.confirmation;
    assert.deepEqual(sent,[['DHWTempCmd',51],['DHWMode','Stop']]);
  } finally {p.stopped=true;for(const done of complete)done('unconfirmed');clearTimeout(p.next);clearTimeout(p.controlNotifyTimer);clearTimeout(p.controlFlushTimer);}
});

test('a newer edit during a multi-field POST preserves the other field and starts its own fixed window',async()=>{
  let Platform; require('./index')({registerPlatform(_plugin,_alias,klass){Platform=klass;}});
  const api={on(){},hap:{HapStatusError:Error,HAPStatus:{SERVICE_COMMUNICATION_FAILURE:'unconfirmed'}}};
  const p=new Platform({}, {controllerId:'fixture'},api);
  let now=0;p.controlNow=()=>now;
  const sent=[],finish=[],signals=[];
  p.writeBatch=async (requests,onFrame,options)=>{options.onIssued();signals.push(options.superseded);sent.push(Object.fromEntries(requests.map(r=>[r.field,r.target])));return new Promise(resolve=>finish.push(resolve));};
  const cwu={canRequest:()=>true},co1={canRequest:()=>true};const t={},room={};
  try {
    await p.setControl(cwu,'CWU','DHWTempCmd',48,t,48);
    await p.setControl(co1,'CO1','CH1RoomTempCom',21,room,21);
    now=5000;p.scheduleControls();assert.deepEqual(sent,[{DHWTempCmd:48,CH1RoomTempCom:21}]);
    now=6000;await p.setControl(cwu,'CWU','DHWTempCmd',49,t,49);
    now=7000;await p.setControl(cwu,'CWU','DHWTempCmd',50,t,50);
    assert.equal(signals[0].aborted,false);assert.equal(p.pendingWrites.get(t).value,50);assert.equal(p.pendingWrites.get(room).value,21);
    now=8000;finish.shift()('confirmed');await new Promise(setImmediate);assert.equal(p.pendingWrites.has(room),false);
    assert.equal(p.pendingWrites.get(t).value,50);assert.equal(sent.length,1);
    now=10999;p.scheduleControls();assert.equal(sent.length,1);
    now=11000;p.scheduleControls();assert.deepEqual(sent.at(-1),{DHWTempCmd:50});
    finish.shift()('confirmed');await p.confirmation;assert.equal(p.pendingWrites.size,0);
    assert.equal(p.idleSyncDue,37000);assert.equal(p.nextPollDue,37000);
  }finally{p.stopped=true; for(const done of finish)done('unconfirmed');clearTimeout(p.next);clearTimeout(p.controlNotifyTimer);clearTimeout(p.controlFlushTimer);}
});

test('explicit Stop flushes only its CWU target immediately and independent CO1 keeps its normal window',async()=>{
  let Platform; require('./index')({registerPlatform(_plugin,_alias,klass){Platform=klass;}});
  const api={on(){},hap:{HapStatusError:Error,HAPStatus:{SERVICE_COMMUNICATION_FAILURE:'unconfirmed'}}};
  const p=new Platform({}, {controllerId:'fixture'},api);
  let now=0;p.controlNow=()=>now;const sent=[],finish=[];
  p.writeBatch=async (requests,onFrame,options)=>{options.onIssued();sent.push(Object.fromEntries(requests.map(r=>[r.field,r.target])));return new Promise(resolve=>finish.push(resolve));};
  const cwu={canRequest:()=>true},co1={canRequest:()=>true};const t={},a={},room={};
  try {
    await p.setControl(cwu,'CWU','DHWTempCmd',50,t,50);
    await p.setControl(co1,'CO1','CH1RoomTempCom',21,room,21);
    now=2000;await p.setControl(cwu,'CWU','DHWMode','Stop',a,0);
    assert.deepEqual(sent,[{DHWTempCmd:50,DHWMode:'Stop'}]);
    now=3000;finish.shift()('confirmed');await new Promise(setImmediate);assert.equal(sent.length,1);assert.ok(p.pendingWrites.has(room));
    now=5000;p.scheduleControls();assert.deepEqual(sent.at(-1),{CH1RoomTempCom:21});finish.shift()('confirmed');await p.confirmation;
  }finally{p.stopped=true;for(const done of finish)done('unconfirmed');clearTimeout(p.next);clearTimeout(p.controlNotifyTimer);clearTimeout(p.controlFlushTimer);}
});

test('unconfirmed new temperature never triggers queued CWU activation',async()=>{
  let Platform;require('./index')({registerPlatform(_plugin,_alias,klass){Platform=klass;}});
  const api={on(){},hap:{HapStatusError:Error,HAPStatus:{SERVICE_COMMUNICATION_FAILURE:'unconfirmed'}}};
  const events=[];const p=new Platform({warn:x=>events.push(x)}, {controllerId:'fixture'},api);
  let now=0;p.controlNow=()=>now;const sent=[],finish=[];
  p.writeBatch=async(requests,onFrame,options)=>{options.onIssued();sent.push(requests.map(r=>r.field));return new Promise(resolve=>finish.push(resolve));};
  const control={canRequest:()=>true},a={},t={};
  try{await p.setControl(control,'CWU','DHWMode','Still_On',a,1);await p.setControl(control,'CWU','DHWTempCmd',50,t,50);
    now=5000;p.scheduleControls();assert.deepEqual(sent,[['DHWTempCmd']]);finish.shift()('unconfirmed');await p.confirmation;
    assert.deepEqual(sent,[['DHWTempCmd']]);assert.equal(p.pendingWrites.size,0);assert.ok(events.some(e=>e.includes('activation cancelled')));
  }finally{p.stopped=true;for(const done of finish)done('unconfirmed');clearTimeout(p.next);clearTimeout(p.controlNotifyTimer);clearTimeout(p.controlFlushTimer);}
});

test('a full idle sync is read-only, does not overlap a batch, and is due 30 seconds from the last edit',async()=>{
  let Platform;require('./index')({registerPlatform(_plugin,_alias,klass){Platform=klass;}});
  const api={on(){},hap:{HapStatusError:Error,HAPStatus:{SERVICE_COMMUNICATION_FAILURE:'unconfirmed'}}};
  const p=new Platform({}, {controllerId:'fixture'},api);
  let now=0;p.controlNow=()=>now;let reads=0,completeRead;const sent=[],finish=[];
  const report={target:50,mode:'Stop'};
  p.cwu={canRequest:()=>true,observe:()=> 'fresh',reported:()=>report};
  p.client={async read(){reads++;if(reads===1)await new Promise(resolve=>completeRead=resolve);return {FrameType:'SkzpData'};}};
  p.writeBatch=async(requests,onFrame,options)=>{options.onIssued();sent.push(requests.map(r=>r.target));return new Promise(resolve=>finish.push(resolve));};
  const target={};
  try {
    const poll=p.poll();while(!completeRead)await Promise.resolve();
    await p.setControl(p.cwu,'CWU','DHWTempCmd',51,target,51);
    now=5000;p.scheduleControls();assert.equal(sent.length,0);assert.equal(reads,1);
    completeRead();await poll;assert.deepEqual(sent,[[51]]);await p.poll();assert.equal(reads,1);
    now=10000;finish.shift()('confirmed');await p.confirmation;
    assert.equal(p.nextPollDue,30000);assert.equal(p.idleSyncDue,30000);
    now=30000;await p.poll();assert.equal(reads,2);assert.equal(p.idleSyncDue,60000);assert.deepEqual(sent,[[51]]);
    assert.equal(p.nextPollDue,60000);
    now=60000;await p.poll();assert.equal(reads,3);assert.equal(p.idleSyncDue,90000);
    now=70000;await p.setControl(p.cwu,'CWU','DHWTempCmd',52,target,52);
    assert.equal(p.idleSyncDue,100000);assert.equal(p.nextPollDue,100000);
    now=75000;p.scheduleControls();assert.deepEqual(sent,[[51],[52]]);
    now=76000;finish.shift()('confirmed');await p.confirmation;
    assert.equal(p.nextPollDue,100000);assert.equal(reads,3);
    now=100000;await p.poll();assert.equal(reads,4);assert.equal(p.idleSyncDue,130000);
  }finally{p.stopped=true;for(const done of finish)done('unconfirmed');clearTimeout(p.next);clearTimeout(p.controlNotifyTimer);clearTimeout(p.controlFlushTimer);}
});

test('a single non-emergency edit never invokes transport on the leading edge',async()=>{
  let Platform;require('./index')({registerPlatform(_plugin,_alias,klass){Platform=klass;}});
  const api={on(){},hap:{HapStatusError:Error,HAPStatus:{SERVICE_COMMUNICATION_FAILURE:'unconfirmed'}}};
  const p=new Platform({}, {controllerId:'fixture'},api);
  let now=0;p.controlNow=()=>now;const attempts=[];
  const control={canRequest:()=>true,async set(field,value,onFrame,options){options.onIssued();attempts.push([field,value]);return 'confirmed';}};
  const t={};
  try {await p.setControl(control,'CWU','DHWTempCmd',48,t,48);assert.deepEqual(attempts,[]);
    now=4999;await p.setControl(control,'CWU','DHWTempCmd',49,t,49);assert.deepEqual(attempts,[]);
    now=5000;p.scheduleControls();await p.confirmation;
    assert.deepEqual(attempts,[['DHWTempCmd',49]]);
  }finally{p.stopped=true;clearTimeout(p.next);clearTimeout(p.controlNotifyTimer);clearTimeout(p.controlFlushTimer);}
});

test('CO1 coded telemetry appears under stable HomeKit identities and diagnostics without accepting command echoes',()=>{
  const r=new Readings(), ids=['CH1RoomTempAct','CH1MixTempAct','CH1MixTempCmd','CH1MixValueAct','CH1RoomTempCom'];
  r.accept({...frame,C008:'2040',C006:'3070',C007:'3220',C001:'56',C013:'2100'},0);
  assert.deepEqual(ids.map(k=>r.get(k,1)),[20.4,30.7,32.2,56,21]);
  r.accept({...frame,FrameType:'DataSent',C013:'1990'},2);
  assert.equal(r.get('CH1RoomTempCom',3),21);
  r.accept({...frame,C013:'',CH1RoomTempCom:'1990'},4);
  assert.equal(r.get('CH1RoomTempCom',5),undefined);
});

test('CO1 diagnostics use the physical named setpoint only for the corroborated legacy report',()=>{
  const r=new Readings(), legacy={...frame,DevType:'SKZP-02S V2.10 2018-01-13',CH1Mode:'Active',CH1RoomMode:'Comfort',
    CH1RoomTempAct:'2039',CH1RoomTempCom:'1990',CH1RoomTempCmd:'1990',C013:'2100'};
  r.accept(legacy,0); assert.equal(r.get('CH1RoomTempCom',1),19.9);
  r.accept({...legacy, CH1RoomTempCmd:'2000'},2); assert.equal(r.get('CH1RoomTempCom',3),21);
  r.accept({...legacy, C012:'1'},4); assert.equal(r.get('CH1RoomTempCom',5),21);
});
