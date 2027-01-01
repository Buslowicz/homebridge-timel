'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Cwu, Co1, Co2, comfortCommand, targetCommand, temperatureRanges } = require('./cwu');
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

function setup(reads = [], acknowledgments = [], Control = Cwu, range) {
  let now = 0;
  const posts = [];
  const cwu = new Control({
    async read({ signal, recoverAuth }) {
      assert.ok(signal instanceof AbortSignal);
      assert.equal(recoverAuth, false);
      const next = reads.shift();
      if (next instanceof Error) throw next;
      return next;
    },
    async postCo2(body, signal) { return this.postCwu(body, signal); },
    async postCo1(body, signal) { return this.postCwu(body, signal); },
    async postCwu(body, signal) {
      assert.ok(signal instanceof AbortSignal);
      posts.push(body);
      const next = acknowledgments.shift();
      if (next instanceof Error) throw next;
      return next ?? true;
    },
  }, device, { now: () => now, range, wait: async ms => { now += ms; } });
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
      const { cwu, prime, posts } = setup([sample(1), ...echo, sample(6 + echo.length * 5, change)]);
      prime();
      assert.equal(await cwu.set(field, value), 'confirmed');
      assert.deepEqual(posts, [change]);
    }
  }
});

test('a different controller setting does not confirm or resend the command', async () => {
  const { cwu, prime, posts } = setup([sample(1), ...Array.from({length:11}, (_,i) => sample(6+i*5,{DHWTempCmd:'5100'}))]);
  prime();
  assert.equal(await cwu.set('DHWTempCmd', 49), 'unconfirmed');
  assert.equal(cwu.current().target, 51);
  assert.deepEqual(posts, [{ DHWTempCmd: '4900' }]);
});

test('no second POST for timeout, invalid data, duplicates alone, restart or an unrelated change', async () => {
  const original = sample(1);
  for (const [reads, acknowledgment] of [
    [[sample(3)], new Error('timeout')], [[sample(3)], false],
    [[sample(1), sample(1)], true], [[sample(3, { BoilerTempAct: undefined }), sample(4)], true],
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
  for (const input of [19, 61, 86, 47.501, '48', NaN]) assert.equal(targetCommand(input), undefined);
  assert.equal(targetCommand(20), '2000');
  assert.equal(targetCommand(60), '6000');
  assert.deepEqual(posts, []);
  assert.equal(cwu.observe(sample(2, { DevType: 'SKZP-02S V9.99' })), 'invalid');
  assert.equal(cwu.current(), undefined);
});

test('a conflicting command is rejected and never replayed', async () => {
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
  await assert.rejects(client.postCwu({ DHWMode: 'Still_On', DHWTempCmd: '4700' }));
  await assert.rejects(client.postCwu({ DHWMode: 'Stop', DHWTempCmd: '6100' }));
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
    sample(1, high), sample(6, { DHWTempCmd: '6000' }),
  ]);
  prime(high);
  assert.equal(cwu.current().target, 71.5);
  assert.equal(await cwu.set('DHWMode', 'Still_On'), 'unconfirmed');
  assert.equal(await cwu.set('DHWTempCmd', 60), 'confirmed');
  assert.deepEqual(posts, [{ DHWTempCmd: '6000' }]);
  assert.equal(cwu.current().mode, 'Stop');
});

const room = { DevType:'SKZP-02S V2.10 2018-01-13', CH1Mode:'Active', CH1RoomMode:'Comfort',
  CH1RoomTempCom:'2150', CH1RoomTempAct:'2133', CH1MixTempCmd:'3170', DevStatus:'MOD04803211000' };

test('CO1 writes the room comfort setting only and accepts full readback without an echo', async () => {
  const change = { CH1RoomTempCom: '2170' };
  const { cwu: co1, prime, posts } = setup([sample(1, room), sample(6, {...room, ...change})], [], Co1);
  prime(room);
  assert.equal(co1.current().actual, 21.33);
  assert.equal(co1.current().pump, true);
  assert.equal(await co1.set('CH1RoomTempCom', 21.7), 'confirmed');
  assert.equal(co1.current().target, 21.7);
  assert.deepEqual(posts,[change]);
});

test('CO1 waits through echoes and mismatched settings for the requested value', async () => {
  const { cwu: co1, prime, posts } = setup([
    sample(1,room), {FrameType:'DataToSend'}, {FrameType:'DataSent'}, sample(16,room),
    sample(21,{...room,CH1RoomTempCom:'2180'}),sample(26,{...room,CH1RoomTempCom:'2170'}),
  ], [], Co1);
  prime(room);
  assert.equal(await co1.set('CH1RoomTempCom',21.7),'confirmed');
  assert.equal(co1.current().target,21.7);
  assert.deepEqual(posts,[{CH1RoomTempCom:'2170'}]);
});

test('CO1 refuses writes outside Comfort mode, when stopped or missing a room sensor', async () => {
  for (const data of [{CH1Mode:'Stop'},{CH1RoomMode:'Economy'},{CH1Mode:'Timer'},{CH1RoomTempAct:'30000'}]) {
    const row={...room,...data};
    const {cwu:co1,prime,posts}=setup([sample(1,row)],[],Co1);
    prime(row);
    assert.equal(await co1.set('CH1RoomTempCom', 22), 'unconfirmed');
    for (const field of ['CH1MixTempCmd','CH1Mode','DHWMode','CH1RoomTempCmd']) {
      assert.equal(await co1.set(field, 22), 'unconfirmed');
    }
    assert.deepEqual(posts,[]);
  }
  for(const value of [6.9,30.1,21.21, '22',NaN]) assert.equal(comfortCommand(value),undefined);
  assert.equal(comfortCommand(30),'3000');
});

test('CO1 transport allows one exact bounded alias, disabled unless separately enabled', async () => {
  const requests=[];
  const request = async (url, options) => {
    requests.push({url,...options});
    return Response.json(url.endsWith('/login') ? { token: 'fixture' } : base);
  };
  const env = { TIMEL_EMAIL:'fixture@example.invalid', TIMEL_PASSWORD:'fixture' };
  const blocked = new TimelClient(device,env,request,undefined,true,false);
  await blocked.read();
  await assert.rejects(blocked.postCo1({CH1RoomTempCom:'2100'}));
  await assert.rejects(blocked.postCo1({C013:'2100'}));
  const client = new TimelClient(device,env,request,undefined,false,true);
  await client.read();
  for(const payload of [{CH1RoomTempCmd:'2100'},{CH1RoomTempCom:'3010'},{CH1RoomTempCom:'2191'},{CH1RoomTempCom:'0690'},
      {CH1RoomTempCom:'2200',CH1Mode:'Stop'},{CH1RoomTempCom:2200},{C013:'3001'},{C013:'2100',CH1RoomTempCom:'2100'}]) {
    await assert.rejects(client.postCo1(payload));
  }
  await assert.rejects(client.postCwu({DHWMode:'Stop'}));
  assert.equal(requests.filter(r=>r.method==='POST').length,2);
  assert.ok(await client.postCo1({CH1RoomTempCom:'2200'}));
  assert.deepEqual(JSON.parse(requests.at(-1).body),{CH1RoomTempCom:'2200'});
  assert.ok(await client.postCo1({C013:'2100'}));
  assert.deepEqual(JSON.parse(requests.at(-1).body),{C013:'2100'});
  assert.equal(requests.at(-1).url,`https://e.timel.pl/api/controllers/${device}/data`);
});

test('CWU accepts the dated Timel firmware format used on the actual controller', async () => {
  const {cwu,prime,posts}=setup([sample(1,room),sample(3,{...room,DHWTempCmd:'4900'})]);
  prime(room);
  assert.equal(await cwu.set('DHWTempCmd',49),'confirmed');
  assert.deepEqual(posts,[{DHWTempCmd:'4900'}]);
});

test('temperature configuration defaults and malformed pairs fall back independently', () => {
  const defaults={cwu:{min:20,max:60},co1:{min:7,max:30},co2:{min:7,max:30}};
  assert.deepEqual(temperatureRanges(),defaults);
  assert.deepEqual(temperatureRanges({cwuMinTemp:40,cwuMaxTemp:65,co1MinTemp:10.1,co1MaxTemp:31.2}),
    {...defaults,cwu:{min:40,max:65},co1:{min:10.1,max:31.2}});
  const warnings=[];
  for(const config of [{cwuMaxTemp:90},{cwuMinTemp:19},{cwuMinTemp:60},{cwuMaxTemp:50.5},{cwuMaxTemp:null},
    {cwuMaxTemp:'65'},{co1MinTemp:6.9},{co1MaxTemp:50.1},{co1MinTemp:8.05},{co1MinTemp:31}]) {
    assert.deepEqual(temperatureRanges(config,m=>warnings.push(m)),defaults);
  }
  assert.equal(warnings.length,10);
  assert.deepEqual(temperatureRanges({co1MinTemp:12,cwuMaxTemp:89}),{...defaults,co1:{min:12,max:30}});
});

test('both controls and their API transports enforce configured limits while raw values survive', async () => {
  const ranges=temperatureRanges({cwuMinTemp:40,cwuMaxTemp:65,co1MinTemp:16,co1MaxTemp:32});
  const water={DHWTempCmd:'3900'};
  const {cwu,prime,posts}=setup([sample(1,water),sample(6,{DHWTempCmd:'6500'})],[],Cwu,ranges.cwu);
  prime(water);
  assert.equal(cwu.current().target,39);
  assert.equal(await cwu.set('DHWMode','Still_On'),'unconfirmed');
  assert.equal(await cwu.set('DHWTempCmd',39),'unconfirmed');
  assert.equal(await cwu.set('DHWTempCmd',66),'unconfirmed');
  assert.equal(await cwu.set('DHWTempCmd',65),'confirmed');
  assert.deepEqual(posts,[{DHWTempCmd:'6500'}]);
  const {cwu:co1,prime:primeCo1,posts:cv}=setup([sample(1,room),sample(3,{...room,CH1RoomTempCom:'3200'})],[],Co1,ranges.co1);
  primeCo1(room);
  assert.equal(await co1.set('CH1RoomTempCom',15.9),'unconfirmed');
  assert.equal(await co1.set('CH1RoomTempCom',32.1),'unconfirmed');
  assert.equal(await co1.set('CH1RoomTempCom',32),'confirmed');
  assert.deepEqual(cv,[{CH1RoomTempCom:'3200'}]);
  const env={TIMEL_EMAIL:'fixture@example.invalid',TIMEL_PASSWORD:'fixture'};
  const client=new TimelClient(device,env,async url=>Response.json(url.endsWith('/login')?{token:'fixture'}:base),undefined,true,true,ranges);
  await client.read();
  await assert.rejects(client.postCwu({DHWTempCmd:'6600'}));
  await assert.rejects(client.postCo1({CH1RoomTempCom:'3210'}));
  assert.equal(await client.postCwu({DHWTempCmd:'6500'}),true);
  assert.equal(await client.postCo1({CH1RoomTempCom:'3200'}),true);
});

test('CWU accepts decimal setpoints and waits through duplicate and echo frames without resending', async () => {
  const change={DHWTempCmd:'4850'};
  const {cwu,prime,posts}=setup([
    sample(1),sample(1),{FrameType:'DataToSend'},sample(16),{FrameType:'DataSent'},sample(26,change)
  ]);
  prime();
  assert.equal(targetCommand(48.5),'4850');
  assert.equal(await cwu.set('DHWTempCmd',48.5),'confirmed');
  assert.equal(cwu.current().target,48.5);
  assert.deepEqual(posts,[change]);
});

test('CWU confirms the requested field without resending when the other field changes on the controller', async () => {
  const {cwu,prime,posts}=setup([sample(1),sample(3,{DHWTempCmd:'4950',DHWMode:'Still_On'})]);
  prime();
  assert.equal(await cwu.set('DHWTempCmd',49.5),'confirmed');
  assert.deepEqual(posts,[{DHWTempCmd:'4950'}]);
});

test('CO2 matches the coded Timel room fields, waits for readback, and does not touch CO1', async () => {
  const co2={C108:'1840',C112:'1',C113:'1970',C116:'2',CH2Mode:'Active',CH1RoomTempCom:'2150',DevStatus:'MOD04803211100'};
  const {cwu,prime,posts}=setup([sample(1,co2),{FrameType:'DataSent'},sample(11,{...co2,C113:'2020'})],[],Co2);
  prime(co2);
  assert.equal(cwu.current().actual,18.4);
  assert.equal(cwu.current().pump,true);
  assert.equal(await cwu.set('CH1RoomTempCom',20.2),'unconfirmed');
  assert.equal(await cwu.set('C113',20.2),'confirmed');
  assert.deepEqual(posts,[{C113:'2020'}]);
  assert.equal(cwu.current().target,20.2);
  for (const change of [{CH2Mode:'Stop'},{C112:'2'},{C116:'1'},{C108:'30000'}]) {
    const row={...co2,...change};
    const disabled=setup([sample(1,row)],[],Co2);
    disabled.prime(row);
    assert.equal(await disabled.cwu.set('C113',20.2),'unconfirmed');
    assert.deepEqual(disabled.posts,[]);
  }
  assert.equal(cwu.observe(sample(4,{...co2,C113:undefined,CH2RoomTempCom:'1970'})),'invalid');
});

test('CO2 transport opt-in is independent and only writes the supported bounded comfort field', async () => {
  const requests=[];
  const request = async (url, opts) => {
    requests.push({url,...opts});
    return Response.json(url.endsWith('/login') ? { token:'fixture' } : base);
  };
  const env={TIMEL_EMAIL:'fixture@example.invalid',TIMEL_PASSWORD:'fixture'};
  const ranges=temperatureRanges({co2MinTemp:14,co2MaxTemp:29});
  const disabled=new TimelClient(device,env,request,undefined,true,true,ranges);
  await disabled.read();
  await assert.rejects(disabled.postCo2({C113:'1950'}));
  const co2Only=new TimelClient(device,env,request,undefined,false,false,ranges,true);
  await co2Only.read();
  for (const body of [{C113:'3000'},{C113:'1390'},{C113:'2191'},{C113:'1950',C112:'0'},{CH2RoomTempCom:'1950'}]) {
    await assert.rejects(co2Only.postCo2(body));
  }
  await assert.rejects(co2Only.postCo1({CH1RoomTempCom:'1950'}));
  assert.equal(requests.filter(r=>r.method==='POST').length,2);
  assert.ok(await co2Only.postCo2({C113:'1950'}));
  assert.deepEqual(JSON.parse(requests.at(-1).body),{C113:'1950'});
});

test('room thermostats wait for a fresh preflight instead of rejecting an older duplicate', async () => {
  const co2 = { C108:'1840', C112:'1', C113:'1970', C116:'2', CH2Mode:'Active' };
  for (const [Control, data, field] of [[Co1, room, 'CH1RoomTempCom'], [Co2, co2, 'C113']]) {
    const change = { [field]:'2200' };
    const {cwu,prime,advance,posts} = setup([sample(1,data),sample(7,data),sample(12,{...data,...change})],[],Control);
    prime(data);
    advance(5600);
    assert.equal(await cwu.set(field,22),'confirmed');
    assert.deepEqual(posts,[change]);
    const stale = setup(Array.from({length:7},()=>sample(1,data)),[],Control);
    stale.prime(data);
    stale.advance(5600);
    assert.equal(await stale.cwu.set(field,22),'unconfirmed');
    assert.deepEqual(stale.posts,[]);
  }
});

test('all controls poll every five seconds until a matching fresh frame or sixty-second deadline', async () => {
  const co2={C108:'1840',C112:'1',C113:'1970',C116:'2',CH2Mode:'Active'};
  for (const [Control,data,field] of [[Co1,room,'CH1RoomTempCom'],[Co2,co2,'C113'],[Cwu,base,'DHWTempCmd']]) {
    const change={[field]:'2200'};
    for (const acknowledgement of [true,false,new Error('response lost')]) {
      const fixture=setup([sample(1,data),sample(6,data),new Error('temporary error'),
        sample(16,{...data,...change})],[acknowledgement],Control);
      fixture.prime(data);
      const times=[];
      const read=fixture.cwu.client.read;
      fixture.cwu.client.read=async options=>{times.push(fixture.cwu.now());return read(options);};
      assert.equal(await fixture.cwu.set(field,22),'confirmed');
      assert.deepEqual(times,[1000,6000,11000,16000]);
      assert.equal(fixture.cwu.current().target,22);
      assert.deepEqual(fixture.posts,[change]);
    }
    const unchanged=setup([sample(1,data),...Array.from({length:11},(_,i)=>sample(6+i*5,data))],[],Control);
    unchanged.prime(data);
    assert.equal(await unchanged.cwu.set(field,22),'unconfirmed');
    assert.equal(unchanged.cwu.now(),61000);
    assert.equal(unchanged.cwu.current().target,Number(data[field])/100);
    assert.deepEqual(unchanged.posts,[change]);
    const duplicates=setup(Array.from({length:12},()=>sample(1,data)),[],Control);
    duplicates.prime(data);
    assert.equal(await duplicates.cwu.set(field,22),'unconfirmed');
    assert.equal(duplicates.cwu.current(),undefined);
    assert.deepEqual(duplicates.posts,[change]);
  }
});

test('shared transport guard allows only each enabled profile’s exact field and encoding', async () => {
  const requests=[];
  const request = async (url, opts) => {
    requests.push({url,...opts});
    return Response.json(url.endsWith('/login') ? { token:'fixture' } : base);
  };
  const env={TIMEL_EMAIL:'fixture@example.invalid',TIMEL_PASSWORD:'fixture'};
  const client=new TimelClient(device,env,request,undefined,true,true,temperatureRanges(),true);
  await client.read();
  const commands=[['postCwu',{DHWTempCmd:'4850'}],['postCo1',{CH1RoomTempCom:'2150'}],['postCo2',{C113:'1970'}]];
  for(const [method,body] of commands) {
    assert.equal(await client[method](body),true);
    for(const [other,foreign] of commands) if(other!==method) await assert.rejects(client[method](foreign));
    const [field]=Object.keys(body);
    for(const invalid of [{[field]:Number(body[field])},{[field]:`0${body[field]}`},{...body,DHWMode:'Still_On'},null]) {
      await assert.rejects(client[method](invalid));
    }
  }
  assert.equal(await client.postCwu({DHWMode:'Stop'}),true);
  await assert.rejects(client.postCo1({DHWMode:'Stop'}));
  await assert.rejects(client.postCo2({DHWMode:'Stop'}));
  assert.deepEqual(requests.filter(r=>r.method==='POST'&&!r.url.endsWith('/login')).map(r=>JSON.parse(r.body)),
    [...commands.map(([,body])=>body),{DHWMode:'Stop'}]);
});

test('slow GETs do not extend the confirmation deadline or count late matching frames', async () => {
  const {cwu,prime,posts,advance}=setup([sample(1),sample(6),sample(56,{DHWTempCmd:'4900'})]);
  prime();
  let requests=0;
  const read=cwu.client.read;
  cwu.client.read=async options=>{
    const frame=await read(options);
    if (++requests===2) advance(45000);
    if (requests===3) advance(10000);
    return frame;
  };
  assert.equal(await cwu.set('DHWTempCmd',49),'unconfirmed');
  assert.equal(cwu.current(),undefined);
  assert.deepEqual(posts,[{DHWTempCmd:'4900'}]);
  assert.equal(requests,3);
});

test('a pending command ends on shutdown without another read or write', async () => {
  const {cwu,prime,posts}=setup([sample(1),sample(6,{DHWTempCmd:'4900'})]);
  prime();
  const wait=cwu.wait;
  cwu.wait=async (...args)=>{cwu.stop();await wait(...args);};
  assert.equal(await cwu.set('DHWTempCmd',49),'unconfirmed');
  assert.equal(cwu.current().target,47);
  assert.deepEqual(posts,[{DHWTempCmd:'4900'}]);
});

test('all controls display recent advancing reports independently of strict continuity', () => {
  const co2={C108:'1840',C112:'1',C113:'1970',C116:'2',CH2Mode:'Active'};
  for (const [Control,data,field] of [[Co1,room,'CH1RoomTempCom'],[Co2,co2,'C113'],[Cwu,base,'DHWTempCmd']]) {
    const {cwu,prime,advance}=setup([],[],Control);
    prime(data);
    advance(30000);
    const changed=sample(16,{...data,[field]:'2200'});
    assert.equal(cwu.observe(changed),'discontinuity');
    assert.equal(cwu.current(),undefined);
    assert.equal(cwu.reported().target,22);
    advance(30000);
    assert.equal(cwu.observe(changed),'seed');
    advance(30000);
    assert.equal(cwu.observe(changed),'duplicate');
    advance(30000);
    assert.ok(['duplicate','seed'].includes(cwu.observe(changed)));
    assert.equal(cwu.reported(),undefined);
    assert.equal(cwu.current(),undefined);
  }
});

test('read-only report does not authorize a write until strict preflight continuity is restored', async () => {
  const {cwu,prime,posts,advance}=setup([sample(16),sample(18),sample(23,{DHWTempCmd:'4900'})]);
  prime();
  advance(30000);
  assert.equal(cwu.observe(sample(16)),'discontinuity');
  assert.equal(cwu.current(),undefined);
  assert.equal(cwu.reported().target,47);
  assert.equal(await cwu.set('DHWTempCmd',49),'confirmed');
  assert.deepEqual(posts,[{DHWTempCmd:'4900'}]);
  const stale=setup(Array.from({length:15},()=>sample(16)));
  stale.prime();
  stale.advance(30000);
  stale.cwu.observe(sample(16));
  assert.equal(await stale.cwu.set('DHWTempCmd',49),'unconfirmed');
  assert.deepEqual(stale.posts,[]);
});

test('older frames and invalid controller identity do not extend reported state', () => {
  const {cwu,prime,advance}=setup();
  prime();
  advance(1000);
  cwu.observe(sample(0,{DHWTempCmd:'5100'}));
  assert.equal(cwu.reported().target,47);
  cwu.observe(sample(2,{DevId:'different'}));
  assert.equal(cwu.reported(),undefined);
  assert.equal(cwu.current(),undefined);
});

test('superseding before preflight completes never sends the obsolete command', async () => {
  const {cwu,prime,posts}=setup([sample(1)]);
  prime();
  const replacement=new AbortController();
  const read=cwu.client.read;
  cwu.client.read=async options=>{
    const frame=await read(options);
    replacement.abort();
    return frame;
  };
  assert.equal(await cwu.set('DHWTempCmd',49,()=>{},{superseded:replacement.signal}),'superseded');
  assert.deepEqual(posts,[]);
});

test('superseding an issued POST does not abort its transport or resend it', async () => {
  const {cwu,prime,posts}=setup([sample(1),sample(6,{DHWTempCmd:'4900'})]);
  prime();
  const replacement=new AbortController();
  const post=cwu.client.postCwu;
  let signal;
  let finish;
  cwu.client.postCwu=async (body,requestSignal)=>{
    signal=requestSignal;
    await post(body,requestSignal);
    await new Promise(resolve=>{finish=resolve;});
    return true;
  };
  const old=cwu.set('DHWTempCmd',49,()=>{},{superseded:replacement.signal});
  while(!finish) await Promise.resolve();
  replacement.abort();
  assert.equal(signal.aborted,false);
  assert.equal(cwu.busy,true);
  assert.equal(await cwu.set('DHWTempCmd',47),'unconfirmed');
  finish();
  assert.equal(await old,'superseded');
  assert.equal(cwu.busy,false);
  assert.deepEqual(posts,[{DHWTempCmd:'4900'}]);
});

test('a correction back to the currently reported value still sends a fresh command after an obsolete POST', async () => {
  const {cwu,prime,posts}=setup([sample(1),sample(6),sample(11,{DHWTempCmd:'4700'})]);
  prime();
  assert.equal(await cwu.set('DHWTempCmd',47,()=>{},{force:true}),'confirmed');
  assert.deepEqual(posts,[{DHWTempCmd:'4700'}]);
});

test('delayed controller snapshots do not bounce CWU or CO1 before the next verifiable preflight', async () => {
  for (const [Control, data, field, target] of [[Cwu, base, 'DHWTempCmd', 49], [Co1, room, 'CH1RoomTempCom', 22]]) {
    // The cloud serves the previous frame for several seconds after the tap.
    const fixture = setup([], [], Control);
    fixture.prime(data);
    fixture.advance(13000);
    const {cwu, posts} = fixture;
    cwu.client.read = async () => {
      const sec = Math.floor(cwu.now() / 1000);
      if (sec < 21) return sample(1, data);
      return sample(sec, posts.length ? {...data, [field]: String(target * 100)} : data);
    };
    assert.equal(await cwu.set(field,target), 'confirmed');
    assert.deepEqual(posts,[{[field]: String(target * 100)}]);
    assert.equal(cwu.reported().target,target);
  }
});

test('after loss of continuity wait for two coherent advancing samples, not merely a valid-looking report', async () => {
  for (const [Control, data, field, target] of [[Cwu, base, 'DHWTempCmd', 49], [Co1, room, 'CH1RoomTempCom', 22]]) {
    const {cwu,prime,advance,posts} = setup([], [], Control);
    prime(data); advance(30000);
    assert.equal(cwu.observe(sample(16, data)), 'discontinuity');
    cwu.client.read = async () => {
      const sec = Math.floor(cwu.now() / 1000);
      if (sec < 47) return sample(16, data);
      return sample(sec - 15, posts.length ? {...data, [field]: String(target * 100)} : data);
    };
    const sentAt=[];
    assert.equal(await cwu.set(field,target,()=>{}, {onIssued:()=>sentAt.push(cwu.now())}), 'confirmed');
    assert.ok(sentAt[0] >= 47000);
    assert.deepEqual(posts,[{[field]: String(target * 100)}]);
  }
});

test('preflight rejects indefinite duplicates/echoes and a fresh but incompatible mode without a POST', async () => {
  for (const [Control, data, field, target, unsupported] of [[Cwu,base,'DHWTempCmd',49,{DHWMode:'Timer'}], [Co1,room,'CH1RoomTempCom',22,{CH1RoomMode:'Timer'}]]) {
    for (const scenario of ['duplicate','echo','unsupported','wrong-device']) {
      const {cwu,prime,advance,posts} = setup([],[],Control);
      prime(data); advance(13000);
      cwu.client.read = async () => scenario === 'echo' ? {FrameType:'DataSent'} :
          scenario === 'unsupported' ? sample(14,{...data,...unsupported}) :
          sample(1,scenario === 'wrong-device' ? {...data, DevId:'not-the-fixture'} : data);
      assert.equal(await cwu.set(field,target),'unconfirmed');
      assert.deepEqual(posts,[]);
      assert.ok(cwu.now() <= 54000);
    }
  }
});

test('a slow preflight cannot consume the confirmation reserve and still send a command', async () => {
  const {cwu,prime,advance,posts} = setup(); prime();
  cwu.client.read = async () => { advance(42000); return sample(43); };
  assert.equal(await cwu.set('DHWTempCmd',49),'unconfirmed');
  assert.deepEqual(posts,[]);
});

test('documented CWU Stop and setpoint are a single exact POST and both must appear in one advancing readback', async () => {
  const running={DHWMode:'Still_On',DHWTempCmd:'4800'};
  const desired={DHWTempCmd:50,DHWMode:'Stop'};
  const encoded={DHWTempCmd:'5000',DHWMode:'Stop'};
  for(const partial of [{DHWTempCmd:'5000'},{DHWMode:'Stop'}]) {
    const f=setup([sample(1,running),sample(6,{...running,...partial}),sample(11,{...running,...encoded})]);
    f.prime(running);
    assert.equal(await f.cwu.setBatch(desired),'confirmed');
    assert.deepEqual(f.posts,[encoded]);
    assert.equal(f.cwu.now(),11000);
    assert.equal(f.cwu.current().target,50);assert.equal(f.cwu.current().mode,'Stop');
    const g=setup([sample(1,running),...Array.from({length:11},(_,i)=>sample(6+i*5,{...running,...partial}))]);
    g.prime(running);
    assert.equal(await g.cwu.setBatch(desired),'unconfirmed');assert.deepEqual(g.posts,[encoded]);
  }
});

test('guard rejects unverified activation batches, foreign fields, invalid values and disabled transport', async () => {
  for(const fields of [{DHWTempCmd:50,DHWMode:'Still_On'}, {DHWTempCmd:61,DHWMode:'Stop'}, {DHWTempCmd:50,DHWMode:'Stop',BoilerTempCmd:70}, {DHWTempCmd:50,CH1RoomTempCom:21}]) {
    const f=setup([sample(1)]);f.prime();assert.equal(await f.cwu.setBatch(fields),'unconfirmed');assert.deepEqual(f.posts,[]);
  }
  const f=setup([sample(1,room)],[],Co1);f.prime(room);
  assert.equal(await f.cwu.setBatch({CH1RoomTempCom:22,DHWTempCmd:50}),'unconfirmed');assert.deepEqual(f.posts,[]);
  const calls=[];
  const env={TIMEL_EMAIL:'fixture@example.invalid',TIMEL_PASSWORD:'fixture'};
  const request=async(url,options)=>{calls.push({url,...options});return Response.json(url.endsWith('/login')?{token:'fixture'}:base);};
  const both={DHWTempCmd:'5000',DHWMode:'Stop'};
  const writer=new TimelClient(device,env,request,undefined,true,true,temperatureRanges(),true);
  await writer.read();
  assert.equal(await writer.postCwu(both),true);
  assert.deepEqual(JSON.parse(calls.at(-1).body),both);
  await assert.rejects(writer.postCo1(both));await assert.rejects(writer.postCo2(both));
  const readOnly=new TimelClient(device,env,request,undefined,false,true,temperatureRanges(),true);await readOnly.read();
  const before=calls.length;await assert.rejects(readOnly.postCwu(both));assert.equal(calls.length,before);
});

test('cross-circuit batch uses only evidenced writable keys and requires simultaneous fresh confirmation', async () => {
  const {setCombined}=require('./cwu');
  const initial={...base,...room,DHWTempCmd:'5000',DHWMode:'Stop'};
  const expected={DHWMode:'Still_On',CH1RoomTempCom:'1990'};
  for(const partial of ['none','mode-only','room-only','alternating','bad-alias']) {
    let now=0;const posts=[];
    const client={async read(){
      const sec=Math.floor(now/1000);
      if(!posts.length)return sample(sec,initial);
      const changes=partial==='none'?expected:partial==='mode-only'?{DHWMode:'Still_On'}:partial==='room-only'?{CH1RoomTempCom:'1990'}:partial==='bad-alias'?{...expected,C013:'1980'}:
        sec%10===6?{DHWMode:'Still_On'}:{CH1RoomTempCom:'1990'};
      return sample(sec,{...initial,...changes});
    },async postCombined(body,signal){assert.ok(signal instanceof AbortSignal);posts.push(body);return true;}};
    const options={now:()=>now,wait:async ms=>{now+=ms;}};
    const cwu=new Cwu(client,device,options),co1=new Co1(client,device,options);
    for(const c of [cwu,co1])assert.equal(c.observe(sample(0,initial)),'seed');now=1000;
    for(const c of [cwu,co1])assert.equal(c.observe(sample(1,initial)),'fresh');
    const result=await setCombined([{control:cwu,values:{DHWMode:'Still_On'}},{control:co1,values:{CH1RoomTempCom:19.9}}]);
    assert.equal(result,partial==='none'?'confirmed':'unconfirmed');assert.deepEqual(posts,[expected]);
    assert.equal(cwu.busy,false);assert.equal(co1.busy,false);
  }
});

test('combined transport independently enforces opt-in, ranges and the exact cross-circuit allowlist', async()=>{
  const calls=[];
  const env={TIMEL_EMAIL:'fixture@example.invalid',TIMEL_PASSWORD:'fixture'};
  const request=async(url,options)=>{calls.push({url,...options});return Response.json(url.endsWith('/login')?{token:'fixture'}:base);};
  const expected={DHWMode:'Still_On',CH1RoomTempCom:'1990'};
  const ranges=temperatureRanges({co1MinTemp:10,co1MaxTemp:24});
  for(const [cwuEnabled,co1Enabled] of [[true,true],[false,true],[true,false]]) {
    const writer=new TimelClient(device,env,request,undefined,cwuEnabled,co1Enabled,ranges,true);await writer.read();
    const before=calls.length;
    if(cwuEnabled&&co1Enabled){
      assert.equal(await writer.postCombined(expected),true);
      assert.deepEqual(JSON.parse(calls.at(-1).body),expected);
      assert.equal(await writer.postCombined({DHWTempCmd:'5000',CH1RoomTempCom:'1990'}),true);
      assert.equal(await writer.postCombined({DHWTempCmd:'5000',C013:'1990'}),true);
    } else {await assert.rejects(writer.postCombined(expected));await assert.rejects(writer.postCombined({DHWMode:'Still_On',C013:'1990'}));assert.equal(calls.length,before);}
    for(const invalid of [{...expected,C013:'1980'},{...expected,C113:'1990'},{...expected,DHWTempCmd:'5000'},
      {...expected,CH1RoomTempCom:'2490'},{...expected,CH1RoomTempCom:1990},{...expected,BoilerTempCmd:'5000'}, {DHWMode:'Still_On'},null]) {
      const before=calls.length;await assert.rejects(writer.postCombined(invalid));assert.equal(calls.length,before);
    }
  }
});

const codedRoom = { C008: '2040', C012: '1', C013: '2100', C016: '2', DevStatus: 'MOD04803211000' };
test('CO1 prefers coded target and modes for presentation; disagreements disable writes', async () => {
  for (const extra of [{CH1RoomTempCom:'1980'}, {CH1RoomMode:'Economy'}, {CH1Mode:'Stop'}, {CH1RoomTempAct:'1980'}]) {
    const row={...codedRoom,...extra};
    const f=setup([sample(1,row)],[],Co1); f.prime(row);
    const {actual,target,circuit,roomMode,pump}=f.cwu.reported();
    assert.deepEqual({actual,target,circuit,roomMode,pump},{actual:20.4,target:21,circuit:'Active',roomMode:'Comfort',pump:true});
    assert.equal(await f.cwu.set('CH1RoomTempCom',22),'unconfirmed'); assert.deepEqual(f.posts,[]);
  }
});

test('CO1 coded-only, mixed and equivalent aliases send only C013 and confirm from it', async () => {
  for (const extra of [{}, {CH1RoomTempCom:'2100', CH1Mode:'Active', CH1RoomMode:'Comfort', CH1RoomTempAct:'2040'},
      {C012:undefined,C016:undefined,C008:undefined,CH1Mode:'Active',CH1RoomMode:'Comfort',CH1RoomTempAct:'2040'}]) {
    const row={...codedRoom,...extra};
    const applied={...row,C013:'2170',...(extra.CH1RoomTempCom ? {CH1RoomTempCom:'2170'} : {})};
    const f=setup([sample(1,row),{FrameType:'DataSent',...applied},sample(11,applied)],[],Co1);f.prime(row);
    assert.equal(await f.cwu.set('CH1RoomTempCom',21.7),'confirmed');
    assert.deepEqual(f.posts,[{C013:'2170'}]);
  }
});

test('CO1 selects its wire alias from preflight, not the earlier UI report or a caller-provided key', async()=>{
  for (const [before,next,after,body] of [
    [room,codedRoom,{...codedRoom,C013:'2170'},{C013:'2170'}],
    [codedRoom,room,{...room,CH1RoomTempCom:'2170'},{CH1RoomTempCom:'2170'}],
  ]) {
    const f=setup([sample(2,next),sample(7,after)],[],Co1);f.prime(before);f.advance(1000);
    assert.equal(await f.cwu.set('C013',21.7),'unconfirmed');
    assert.equal(await f.cwu.set('CH1RoomTempCom',21.7),'confirmed');assert.deepEqual(f.posts,[body]);
  }
});

test('CO1 rejects ambiguous/stale preflight, invalid targets, modes and missing sensors without a POST',async()=>{
  for (const patch of [{CH1RoomTempCom:'1980'}, {C013:'',CH1RoomTempCom:'2100'},
    {C013:'30000'}, {C013:2100}, {C013:'2101'}, {C016:'3'}, {C016:undefined},
    {C012:'0'}, {C012:null}, {C008:'30000'}, {C008:undefined}]) {
    const f=setup([sample(2,{...codedRoom,...patch})],[],Co1);f.prime(codedRoom);f.advance(1000);
    assert.equal(await f.cwu.set('CH1RoomTempCom',21.7),'unconfirmed');assert.deepEqual(f.posts,[],JSON.stringify(patch));
  }
  const f=setup(Array.from({length:25},()=>sample(1,codedRoom)),[],Co1);f.prime(codedRoom);f.advance(6000);
  assert.equal(await f.cwu.set('CH1RoomTempCom',21.7),'unconfirmed');assert.deepEqual(f.posts,[]);
});

test('CO1 matching numbers in echoes, older frames, changed key, conflict or invalid mode/sensor are not acknowledgements',async()=>{
  for (const readback of [
    sec=>({...sample(sec,{...codedRoom,C013:'2170'}),FrameType:'DataSent'}),
    ()=>sample(1,{...codedRoom,C013:'2170'}),
    sec=>sample(sec,{...room,CH1RoomTempCom:'2170'}),
    sec=>sample(sec,{...codedRoom,C013:'2170', CH1RoomTempCom:'2100'}),
    sec=>sample(sec,{...codedRoom,C013:'2170',C016:'1'}),
    sec=>sample(sec,{...codedRoom,C013:'2170',C008:'30000'}),
  ]) {
    const f=setup([sample(1,codedRoom),...Array.from({length:12},(_,i)=>readback(6+i*5))],[],Co1);f.prime(codedRoom);
    assert.equal(await f.cwu.set('CH1RoomTempCom',21.7),'unconfirmed');
    assert.deepEqual(f.posts,[{C013:'2170'}]);
  }
});

test('one combined CWU/CO1 transaction takes the coded CO1 wire key only, requires full same-key readback',async()=>{
  const {setCombined}=require('./cwu');
  for(const matching of [true,false]){
    let now=0; const posts=[];
    const row=sample(1,codedRoom);
    const client={async read(){return sample(now/1000,now===1000?codedRoom:
      {...(matching?{...codedRoom,C013:'2190'}:{...room,CH1RoomTempCom:'2190'}),DHWMode:'Still_On'});},
      async postCombined(body){posts.push({...body});return true;}};
    const opts={now:()=>now,wait:async ms=>{now+=ms;}};
    const cwu=new Cwu(client,device,opts),co1=new Co1(client,device,opts);
    for(const c of [cwu,co1])c.observe(sample(0,codedRoom));now=1000;for(const c of [cwu,co1])c.observe(row);
    assert.equal(await setCombined([{control:cwu,values:{DHWMode:'Still_On'}},{control:co1,values:{CH1RoomTempCom:21.9}}]),matching?'confirmed':'unconfirmed');
    assert.deepEqual(posts,[{DHWMode:'Still_On',C013:'2190'}]);
  }
});

test('confirmation and no-op comparison use the exact validated wire setpoint instead of an imprecise input float', async () => {
  for (const [Control,row,logical,wire,requested,encoded] of [
    [Co1,room,'CH1RoomTempCom','CH1RoomTempCom',21.700000000000003,'2170'],
    [Co1,codedRoom,'CH1RoomTempCom','C013',21.700000000000003,'2170'],
    [Co2,{C108:'1840',C112:'1',C113:'1970',C116:'2'},'C113','C113',21.700000000000003,'2170'],
    [Cwu,base,'DHWTempCmd','DHWTempCmd',48.300000000000004,'4830'],
  ]) {
    const changed = {...row,[wire]:encoded};
    const f=setup([sample(1,row),sample(6,changed)],[],Control);f.prime(row);
    assert.equal(await f.cwu.set(logical,requested),'confirmed');
    assert.deepEqual(f.posts,[{[wire]:encoded}]);
    const g=setup([sample(1,changed)],[],Control);g.prime(changed);
    assert.equal(await g.cwu.set(logical,requested),'confirmed');
    assert.deepEqual(g.posts,[]);
  }
});

test('setpoint normalization does not change validation or the configured bounds',async()=>{
  const f=setup([sample(1,codedRoom)],[],Co1,{min:10,max:22});
  f.prime(codedRoom);
  for (const bad of [22.000000000000004,9.999999999999998,21.731,'21.7',NaN]) {
    assert.equal(await f.cwu.set('CH1RoomTempCom',bad),'unconfirmed');
  }
  assert.deepEqual(f.posts,[]);
});

// Sanitized values from the user's advancing SKZP-02S room report. The web
// panel's C013 and the named controller fields are not synchronized here.
const legacyOverlay = {
  DevType:'SKZP-02S V2.10 2018-01-13', CH1RoomTempAct:'2039',
  CH1RoomTempCom:'1990', CH1RoomTempCmd:'1990', CH1RoomTempEco:'1900',
  CH1Mode:'Active', CH1RoomMode:'Comfort', C013:'2100',
  CH1MixTempAct:'2428', CH1MixTempCmd:'2000', CH1MixValueAct:'2',
  DevStatus:'CZU00000001000', DHWMode:'Stop', DHWTempCmd:'5000', BoilerTempAct:'6510',
};

test('actual legacy report with corroborated active comfort command ignores differing C013 panel value',async()=>{
  const applied = {...legacyOverlay,CH1RoomTempCom:'2000',CH1RoomTempCmd:'2000'};
  const f=setup([sample(1,legacyOverlay),
    sample(6,{...legacyOverlay,C013:'2000'}),
    sample(11,{...legacyOverlay,CH1RoomTempCom:'2000'}),
    sample(16,applied)],[],Co1);
  f.prime(legacyOverlay);
  const state=f.cwu.reported();
  assert.equal(state.actual,20.39);assert.equal(state.target,19.9);assert.equal(state.wireField,'CH1RoomTempCom');
  assert.equal(await f.cwu.set('CH1RoomTempCom',20),'confirmed');
  assert.deepEqual(f.posts,[{CH1RoomTempCom:'2000'}]);
  assert.equal(f.cwu.reported().target,20);
  assert.equal(f.cwu.now(),16000);
});

test('legacy overlay requires physical named comfort and effective command in one fresh report',async()=>{
  for (const patch of [
    {C013:'2000'}, {CH1RoomTempCom:'2000'}, {CH1RoomTempCmd:'2000'},
    {CH1RoomTempCom:'2000',CH1RoomTempCmd:undefined,C013:undefined},
    {CH1RoomTempCom:'2000',CH1RoomTempCmd:'2000',C012:'1'},
    {CH1RoomTempCom:'2000',CH1RoomTempCmd:'2000',CH1RoomMode:'Economy'},
  ]) {
    const f=setup([sample(1,legacyOverlay),...Array.from({length:12},(_,i)=>sample(6+i*5,{...legacyOverlay,...patch}))],[],Co1);
    f.prime(legacyOverlay);
    assert.equal(await f.cwu.set('CH1RoomTempCom',20),'unconfirmed',JSON.stringify(patch));
    assert.deepEqual(f.posts,[{CH1RoomTempCom:'2000'}]);
  }
});

test('legacy overlay exception does not authorize writes in ambiguous, missing or malformed effective command frames',async()=>{
  for (const patch of [
    {CH1RoomTempCmd:'2000'}, {CH1RoomTempCmd:undefined},
    {CH1RoomTempCmd:'bad'}, {C013:'bad'}, {C008:'2039'},
    {C012:'1'}, {C016:'2'}, {CH1RoomTempAct:'30000'},
    {CH1Mode:'Stop'}, {CH1RoomMode:'Economy'},
    // Even when the panel value and named target agree, the visible effective
    // command disproves the claimed physical setpoint.
    {C013:'1990',CH1RoomTempCmd:'2100'},
  ]) {
    const f=setup([sample(1,{...legacyOverlay,...patch})],[],Co1);
    if(patch.C013==='bad') f.cwu.observe(sample(0,{...legacyOverlay,...patch}));
    else f.prime({...legacyOverlay,...patch});
    assert.equal(await f.cwu.set('CH1RoomTempCom',20),'unconfirmed',JSON.stringify(patch));
    assert.deepEqual(f.posts,[]);
  }
});

test('CO1 30s poll discontinuity waits for coherent preflight and never lowers freshness limits',async()=>{
  const f=setup([],[],Co1);
  f.prime(legacyOverlay); f.advance(30000);
  assert.equal(f.cwu.observe(sample(25,legacyOverlay)),'discontinuity');
  assert.equal(f.cwu.current(),undefined);assert.equal(f.cwu.reported().target,19.9);
  // A normal five-second trailing batch after the user's edit.
  f.advance(5000);
  f.cwu.client.read=async()=>{
    const sec=f.cwu.now()/1000;
    return sample(sec < 40 ? 25 : sec,
      f.posts.length ? {...legacyOverlay,CH1RoomTempCom:'2000',CH1RoomTempCmd:'2000'} : legacyOverlay);
  };
  const sent=[];
  assert.equal(await f.cwu.set('CH1RoomTempCom',20,()=>{}, {onIssued:()=>sent.push(f.cwu.now())}),'confirmed');
  assert.ok(sent[0]>=42000);
  assert.deepEqual(f.posts,[{CH1RoomTempCom:'2000'}]);
});

test('sanitized CO1 failure reasons expose only categories, not report values or identities',async()=>{
  for(const [changes,reason] of [
    [{C013:undefined},'missing room comfort setpoint'],
    [{C013:'raw-secret'},'malformed room comfort setpoint'],
    [{C016:undefined},'missing or malformed CO1 mode'],
    [{C016:'1'},'CO1 not active in Comfort mode'],
    [{C008:'30000'},'missing or malformed CO1 room sensor'],
    [{CH1RoomTempCom:'1980'},'conflicting coded and legacy CO1 fields'],
    [{TimeStamp:'bad-secret'},'missing or malformed controller timestamps'],
  ]){
    const f=setup([sample(2,{...codedRoom,...changes})],[],Co1);f.prime(codedRoom);f.advance(1000);
    assert.equal(await f.cwu.set('CH1RoomTempCom',21.7),'unconfirmed');
    assert.ok(f.cwu.reason.includes(reason),f.cwu.reason);
    assert.ok(!f.cwu.reason.includes('secret'));assert.deepEqual(f.posts,[]);
  }
  const f=setup([sample(1,codedRoom),...Array.from({length:12},(_,i)=>sample(6+i*5,{...codedRoom,C013:'secret'}))],[],Co1);
  f.prime(codedRoom);assert.equal(await f.cwu.set('CH1RoomTempCom',21.7),'unconfirmed');
  assert.ok(f.cwu.reason.includes('malformed room comfort setpoint'));assert.ok(!f.cwu.reason.includes('secret'));
  assert.deepEqual(f.posts,[{C013:'2170'}]);
});

test('legacy overlay command cannot switch to an uncorroborated alias at preflight',async()=>{
  for(const updated of [
    {...legacyOverlay,CH1RoomTempCmd:undefined,C013:'1990'},
    {...codedRoom},
    {...legacyOverlay,CH1RoomTempCmd:undefined,C013:undefined},
  ]) {
    const f=setup([sample(2,updated)],[],Co1);f.prime(legacyOverlay);f.advance(1000);
    assert.equal(await f.cwu.set('CH1RoomTempCom',20),'unconfirmed');
    assert.deepEqual(f.posts,[]);
    assert.ok(f.cwu.reason.includes('legacy CO1 effective setpoint not corroborated'));
  }
});
