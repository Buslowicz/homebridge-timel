'use strict';

const { sensors, fuelReadings, validFuelCorrection, boilerDiagnostics, cwuDiagnostics, co1Diagnostics, alarmTextMaxBytes, Readings, TimelClient, CredentialsError } = require('./telemetry');
const { Cwu, Co1, comfortField, targetCommand, comfortCommand, modes, temperatureRanges } = require('./cwu');
const plugin = '@buslowicz/homebridge-timel';
const alias = 'TimelReadOnly';
const contacts = [
  ['BurnerHeating', 'Kocioł grzeje'],
  ['BoilerAlarm', 'Alarm kotła'],
];

class Platform {
  cached = new Map();
  readings = new Readings();
  channels = [];
  delay = 30000;
  stopped = false;
  writeInProgress = false;
  writeRevision = 0;

  constructor(log, config, api) {
    Object.assign(this, { log, config, api });
    const cwuEnabled = config.cwuControl === true;
    const co1Enabled = config.co1Control === true;
    const correction = config.fuelCorrectionFactor;
    this.fuelFactor = validFuelCorrection(correction) ? correction : 1;
    if (correction !== undefined && !validFuelCorrection(correction)) log.warn?.('Invalid fuel correction factor; using 1.');
    this.ranges = temperatureRanges(config, message => log.warn?.(message));
    this.client = new TimelClient(config.controllerId, process.env, fetch, config.credentialsFile, cwuEnabled, co1Enabled, this.ranges);
    if (cwuEnabled) this.cwu = new Cwu(this.client, config.controllerId, { range: this.ranges.cwu });
    if (co1Enabled) this.co1 = new Co1(this.client, config.controllerId, { range: this.ranges.co1 });
    api.on('didFinishLaunching', () => {
      this.configureSensors();
      this.refresh();
      this.timer = setInterval(() => this.refresh(), 1000);
      void this.poll();
    });
    api.on('shutdown', () => {
      this.stopped = true;
      this.cwu?.stop();
      this.co1?.stop();
      clearInterval(this.timer);
      clearTimeout(this.next);
    });
  }

  configureAccessory(accessory) {
    this.cached.set(accessory.UUID, accessory);
  }

  configureSensors() {
    const { hap, platformAccessory: Accessory } = this.api;
    const C = hap.Characteristic;
    for (const [field, name, minValue, maxValue] of sensors) {
      if (field === 'WeaTempAct' && this.config.outdoor === false) continue;
      const uuid = hap.uuid.generate(['homebridge-timel-readonly', this.config.controllerId, field].join('/'));
      const existing = this.cached.get(uuid);
      const accessory = existing ?? new Accessory(name, uuid);
      this.cached.delete(uuid);
      const service = accessory.getService(hap.Service.TemperatureSensor)
        ?? accessory.addService(hap.Service.TemperatureSensor, name);
      const temp = service.getCharacteristic(C.CurrentTemperature);
      temp.setProps({ minValue, maxValue, minStep: 0.01 });
      const fault = service.getCharacteristic(C.StatusFault);
      this.bindReading(field, temp, fault);
      if (field === 'BoilerTempAct') {
        service.setPrimaryService(true);
        this.configureReadOnlyService(accessory, 'fuel-usage', 'Timel Fuel Usage', fuelReadings, undefined, this.fuelFactor);
        this.configureReadOnlyService(accessory, 'boiler-diagnostics', 'Timel Boiler Diagnostics',
          boilerDiagnostics, hap.Units.CELSIUS);
      } else if (field === 'DHWTempAct') {
        service.setPrimaryService(true);
        this.configureReadOnlyService(accessory, 'cwu-diagnostics', 'Timel CWU Diagnostics',
          cwuDiagnostics, hap.Units.CELSIUS);
        this.configureCwu(accessory, service);
      } else if (field === 'CH1RoomTempAct') {
        service.setPrimaryService(true);
        this.configureReadOnlyService(accessory, 'co1-diagnostics', 'Timel CO1 Diagnostics',
          co1Diagnostics, hap.Units.CELSIUS);
        this.configureCo1(accessory, service);
      }
      if (!existing) this.api.registerPlatformAccessories(plugin, alias, [accessory]);
    }
    this.configureContacts();
    if (this.cached.size) this.api.unregisterPlatformAccessories(plugin, alias, [...this.cached.values()]);
    this.cached.clear();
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
    threshold.setProps({ minValue: this.ranges.cwu.min, maxValue: this.ranges.cwu.max, minStep: 1 });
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
    active.onSet(value => {
      if (value !== C.Active.ACTIVE && value !== C.Active.INACTIVE) throw this.controlUnavailable();
      return this.setControl(this.cwu, 'CWU', 'DHWMode', value === C.Active.ACTIVE ? 'Still_On' : 'Stop');
    });
    threshold.onSet(value => {
      if (!targetCommand(value, this.ranges.cwu)) throw new hap.HapStatusError(hap.HAPStatus.INVALID_VALUE_IN_REQUEST);
      return this.setControl(this.cwu, 'CWU', 'DHWTempCmd', value);
    });
  }

  controlUnavailable() {
    const { HapStatusError, HAPStatus } = this.api.hap;
    return new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  async setControl(control, label, field, value) {
    if (this.writeInProgress) {
      // A concurrent command is not queued or replayed after the first.
      if (this.activeControl) this.activeControl.conflict = true;
      throw this.controlUnavailable();
    }
    this.writeInProgress = true;
    this.activeControl = control;
    this.writeRevision++;
    try {
      const outcome = await control.set(field, value);
      this.refresh();
      // HAP would cache the requested value after a successful SET. After a
      // retry, the authoritative controller value is available via GET instead.
      if (outcome !== 'confirmed') {
        this.log.warn?.(outcome === 'reconciled'
          ? label + ' retry reconciled. Read the current controller value.'
          : label + ' change unconfirmed.');
        throw this.controlUnavailable();
      }
    } finally {
      this.activeControl = undefined;
      this.writeInProgress = false;
    }
  }

  configureCo1(accessory, temperature) {
    const { hap } = this.api;
    const S = hap.Service.Thermostat;
    const existing = S && accessory.getService(S);
    if (!this.co1) {
      if (existing) {
        accessory.removeService(existing);
        temperature.setHiddenService(false);
        temperature.setPrimaryService(true);
      }
      return;
    }
    const service = existing ?? accessory.addService(S, 'Podłogówka');
    temperature.setHiddenService(true);
    service.setPrimaryService(true);
    const C = hap.Characteristic;
    const current = service.getCharacteristic(C.CurrentTemperature);
    current.setProps({ minValue: -20, maxValue: 65, minStep: 0.01 });
    const target = service.getCharacteristic(C.TargetTemperature);
    target.value = null;
    target.setProps({ minValue: this.ranges.co1.min, maxValue: this.ranges.co1.max, minStep: 0.1 });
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
      if (!comfortCommand(value, this.ranges.co1)) throw new hap.HapStatusError(hap.HAPStatus.INVALID_VALUE_IN_REQUEST);
      return this.setControl(this.co1, 'CO1', comfortField, value);
    });
    for (const [characteristic, get] of [
      [current, () => this.co1.current()?.actual],
      [target, () => {
        const state = this.co1.current();
        if (state?.roomMode === 'Comfort' && state.circuit === 'Active' && comfortCommand(state.target, this.ranges.co1)) return state.target;
      }],
      [service.getCharacteristic(C.CurrentHeatingCoolingState), () => {
        const state = this.co1.current();
        if (state?.pump !== undefined) return state.pump ? C.CurrentHeatingCoolingState.HEAT : C.CurrentHeatingCoolingState.OFF;
      }],
    ]) {
      characteristic.getDefaultValue = () => null;
      characteristic.value = null;
      this.bindValue(characteristic, undefined, get, true);
    }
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
    characteristic.onGet(() => {
      const value = getValue();
      if (value === undefined) throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
      return value;
    });
    fault?.onGet(() => Number(getValue() === undefined));
    this.channels.push({ characteristic, fault, getValue, clearWhenUnavailable, previous: null });
  }

  refresh() {
    for (const channel of this.channels) {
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
    try {
      const revision = this.writeInProgress ? undefined : this.writeRevision;
      const frame = await this.client.read();
      if (this.stopped) return;
      const now = performance.now();
      if (!this.writeInProgress && revision === this.writeRevision) {
        this.readings.accept(frame, now);
        this.cwu?.observe(frame);
        this.co1?.observe(frame);
      }
      this.delay = 30000;
    } catch (error) {
      if (this.stopped) return;
      this.delay = Math.min(this.delay * 2, 300000);
      if (error instanceof CredentialsError) this.log.warn(error.message);
      this.log.warn('Timel telemetry unavailable. Retrying in %d seconds.', this.delay / 1000);
    }
    this.refresh();
    this.next = setTimeout(() => void this.poll(), this.delay);
  }
}

module.exports = api => api.registerPlatform(plugin, alias, Platform);
