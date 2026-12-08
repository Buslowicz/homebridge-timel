'use strict';

const { sensors, fuelReadings, boilerDiagnostics, cwuDiagnostics, co1Diagnostics, alarmTextMaxBytes, Readings, TimelClient, CredentialsError } = require('./telemetry');
const { Cwu, minTarget, maxTarget, modes } = require('./cwu');
const maxComfort = 30;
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

  constructor(log, config, api) {
    Object.assign(this, { log, config, api });
    const cwuEnabled = config.cwuControl === true;
    this.client = new TimelClient(config.controllerId, process.env, fetch, config.credentialsFile, cwuEnabled);
    if (cwuEnabled) this.cwu = new Cwu(this.client, config.controllerId);
    api.on('didFinishLaunching', () => {
      this.configureSensors();
      this.refresh();
      this.timer = setInterval(() => this.refresh(), 1000);
      void this.poll();
    });
    api.on('shutdown', () => {
      this.stopped = true;
      this.cwu?.stop();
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
        this.configureReadOnlyService(accessory, 'fuel-usage', 'Timel Fuel Usage', fuelReadings);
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
    threshold.setProps({ minValue: minTarget, maxValue: maxTarget, minStep: 1 });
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
      [current, () => known()?.mode === 'Stop' ? C.CurrentHeaterCoolerState.INACTIVE : undefined],
      [threshold, () => {
        const target = this.cwu.current()?.target;
        if (Number.isInteger(target) && target <= maxTarget) return target;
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
      return this.setCwu('DHWMode', value === C.Active.ACTIVE ? 'Still_On' : 'Stop');
    });
    threshold.onSet(value => this.setCwu('DHWTempCmd', value));
  }

  controlUnavailable() {
    const { HapStatusError, HAPStatus } = this.api.hap;
    return new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  async setCwu(field, value) {
    const outcome = await this.cwu.set(field, value);
    this.refresh();
    // HAP would cache the requested value after a successful SET. For a
    // reconciled retry the authoritative value is available on GET instead.
    if (outcome !== 'confirmed') {
      this.log.warn?.(outcome === 'reconciled'
        ? 'CWU retry reconciled. Read the current controller value.'
        : 'CWU change unconfirmed.');
      throw this.controlUnavailable();
    }
  }

  configureCo1(accessory, temperature) {
    const { hap } = this.api;
    const S = hap.Service.Thermostat;
    const existing = S && accessory.getService(S);
    if (this.config.co1Control !== true) {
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
    target.setProps({ minValue: 7, maxValue: maxComfort, minStep: 0.1 });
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
      if (!Number.isFinite(value) || value < 7 || value > maxComfort) {
        throw new hap.HapStatusError(hap.HAPStatus.INVALID_VALUE_IN_REQUEST);
      }
      // The web client selects CH1RoomTempCom when C013 is absent. Only an
      // actual V2.10 write followed by authoritative readback can validate it.
      this.log.warn?.('CO1 comfort writes are disabled pending Timel V2.10 readback verification.');
      throw this.controlUnavailable();
    });
    for (const [characteristic, get] of [
      [current, () => this.readings.get('CH1RoomTempAct', performance.now())],
      [target, () => {
        const now = performance.now();
        if (!this.co1Comfort || now - this.co1Comfort.received >= 180_000) return;
        const value = this.readings.get('CH1RoomTempCom', now);
        if (value !== undefined && value <= maxComfort && Math.round(value * 100) % 10 === 0) return value;
      }],
      [service.getCharacteristic(C.CurrentHeatingCoolingState), () => undefined],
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

  configureReadOnlyService(accessory, key, name, readings, defaultUnit) {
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
          ...(maxLen !== undefined ? { maxLen } : boolean ? {} : { minValue, maxValue, minStep: 1 / divisor }),
          ...(!boolean && maxLen === undefined && unit !== undefined ? { unit } : {}),
        });
        service.addCharacteristic(characteristic);
      }
      if (clearWhenUnavailable) {
        characteristic.getDefaultValue = () => null;
        characteristic.value = null;
      }
      this.bindReading(field, characteristic, undefined, { clearWhenUnavailable });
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
      const revision = this.cwu?.busy ? undefined : this.cwu?.revision;
      const frame = await this.client.read();
      if (this.stopped) return;
      const now = performance.now();
      this.readings.accept(frame, now);
      if (this.cwu && !this.cwu.busy && revision === this.cwu.revision) this.cwu.observe(frame);
      if (frame?.FrameType === 'SkzpData') {
        this.co1Comfort = frame.CH1Mode === 'Active' && frame.CH1RoomMode === 'Comfort'
          ? { received: now } : undefined;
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
