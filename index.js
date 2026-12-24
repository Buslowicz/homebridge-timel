'use strict';

const { sensors, co2Sensor, fuelReadings, validFuelCorrection, boilerDiagnostics, cwuDiagnostics, co1Diagnostics, alarmTextMaxBytes, Readings, TimelClient, CredentialsError } = require('./telemetry');
const { Cwu, Co1, Co2, comfortField, co2ComfortField, targetCommand, comfortCommand, modes, temperatureRanges } = require('./cwu');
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
  pendingWrite;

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
    if (cwuEnabled) this.cwu = new Cwu(this.client, config.controllerId, { range: this.ranges.cwu });
    if (co1Enabled) this.co1 = new Co1(this.client, config.controllerId, { range: this.ranges.co1 });
    if (co2Enabled) this.co2 = new Co2(this.client, config.controllerId, { range: this.ranges.co2 });
    api.on('didFinishLaunching', () => {
      this.configureSensors();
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
    const S = hap.Service.HeaterCooler;
    const existing = S && accessory.getService(S);
    if (!this.cwu) {
      if (existing) {
        accessory.removeService(existing);
        temperature.setHiddenService(false);
        temperature.setPrimaryService(true);
      }
      return;
    }
    const service = existing ?? accessory.addService(S, 'CWU');
    temperature.setHiddenService(true);
    service.setPrimaryService(true);
    const C = hap.Characteristic;
    const temp = service.getCharacteristic(C.CurrentTemperature);
    temp.setProps({ minValue: 0, maxValue: 100, minStep: 0.01 });
    const active = service.getCharacteristic(C.Active);
    const current = service.getCharacteristic(C.CurrentHeaterCoolerState);
    const targetMode = service.getCharacteristic(C.TargetHeaterCoolerState);
    targetMode.updateValue(C.TargetHeaterCoolerState.HEAT);
    targetMode.setProps({ validValues: [C.TargetHeaterCoolerState.HEAT] });
    const threshold = service.getCharacteristic(C.HeatingThresholdTemperature);
    threshold.value = null;
    threshold.setProps({ minValue: this.ranges.cwu.min, maxValue: this.ranges.cwu.max, minStep: 0.1 });
    for (const writable of [active, threshold]) {
      writable.setProps({ perms: [...new Set([...writable.props.perms, hap.Perms.WRITE_RESPONSE])] });
    }
    const known = () => {
      const reading = this.cwu.current();
      if (modes.has(reading?.mode)) return reading;
    };
    for (const [characteristic, get] of [
      [temp, () => this.cwu.current()?.actual],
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
        const target = this.cwu.current()?.target;
        if (targetCommand(target, this.ranges.cwu)) return target;
      }],
    ]) {
      characteristic.getDefaultValue = () => null;
      characteristic.value = null;
      this.bindValue(characteristic, undefined, get, true);
    }
    targetMode.onGet(() => C.TargetHeaterCoolerState.HEAT);
    targetMode.onSet(value => {
      if (value !== C.TargetHeaterCoolerState.HEAT) throw this.controlUnavailable();
    });
    this.controlCharacteristics.set(this.cwu, [active, current, threshold]);
    active.onSet(value => {
      if (value !== C.Active.ACTIVE && value !== C.Active.INACTIVE) throw this.controlUnavailable();
      return this.setControl(this.cwu, 'CWU', 'DHWMode', value === C.Active.ACTIVE ? 'Still_On' : 'Stop', active);
    });
    threshold.onSet(value => {
      if (!targetCommand(value, this.ranges.cwu)) throw new hap.HapStatusError(hap.HAPStatus.INVALID_VALUE_IN_REQUEST);
      return this.setControl(this.cwu, 'CWU', 'DHWTempCmd', value, threshold);
    });
    return service;
  }

  controlUnavailable() {
    const { HapStatusError, HAPStatus } = this.api.hap;
    return new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  async setControl(control, label, field, value, responseCharacteristic) {
    if (this.writeInProgress) {
      // A concurrent command is not queued or replayed after the first.
      if (this.activeControl) this.activeControl.conflict = true;
      this.log.warn?.(label + ' command not sent: another Timel command is in progress.');
      throw this.controlUnavailable();
    }
    this.writeInProgress = true;
    this.activeControl = control;
    this.writeRevision++;
    let finishReadback;
    this.pendingWrite = { characteristic: responseCharacteristic,
      done: new Promise(resolve => { finishReadback = resolve; }) };
    try {
      const outcome = await control.set(field, value);
      this.refresh();
      if (responseCharacteristic) {
        this.notifyControlReadback();
        if (outcome === 'unconfirmed') {
          this.controlReadbackUntil = performance.now() + 22000;
          this.log.warn?.(`${label} ${field} unconfirmed: ${control.reason ?? 'no confirmed readback'}.`);
          throw this.controlUnavailable();
        }
        // HAP otherwise caches the value requested by Home. Return the actual
        // readback even if the single retry reconciled to a different value.
        const actual = this.channels.find(c => c.characteristic === responseCharacteristic)?.getValue();
        if (actual === undefined) throw this.controlUnavailable();
        this.controlReadbackUntil = performance.now() + 12000;
        return actual;
      }
      if (outcome !== 'confirmed') {
        this.log.warn?.(outcome === 'reconciled'
          ? label + ' retry reconciled. Read the current controller value.'
          : label + ' change unconfirmed.');
        throw this.controlUnavailable();
      }
    } finally {
      this.activeControl = undefined;
      this.writeInProgress = false;
      this.pendingWrite = undefined;
      finishReadback();
      this.refresh();
      if (this.controlReadbackUntil > performance.now() && !this.polling && !this.stopped) {
        clearTimeout(this.next);
        this.next = setTimeout(() => void this.poll(), 750);
        this.next.unref?.();
      }
    }
  }

  notifyControlReadback() {
    clearTimeout(this.controlNotifyTimer);
    this.controlNotifyTimer = setTimeout(() => {
      if (this.stopped) return;
      for (const characteristic of [...this.controlCharacteristics.values()].flat()) {
        if (this.pendingWrite?.characteristic === characteristic) continue;
        const channel = this.channels.find(c => c.characteristic === characteristic);
        const value = channel?.getValue();
        // Force an event after HomeKit finishes processing the write reply.
        if (value !== undefined) characteristic.sendEventNotification(value);
      }
    }, 250);
    this.controlNotifyTimer.unref?.();
  }

  configureRoomThermostat(accessory, temperature, control, range, label, field, name) {
    const { hap } = this.api;
    const S = hap.Service.Thermostat;
    const existing = S && accessory.getService(S);
    if (!control) {
      if (existing) {
        accessory.removeService(existing);
        temperature.setHiddenService(false);
        temperature.setPrimaryService(true);
      }
      return;
    }
    const service = existing ?? accessory.addService(S, name);
    temperature.setHiddenService(true);
    service.setPrimaryService(true);
    const C = hap.Characteristic;
    const current = service.getCharacteristic(C.CurrentTemperature);
    current.setProps({ minValue: -20, maxValue: 65, minStep: 0.01 });
    const target = service.getCharacteristic(C.TargetTemperature);
    target.value = null;
    target.setProps({ minValue: range.min, maxValue: range.max, minStep: 0.1,
      perms: [...new Set([...target.props.perms, hap.Perms.WRITE_RESPONSE])] });
    const mode = service.getCharacteristic(C.TargetHeatingCoolingState);
    mode.updateValue(C.TargetHeatingCoolingState.HEAT);
    mode.setProps({ validValues: [C.TargetHeatingCoolingState.HEAT] });
    mode.onGet(() => C.TargetHeatingCoolingState.HEAT);
    mode.onSet(value => {
      if (value !== C.TargetHeatingCoolingState.HEAT) throw this.controlUnavailable();
    });
    const units = service.getCharacteristic(C.TemperatureDisplayUnits);
    units.onGet(() => C.TemperatureDisplayUnits.CELSIUS);
    units.onSet(value => {
      if (value !== C.TemperatureDisplayUnits.CELSIUS) throw this.controlUnavailable();
    });
    target.onSet(value => {
      if (!comfortCommand(value, range)) throw new hap.HapStatusError(hap.HAPStatus.INVALID_VALUE_IN_REQUEST);
      return this.setControl(control, label, field, value, target);
    });
    const heatingState = service.getCharacteristic(C.CurrentHeatingCoolingState);
    this.controlCharacteristics.set(control, [target, heatingState]);
    for (const [characteristic, get] of [
      [current, () => control.current()?.actual ?? this.readings.get(label === 'CO2' ? 'CH2RoomTempAct' : 'CH1RoomTempAct', performance.now())],
      [target, () => {
        const state = control.current();
        if (state?.roomMode === 'Comfort' && state.circuit === 'Active' && comfortCommand(state.target, range)) return state.target;
      }],
      [heatingState, () => {
        const state = control.current();
        if (state?.pump !== undefined) return state.pump ? C.CurrentHeatingCoolingState.HEAT : C.CurrentHeatingCoolingState.OFF;
      }],
    ]) {
      characteristic.getDefaultValue = () => null;
      characteristic.value = null;
      this.bindValue(characteristic, undefined, get, true);
    }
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
      // Do not feed HomeKit the old setpoint while it awaits a verified write.
      // Reads of other characteristics remain independent and never wait.
      const pending = this.pendingWrite;
      if (pending?.characteristic === characteristic) return pending.done.then(read);
      return read();
    });
    fault?.onGet(() => Number(getValue() === undefined));
    this.channels.push({ characteristic, fault, getValue, clearWhenUnavailable, previous: null });
  }

  refresh() {
    for (const channel of this.channels) {
      if (this.pendingWrite?.characteristic === channel.characteristic) continue;
      const value = channel.getValue();
      if (value === channel.previous) continue;
      channel.previous = value;
      if (value === undefined && channel.clearWhenUnavailable) channel.characteristic.value = null;
      channel.fault?.updateValue(Number(value === undefined));
      const { HapStatusError, HAPStatus } = this.api.hap;
      channel.characteristic.updateValue(value ?? new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE));
    }
  }

  async poll() {
    if (this.polling || this.stopped) return;
    this.polling = true;
    try {
      const revision = this.writeInProgress ? undefined : this.writeRevision;
      const frame = await this.client.read();
      if (this.stopped) return;
      const now = performance.now();
      if (!this.writeInProgress && revision === this.writeRevision) {
        this.readings.accept(frame, now);
        const outcomes = [this.cwu, this.co1, this.co2].map(control => control?.observe(frame));
        if (now < this.controlReadbackUntil && outcomes.includes('fresh')) this.notifyControlReadback();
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
    const resync = performance.now() < this.controlReadbackUntil;
    // The short reconciliation window is read-only and still respects failures/backoff.
    this.next = setTimeout(() => void this.poll(), resync && this.delay === 30000 ? 2000 : this.delay);
    this.next.unref?.();
  }
}

module.exports = api => api.registerPlatform(plugin, alias, Platform);
