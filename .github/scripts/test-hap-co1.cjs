'use strict';

// Offline integration against the Homebridge installation's @homebridge/hap-nodejs.
const test = require('node:test');
const assert = require('node:assert/strict');
const hap = require('@homebridge/hap-nodejs');
const root = process.argv[2] ?? require('node:path').resolve(__dirname, '../..');
let Platform;
require(root)({registerPlatform(_plugin, _platform, klass) { Platform = klass; }});
const C = hap.Characteristic;

function fixture(fields) {
  let now = 0;
  let state = {...fields, DHWMode:'Stop', DHWTempCmd:'5000', DHWTempAct:'3400', BoilerTempAct:'6000'};
  const posts = [], confirmed = [], warnings = [];
  const snapshot = () => ({...state, FrameType:'SkzpData', DevType:'SKZP-02S V2.10', DevId:'fixture',
    DevStatus:'MOD04803211000', TimeStamp:new Date(now).toISOString().slice(11,19).replaceAll(':','-'),
    UpTime:'0d0h' + Math.floor(now/60000) + 'm' + (Math.floor(now/1000)%60) + 's'});
  process.env.TIMEL_EMAIL='fixture@example.invalid';
  process.env.TIMEL_PASSWORD='offline-fixture';
  // This fake transport has no network fallback, including during authentication.
  global.fetch = async (url, opts) => {
    if (url === 'https://e.timel.pl/api/auth/login' && opts.method === 'POST') return Response.json({token:'offline'});
    assert.equal(url, 'https://e.timel.pl/api/controllers/fixture/data');
    if (opts.method==='GET') return Response.json(snapshot());
    assert.equal(opts.method,'POST');
    const body = JSON.parse(opts.body);
    posts.push(body);
    state = {...state,...body};
    if (Object.hasOwn(body,'CH1RoomTempCom') && Object.hasOwn(state,'CH1RoomTempCmd')) {
      state.CH1RoomTempCmd = body.CH1RoomTempCom;
    }
    return Response.json({});
  };
  const p = new Platform({info:line=>confirmed.push(line), warn:line=>warnings.push(line)}, {controllerId:'fixture',cwuControl:true,co1Control:true}, {hap,on(){}});
  p.controlNow=()=>now;
  for (const control of [p.cwu,p.co1]) {
    control.now=()=>now;
    control.wait=async ms=>{now+=ms;};
  }
  const water = new hap.Accessory('Fixture',hap.uuid.generate('fixture-water'));
  const salon = new hap.Accessory('Salon',hap.uuid.generate('fixture-salon'));
  const hs=p.configureCwu(water,water.addService(hap.Service.TemperatureSensor,'Water'));
  const rs=p.configureRoomThermostat(salon,salon.addService(hap.Service.TemperatureSensor,'Salon'),p.co1,p.ranges.co1,'CO1','CH1RoomTempCom','Salon');
  return { p, posts, confirmed, warnings, now:ms=>{now=ms;},
    current:rs.getCharacteristic(C.CurrentTemperature), target:rs.getCharacteristic(C.TargetTemperature),
    heating:rs.getCharacteristic(C.CurrentHeatingCoolingState), active:hs.getCharacteristic(C.Active),
    stop(){p.stopped=true; clearTimeout(p.next);clearTimeout(p.controlNotifyTimer);clearTimeout(p.controlFlushTimer);}
  };
}

for (const [kind,fields,key] of [
  ['legacy',{CH1RoomTempAct:'2040',CH1RoomTempCom:'2100',CH1RoomMode:'Comfort',CH1Mode:'Active'},'CH1RoomTempCom'],
  ['coded',{C008:'2040',C013:'2100',C012:'1',C016:'2'},'C013'],
  ['mixed',{CH1RoomTempAct:'2040',C013:'2100',CH1Mode:'Active',CH1RoomMode:'Comfort'},'C013'],
  ['legacy-overlay',{CH1RoomTempAct:'2039',CH1RoomTempCom:'1990',CH1RoomTempCmd:'1990',CH1RoomMode:'Comfort',CH1Mode:'Active',C013:'2100'},'CH1RoomTempCom'],
  ['conflict',{C008:'2040',C013:'2100',C012:'1',C016:'2',CH1RoomTempCom:'1980'},null],
]) {
  test('real HAP: Salon read, opt-in and 5s trailing CWU + CO1 write ('+kind+')',async()=>{
    const f=fixture(fields);
    try {
      await f.p.poll(); f.now(1000); await f.p.poll();
      assert.equal(await f.current.handleGetRequest({}),kind==='legacy-overlay'?20.39:20.4);
      const target = kind==='legacy-overlay'?19.9:21;
      assert.ok(Math.abs(await f.target.handleGetRequest({})-target)<1e-8);
      assert.equal(f.p.readings.get('CH1RoomTempCom',performance.now()),target);
      assert.equal(await f.heating.handleGetRequest({}),C.CurrentHeatingCoolingState.HEAT);
      assert.deepEqual(f.posts,[]);
      if (!key) {
        await assert.rejects(f.target.handleSetRequest(21.7,{}));
        assert.deepEqual(f.posts,[]); assert.equal(await f.target.handleGetRequest({}),21);
        assert.ok(f.warnings.some(line=>line.includes('conflicting coded and legacy CO1 fields; read-only')));
        return;
      }
      const [power,dial] = await Promise.all([f.active.handleSetRequest(1,{}),f.target.handleSetRequest(21.700000000000003,{})]);
      assert.equal(power,1); assert.ok(Math.abs(dial-21.7)<1e-8);
      assert.equal(f.p.pendingWrites.get(f.target).value,21.7);
      assert.equal(f.p.pendingWrites.get(f.target).target,21.7);
      assert.ok(Math.abs(await f.target.handleGetRequest({})-21.7)<1e-8);
      f.now(5999); f.p.scheduleControls(); assert.deepEqual(f.posts,[]);
      f.now(6000); f.p.scheduleControls(); await f.p.confirmation;
      assert.deepEqual(f.posts,[{DHWMode:'Still_On',[key]:'2170'}]);
      assert.equal(f.p.pendingWrites.size,0);
      assert.deepEqual(f.warnings,[]);
      assert.ok(f.confirmed.includes('CO1 CH1RoomTempCom confirmed by controller.'));
      assert.ok(Math.abs(await f.target.handleGetRequest({})-21.7)<1e-8);
    } finally {f.stop();}
  });
}
