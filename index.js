'use strict';

const { sensors, co2Sensor, fuelReadings, validFuelCorrection, boilerDiagnostics, cwuDiagnostics, co1Diagnostics, alarmTextMaxBytes, Readings, TimelClient, CredentialsError } = require('./telemetry');
const { Cwu, Co1, Co2, comfortField, co2ComfortField, targetCommand, comfortCommand, modes, temperatureRanges, setCombined } = require('./cwu');
const plugin = '@buslowicz/homebridge-timel';
const alias = 'TimelReadOnly';
const contacts = [
  ['BurnerHeating', 'Kocioł grzeje'],
  ['BoilerAlarm', 'Alarm kotła'],
];

const accessoryNameKey = {
  DHWTempAct: 'cwuName',
  CH1RoomTempAct: 'co1Name',
  CH2RoomTempAct: 'co2Name',
};
function customName(value) {
  if (typeof value !== 'string') return;
  const name = value.trim();
  if (name && Buffer.byteLength(name, 'utf8') <= 64 && !/[\x00-\x1f\x7f]/.test(name)) return name;
}

class Platform {
  cached = new Map();
  readings = new Readings();
  channels = [];
  delay = 30000;
  stopped = false;
  writeInProgress = false;
  writeRevision = 0;
  polling = false;
  controlReadbackUntil = 0;
  controlCharacteristics = new Map();
  pendingWrites = new Map();
  activeBatch;
  controlWindowMs = 5000;
  idleSyncDue = Infinity;
  controlWindowUntil = 0;
  controlNow = () => performance.now();

  constructor(log, config, api) {
    Object.assign(this, { log, config, api });
    const cwuEnabled = config.cwuControl === true;
    const co1Enabled = config.co1Control === true;
    const co2Enabled = config.co2Control === true;
    const correction = config.fuelCorrectionFactor;
    this.fuelFactor = validFuelCorrection(correction) ? correction : 1;
    if (correction !== undefined && !validFuelCorrection(correction)) log.warn?.('Invalid fuel correction factor; using 1.');
    this.ranges = temperatureRanges(config, message => log.warn?.(message));
    this.client = new TimelClient(config.controllerId, process.env, fetch, config.credentialsFile, cwuEnabled, co1Enabled, this.ranges, co2Enabled);
    const options = (label, range) => ({ range, onIssue: ({ uptime, clock, local }) => {
      log.warn?.(`${label} controller timestamps lost continuity: uptime delta=${uptime}s, clock delta=${clock}s, arrival delta=${local}s.`);
    } });
    if (cwuEnabled) this.cwu = new Cwu(this.client, config.controllerId, options('CWU', this.ranges.cwu));
    if (co1Enabled) this.co1 = new Co1(this.client, config.controllerId, options('CO1', this.ranges.co1));
    if (co2Enabled) this.co2 = new Co2(this.client, config.controllerId, options('CO2', this.ranges.co2));
    api.on('didFinishLaunching', () => {
      this.configureSensors();
      this.idleSyncDue = this.controlNow() + 30000;
      this.refresh();
      this.timer = setInterval(() => this.refresh(), 1000);
      // Establish fresh thermostat continuity soon after restart, without writes.
      if (this.cwu || this.co1 || this.co2) this.controlReadbackUntil = performance.now() + 12000;
      void this.poll();
    });
    api.on('shutdown', () => {
      this.stopped = true;
      this.cwu?.stop();
      this.co1?.stop();
      this.co2?.stop();
      this.pendingWrites.clear();
      clearTimeout(this.controlFlushTimer);
      clearInterval(this.timer);
      clearTimeout(this.next);
      clearTimeout(this.controlNotifyTimer);
    });
  }

  configureAccessory(accessory) {
    this.cached.set(accessory.UUID, accessory);
  }

  configureSensors() {
    const { hap, platformAccessory: Accessory } = this.api;
    const C = hap.Characteristic;
    const definitions = this.co2 ? [...sensors, co2Sensor] : sensors;
    for (const [field, name, minValue, maxValue, options = {}] of definitions) {
      if (field === 'WeaTempAct' && this.config.outdoor === false) continue;
      const uuid = hap.uuid.generate(['homebridge-timel-readonly', this.config.controllerId, field].join('/'));
      const existing = this.cached.get(uuid);
      const aliasKey = accessoryNameKey[field];
      const configured = aliasKey ? this.config[aliasKey] : undefined;
      const displayName = customName(configured);
      if (configured !== undefined && configured !== '' && !displayName) this.log.warn?.(`Invalid ${aliasKey}; using the default name.`);
      const accessory = existing ?? new Accessory(displayName ?? name, uuid);
      this.cached.delete(uuid);
      const service = accessory.getService(hap.Service.TemperatureSensor)
        ?? accessory.addService(hap.Service.TemperatureSensor, displayName ?? name);
      const temp = service.getCharacteristic(C.CurrentTemperature);
      temp.setProps({ minValue, maxValue, minStep: 0.01 });
      const fault = service.getCharacteristic(C.StatusFault);
      this.bindReading(field, temp, fault, { clearWhenUnavailable: options.clearWhenUnavailable });
      let controlService;
      let controlName;
      if (field === 'BoilerTempAct') {
        service.setPrimaryService(true);
        this.configureReadOnlyService(accessory, 'fuel-usage', 'Timel Fuel Usage', fuelReadings, undefined, this.fuelFactor);
        this.configureReadOnlyService(accessory, 'boiler-diagnostics', 'Timel Boiler Diagnostics',
          boilerDiagnostics, hap.Units.CELSIUS);
      } else if (field === 'DHWTempAct') {
        service.setPrimaryService(true);
        this.configureReadOnlyService(accessory, 'cwu-diagnostics', 'Timel CWU Diagnostics',
          cwuDiagnostics, hap.Units.CELSIUS);
        controlService = this.configureCwu(accessory, service);
        controlName = 'CWU';
      } else if (field === 'CH1RoomTempAct') {
        service.setPrimaryService(true);
        this.configureReadOnlyService(accessory, 'co1-diagnostics', 'Timel CO1 Diagnostics',
          co1Diagnostics, hap.Units.CELSIUS);
        controlName = 'Podłogówka';
        controlService = this.configureRoomThermostat(accessory, service, this.co1, this.ranges.co1, 'CO1', comfortField, controlName);
      }
      if (field === 'CH2RoomTempAct') {
        controlName = 'CO2';
        controlService = this.configureRoomThermostat(accessory, service, this.co2, this.ranges.co2, 'CO2', co2ComfortField, controlName);
      }
      if (aliasKey && (displayName || accessory.context?.timelCustomName)) {
        this.applyAccessoryName(accessory, service, controlService, displayName, name, controlName);
        if (existing) this.api.updatePlatformAccessories?.([accessory]);
      }
      if (!existing) this.api.registerPlatformAccessories(plugin, alias, [accessory]);
    }
    this.configureContacts();
    if (this.cached.size) this.api.unregisterPlatformAccessories(plugin, alias, [...this.cached.values()]);
    this.cached.clear();
  }

  applyAccessoryName(accessory, sensor, control, preferred, fallback, controlFallback) {
    const { hap } = this.api;
    const name = preferred ?? fallback;
    accessory.displayName = name;
    accessory.context ??= {};
    if (preferred) accessory.context.timelCustomName = true;
    else delete accessory.context.timelCustomName;
    const info = accessory.getService(hap.Service.AccessoryInformation);
    const updateName = (service, value) => {
      if (!service) return;
      service.displayName = value;
      service.getCharacteristic(hap.Characteristic.Name).updateValue(value);
    };
    if (info) info.getCharacteristic(hap.Characteristic.Name).updateValue(name);
    updateName(sensor, name);
    updateName(control, preferred ?? controlFallback);
  }

  configureCwu(accessory, temperature) {
    const { hap } = this.api;
    const service = this.configureControlService(accessory, temperature, this.cwu, hap.Service.HeaterCooler, 'CWU');
    if (!service) return;
    const C = hap.Characteristic;
    const temp = service.getCharacteristic(C.CurrentTemperature);
    temp.setProps({ minValue: 0, maxValue: 100, minStep: 0.01 });
    const active = service.getCharacteristic(C.Active);
    const current = service.getCharacteristic(C.CurrentHeaterCoolerState);
    const targetMode = service.getCharacteristic(C.TargetHeaterCoolerState);
    this.bindFixedControlValue(targetMode, C.TargetHeaterCoolerState.HEAT);
    const threshold = service.getCharacteristic(C.HeatingThresholdTemperature);
    this.bindControlTemperature(threshold, this.cwu, 'CWU', 'DHWTempCmd', this.ranges.cwu, targetCommand);
    const known = () => {
      const reading = this.cwu.reported();
      if (modes.has(reading?.mode)) return reading;
    };
    this.bindControlState(this.cwu, [active, current, threshold], [
      [temp, () => this.cwu.reported()?.actual ?? this.readings.get('DHWTempAct', performance.now())],
      [active, () => {
        const reading = known();
        if (reading) return reading.mode === 'Stop' ? C.Active.INACTIVE : C.Active.ACTIVE;
      }],
      [current, () => {
        const reading = known();
        if (reading?.mode === 'Stop') return C.CurrentHeaterCoolerState.INACTIVE;
        if (reading?.pump !== undefined) return reading.pump ? C.CurrentHeaterCoolerState.HEATING : C.CurrentHeaterCoolerState.IDLE;
      }],
      [threshold, () => {
        const target = this.cwu.reported()?.target;
        if (targetCommand(target, this.ranges.cwu)) return target;
      }],
    ]);
    this.bindControlWrite(active, this.cwu, 'CWU', 'DHWMode', value => {
      if (value !== C.Active.ACTIVE && value !== C.Active.INACTIVE) throw this.controlUnavailable();
      return value === C.Active.ACTIVE ? 'Still_On' : 'Stop';
    });
    return service;
  }

  controlUnavailable() {
    const { HapStatusError, HAPStatus } = this.api.hap;
    return new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  async setControl(control, label, field, value, responseCharacteristic, displayValue) {
    const previous = this.pendingWrites.get(responseCharacteristic);
    if (!this.stopped && previous?.value === displayValue) {
      this.resetIdleSync();
      return displayValue;
    }
    if (this.stopped || !control.canRequest(field, value)) {
      const reason = control.requestBlockReason?.(field, value) ?? 'verified data or supported setting unavailable';
      this.log.warn?.(`${label} ${field} unconfirmed: command not sent; ${reason}.`);
      throw this.controlUnavailable();
    }
    const now = this.controlNow();
    this.resetIdleSync(now);
    const stop = field === 'DHWMode' && value === 'Stop';
    const wasActive = this.activeBatch?.requests.includes(previous);
    // Leading:false, trailing:true: the first new edit opens a fixed window;
    // later edits only replace the desired value and never restart that timer.
    let readyAt = previous && !wasActive ? previous.readyAt : this.controlWindowUntil;
    if (!previous || wasActive) {
      if (readyAt <= now) readyAt = this.controlWindowUntil = now + this.controlWindowMs;
    }
    const request = { control, label, field, target: value, characteristic: responseCharacteristic,
      value: displayValue, queuedAt: now, readyAt: stop ? now : readyAt,
      force: !!(previous?.force || previous?.issued), issued: false };
    this.pendingWrites.set(responseCharacteristic, request);
    const batch = this.activeBatch;
    if (batch && stop) {
      // Stop is explicit and urgent, even while a confirmation is pending.
      // Commands not yet issued can remain queued; never replay an issued one.
      for (const old of batch.requests) {
        if (batch.issued && this.pendingWrites.get(old.characteristic) === old) {
          this.pendingWrites.delete(old.characteristic);
          this.log.warn?.(`${old.label} ${old.field} unconfirmed: interrupted by requested CWU stop.`);
        }
      }
      batch.cancel.abort();
    } else if (batch && wasActive && (!batch.issued || batch.requests.every(old => this.pendingWrites.get(old.characteristic) !== old))) {
      // Preserve verification of unchanged fields in an already-issued batch.
      // A replacement may stop confirmation only when every issued field has
      // been superseded (or no POST has gone out yet).
      batch.cancel.abort();
    }
    this.refresh();
    this.scheduleControls();
    return displayValue;
  }

  resetIdleSync(now = this.controlNow()) {
    this.idleSyncDue = now + 30000;
    // Reset the recurring idle pull on accepted user interactions. A current
    // read may finish; the flush cannot start a parallel read or write.
    if (!this.polling && !this.writeInProgress) this.planPoll(30000);
  }

  pendingTarget(control) {
    return [...this.pendingWrites.values()].find(request => request.control === control && request.field === 'DHWTempCmd');
  }

  runnableAt(request) {
    // The panel shows combined Stop+temperature; atomic Heat+temperature is
    // not proven. Don't enable CWU until the separately requested target is
    // confirmed; a failed/expired target also cancels that pending activation.
    if (request.field === 'DHWMode' && request.target === 'Still_On' && this.pendingTarget(request.control)) return Infinity;
    return request.readyAt;
  }

  discardRequest(request, reason) {
    if (this.pendingWrites.get(request.characteristic) !== request) return;
    this.pendingWrites.delete(request.characteristic);
    this.log.warn?.(`${request.label} ${request.field} unconfirmed: ${reason}.`);
    if (request.field === 'DHWTempCmd') {
      const heat = [...this.pendingWrites.values()].find(item => item.control === request.control && item.field === 'DHWMode' && item.target === 'Still_On');
      if (heat) {
        this.pendingWrites.delete(heat.characteristic);
        this.log.warn?.('CWU DHWMode command not sent: requested target not confirmed; activation cancelled.');
      }
    }
  }

  scheduleControls() {
    if (this.stopped || this.writeInProgress || this.polling) return;
    clearTimeout(this.controlFlushTimer);
    if (!this.pendingWrites.size) return;
    const now = this.controlNow();
    const nextAt = Math.min(...[...this.pendingWrites.values()].map(item => this.runnableAt(item)));
    if (nextAt > now) {
      this.controlFlushTimer = setTimeout(() => this.scheduleControls(), nextAt - now);
      this.controlFlushTimer.unref?.();
      return;
    }
    this.writeInProgress = true;
    this.writeRevision++;
    clearTimeout(this.next);
    this.confirmation = this.confirmControls();
  }

  selectBatch() {
    const now = this.controlNow();
    for (const item of [...this.pendingWrites.values()]) {
      if (now - item.queuedAt > 65000) this.discardRequest(item, 'expired before sending command');
    }
    const queued = [...this.pendingWrites.values()];
    const stop = queued.find(item => item.field === 'DHWMode' && item.target === 'Stop');
    if (stop) {
      // Don't let any other circuit's preflight delay Stop. An explicit valid
      // CWU target may accompany it using the confirmed panel payload shape.
      const target = this.pendingTarget(stop.control);
      return target ? [target, stop] : [stop];
    }
    const ready = queued.filter(item => this.runnableAt(item) <= now);
    if (!ready.length) return [];
    // CO2 combined writes were not observed; only use its existing single field.
    if (ready[0].label === 'CO2') return [ready[0]];
    return ready.filter(item => item.label === 'CWU' || item.label === 'CO1');
  }

  writeBatch(requests, onFrame, options) {
    const groups = new Map();
    for (const request of requests) {
      if (!groups.has(request.control)) groups.set(request.control, {});
      groups.get(request.control)[request.field] = request.target;
    }
    if (requests.length === 1) {
      const { control, field, target } = requests[0];
      return control.set(field, target, (frame, result) => onFrame(frame, new Map([[control, result]])), options);
    }
    return setCombined([...groups].map(([control, values]) => ({control, values})), onFrame, options);
  }

  async confirmControls() {
    try {
      while (this.pendingWrites.size && !this.stopped) {
        const requests = this.selectBatch();
        if (!requests.length) break;
        const batch = { requests, issued: false, cancel: new AbortController() };
        this.activeBatch = batch;
        let outcome;
        try {
          outcome = await this.writeBatch(requests, (frame, outcomes) => {
            if (this.stopped) return;
            const results = [...outcomes.values()];
            if (results.includes('fresh')) { this.readings.accept(frame, performance.now()); this.delay = 30000; }
            if (results.some(result => ['fresh','seed','discontinuity','invalid'].includes(result))) {
              for (const other of [this.cwu, this.co1, this.co2]) {
                if (other && !outcomes.has(other)) other.observe(frame);
              }
            }
            this.refresh();
          }, {
            superseded: batch.cancel.signal, force: requests.some(request => request.force),
            onIssued: () => { batch.issued = true; for (const request of requests) request.issued = true; },
            timeoutMs: 60000,
          });
        } catch { outcome = 'unconfirmed'; }
        this.activeBatch = undefined;
        for (const request of requests) {
          if (this.pendingWrites.get(request.characteristic) !== request) continue;
          if (outcome === 'superseded' && !batch.issued && !this.stopped) continue;
          if (outcome === 'confirmed') {
            this.pendingWrites.delete(request.characteristic);
            this.log.info?.(`${request.label} ${request.field} confirmed by controller.`);
          } else this.discardRequest(request, request.control.reason ?? 'no confirmed readback');
        }
        this.refresh();
      }
    } finally {
      this.activeBatch = undefined;
      this.writeInProgress = false;
      if (!this.stopped) {
        this.controlReadbackUntil = 0;
        this.refresh();
        this.notifyControlReadback();
        this.planPoll(30000);
        this.scheduleControls();
      }
    }
  }

  notifyControlReadback() {
    clearTimeout(this.controlNotifyTimer);
    this.controlNotifyTimer = setTimeout(() => {
      if (this.stopped) return;
      for (const characteristic of [...this.controlCharacteristics.values()].flat()) {
        if (this.pendingWrites.has(characteristic)) continue;
        const channel = this.channels.find(c => c.characteristic === characteristic);
        const value = channel?.getValue();
        // Force an event after HomeKit finishes processing the write reply.
        if (value !== undefined) characteristic.sendEventNotification(value);
      }
    }, 250);
    this.controlNotifyTimer.unref?.();
  }

  configureControlService(accessory, temperature, control, type, name) {
    const existing = type && accessory.getService(type);
    if (!control) {
      if (existing) {
        accessory.removeService(existing);
        temperature.setHiddenService(false);
        temperature.setPrimaryService(true);
      }
      return;
    }
    const service = existing ?? accessory.addService(type, name);
    temperature.setHiddenService(true);
    service.setPrimaryService(true);
    return service;
  }

  bindFixedControlValue(characteristic, expected, setValidValues = true) {
    if (setValidValues) {
      characteristic.updateValue(expected);
      characteristic.setProps({ validValues: [expected] });
    }
    characteristic.onGet(() => expected);
    characteristic.onSet(value => {
      if (value !== expected) throw this.controlUnavailable();
    });
  }

  bindControlWrite(characteristic, control, label, field, mapValue, mapDisplay = (_target, input) => input) {
    const { hap } = this.api;
    characteristic.setProps({ perms: [...new Set([...characteristic.props.perms, hap.Perms.WRITE_RESPONSE])] });
    characteristic.onSet(value => {
      const target = mapValue(value);
      return this.setControl(control, label, field, target, characteristic, mapDisplay(target, value));
    });
  }

  bindControlTemperature(characteristic, control, label, field, range, encode) {
    const { hap } = this.api;
    characteristic.value = null;
    characteristic.setProps({ minValue: range.min, maxValue: range.max, minStep: 0.1 });
    this.bindControlWrite(characteristic, control, label, field, value => {
      const encoded = encode(value, range);
      if (!encoded) {
        this.log.warn?.(`${label} ${field} unconfirmed: requested setpoint outside configured range or invalid precision.`);
        throw new hap.HapStatusError(hap.HAPStatus.INVALID_VALUE_IN_REQUEST);
      }
      return Number(encoded) / 100;
    }, target => target);
  }

  bindControlState(control, notifications, readings) {
    this.controlCharacteristics.set(control, notifications);
    for (const [characteristic, get] of readings) {
      characteristic.getDefaultValue = () => null;
      characteristic.value = null;
      this.bindValue(characteristic, undefined, get, true);
    }
  }

  configureRoomThermostat(accessory, temperature, control, range, label, field, name) {
    const { hap } = this.api;
    const service = this.configureControlService(accessory, temperature, control, hap.Service.Thermostat, name);
    if (!service) return;
    const C = hap.Characteristic;
    const current = service.getCharacteristic(C.CurrentTemperature);
    current.setProps({ minValue: -20, maxValue: 65, minStep: 0.01 });
    const target = service.getCharacteristic(C.TargetTemperature);
    this.bindControlTemperature(target, control, label, field, range, comfortCommand);
    this.bindFixedControlValue(service.getCharacteristic(C.TargetHeatingCoolingState), C.TargetHeatingCoolingState.HEAT);
    this.bindFixedControlValue(service.getCharacteristic(C.TemperatureDisplayUnits), C.TemperatureDisplayUnits.CELSIUS, false);
    const heatingState = service.getCharacteristic(C.CurrentHeatingCoolingState);
    this.bindControlState(control, [target, heatingState], [
      [current, () => control.reported()?.actual ?? this.readings.get(label === 'CO2' ? 'CH2RoomTempAct' : 'CH1RoomTempAct', performance.now())],
      [target, () => {
        const state = control.reported();
        if (state?.roomMode === 'Comfort' && state.circuit === 'Active' && comfortCommand(state.target, range)) return state.target;
      }],
      [heatingState, () => {
        const state = control.reported();
        if (state?.pump !== undefined) return state.pump ? C.CurrentHeatingCoolingState.HEAT : C.CurrentHeatingCoolingState.OFF;
      }],
    ]);
    return service;
  }

  configureContacts() {
    const { hap, platformAccessory: Accessory } = this.api;
    const { ContactSensorState, StatusFault } = hap.Characteristic;
    for (const [field, name] of contacts) {
      const uuid = hap.uuid.generate(['homebridge-timel-contact', this.config.controllerId, field].join('/'));
      const cached = this.cached.get(uuid);
      const accessory = cached ?? new Accessory(name, uuid, hap.Categories.SENSOR);
      this.cached.delete(uuid);
      const service = accessory.getService(hap.Service.ContactSensor)
        ?? accessory.addService(hap.Service.ContactSensor, name);
      service.setPrimaryService(true);
      const state = service.getCharacteristic(ContactSensorState);
      // HAP-NodeJS otherwise substitutes a closed contact when /accessories
      // encounters a failed read. Use a null snapshot value and StatusFault.
      state.getDefaultValue = () => null;
      state.value = null;
      this.bindReading(field, state, service.getCharacteristic(StatusFault), {
        map: active => active ? ContactSensorState.CONTACT_NOT_DETECTED : ContactSensorState.CONTACT_DETECTED,
        clearWhenUnavailable: true,
      });
      if (field === 'BoilerAlarm') this.configureAlarmDetails(service);
      if (!cached) this.api.registerPlatformAccessories(plugin, alias, [accessory]);
    }
  }

  configureAlarmDetails(service) {
    const { hap } = this.api;
    for (const [field, label] of [['BoilerAlarmCode', 'Kod alarmu'], ['BoilerAlarmDescription', 'Opis alarmu']]) {
      const uuid = hap.uuid.generate('homebridge-timel/alarm-details/' + field);
      let characteristic = service.characteristics.find(item => item.UUID === uuid);
      if (!characteristic) {
        characteristic = new hap.Characteristic(label, uuid, {
          format: hap.Formats.STRING,
          perms: [hap.Perms.PAIRED_READ, hap.Perms.NOTIFY],
          maxLen: alarmTextMaxBytes,
        });
        service.addCharacteristic(characteristic);
      }
      characteristic.getDefaultValue = () => null;
      characteristic.value = null;
      this.bindReading(field, characteristic, undefined, { clearWhenUnavailable: true });
    }
  }

  configureReadOnlyService(accessory, key, name, readings, defaultUnit, factor = 1) {
    const { hap } = this.api;
    const namespace = 'homebridge-timel/' + key;
    const serviceUuid = hap.uuid.generate(namespace);
    let service = accessory.services.find(item => item.UUID === serviceUuid);
    if (!service) {
      service = new hap.Service(name, serviceUuid);
      accessory.addService(service);
    }
    for (const [field, label, minValue, maxValue, { divisor = 100, unit = defaultUnit, boolean = false, maxLen, clearWhenUnavailable } = {}] of readings) {
      const uuid = hap.uuid.generate(namespace + '/' + field);
      let characteristic = service.characteristics.find(item => item.UUID === uuid);
      if (!characteristic) {
        characteristic = new hap.Characteristic(label, uuid, {
          format: maxLen !== undefined ? hap.Formats.STRING : boolean ? hap.Formats.BOOL : hap.Formats.FLOAT,
          perms: [hap.Perms.PAIRED_READ, hap.Perms.NOTIFY],
          ...(maxLen !== undefined ? { maxLen } : boolean ? {} : { minValue, maxValue: maxValue * factor, minStep: 1 / divisor }),
          ...(!boolean && maxLen === undefined && unit !== undefined ? { unit } : {}),
        });
        service.addCharacteristic(characteristic);
      }
      if (namespace.endsWith("/fuel-usage")) characteristic.setProps({ ...characteristic.props, maxValue: maxValue * factor });
      if (clearWhenUnavailable) {
        characteristic.getDefaultValue = () => null;
        characteristic.value = null;
      }
      this.bindReading(field, characteristic, undefined, { clearWhenUnavailable,
        ...(factor !== 1 ? { map: value => Math.round(value * factor * 100) / 100 } : {}) });
    }
  }

  bindReading(field, characteristic, fault, { map = value => value, clearWhenUnavailable = false } = {}) {
    const getValue = () => {
      const value = this.readings.get(field, performance.now());
      return value === undefined ? undefined : map(value);
    };
    this.bindValue(characteristic, fault, getValue, clearWhenUnavailable);
  }

  bindValue(characteristic, fault, getValue, clearWhenUnavailable) {
    const { HapStatusError, HAPStatus } = this.api.hap;
    const read = () => {
      const value = getValue();
      if (value === undefined) throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
      return value;
    };
    characteristic.onGet(() => {
      const pending = this.pendingWrites.get(characteristic);
      if (pending) return pending.value;
      return read();
    });
    fault?.onGet(() => Number(getValue() === undefined));
    this.channels.push({ characteristic, fault, getValue, clearWhenUnavailable, previous: null });
  }

  refresh() {
    for (const channel of this.channels) {
      const pending = this.pendingWrites.get(channel.characteristic);
      const value = pending ? pending.value : channel.getValue();
      if (value === channel.previous) continue;
      channel.previous = value;
      if (value === undefined && channel.clearWhenUnavailable) channel.characteristic.value = null;
      channel.fault?.updateValue(Number(value === undefined));
      const { HapStatusError, HAPStatus } = this.api.hap;
      channel.characteristic.updateValue(value ?? new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE));
    }
  }

  planPoll(delay) {
    clearTimeout(this.next);
    // A due idle sync should start promptly after the serial write settles;
    // don't break ordinary telemetry or the network-failure backoff.
    const now = this.controlNow();
    const idle = this.pendingWrites.size ? Infinity : this.idleSyncDue;
    const wait = this.delay > 30000 ? Math.max(delay, this.delay) : Math.max(0, Math.min(delay, idle - now));
    this.nextPollDue = now + wait;
    this.next = setTimeout(() => void this.poll(), wait);
    this.next.unref?.();
  }

  async poll() {
    if (this.polling || this.stopped || this.writeInProgress) return;
    this.polling = true;
    try {
      const revision = this.writeInProgress ? undefined : this.writeRevision;
      const frame = await this.client.read();
      if (this.stopped) return;
      const now = performance.now();
      if (!this.writeInProgress && revision === this.writeRevision) {
        this.readings.accept(frame, now);
        const outcomes = [this.cwu, this.co1, this.co2].map(control => control?.observe(frame));
        const idle = !this.pendingWrites.size && this.controlNow() >= this.idleSyncDue;
        const reports = [this.cwu, this.co1, this.co2].filter(Boolean);
        const complete = reports.every(control => !!control.reported());
        if (idle) this.idleSyncDue = this.controlNow() + 30000;
        if ((idle && complete) || (now < this.controlReadbackUntil && outcomes.includes('fresh'))) this.notifyControlReadback();
      }
      this.delay = 30000;
    } catch (error) {
      if (this.stopped) return;
      this.delay = Math.min(this.delay * 2, 300000);
      if (error instanceof CredentialsError) this.log.warn(error.message);
      this.log.warn('Timel telemetry unavailable. Retrying in %d seconds.', this.delay / 1000);
    } finally {
      this.polling = false;
    }
    this.refresh();
    this.scheduleControls();
    if (this.writeInProgress || this.stopped) return;
    const resync = performance.now() < this.controlReadbackUntil;
    // The short reconciliation window is read-only and still respects failures/backoff.
    this.planPoll(resync && this.delay === 30000 ? 2000 : this.delay);
  }
}

module.exports = api => api.registerPlatform(plugin, alias, Platform);
