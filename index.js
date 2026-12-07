'use strict';

const { sensors, fuelReadings, boilerDiagnostics, co1Diagnostics, Readings, TimelClient, CredentialsError } = require('./telemetry');
const plugin = '@buslowicz/homebridge-timel';
const alias = 'TimelReadOnly';

class Platform {
  cached = new Map();
  readings = new Readings();
  channels = [];
  delay = 30000;
  stopped = false;

  constructor(log, config, api) {
    Object.assign(this, { log, config, api });
    this.client = new TimelClient(config.controllerId, process.env, fetch, config.credentialsFile);
    api.on('didFinishLaunching', () => {
      this.configureSensors();
      this.refresh();
      this.timer = setInterval(() => this.refresh(), 1000);
      void this.poll();
    });
    api.on('shutdown', () => {
      this.stopped = true;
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
      } else if (field === 'CH1RoomTempAct') {
        service.setPrimaryService(true);
        this.configureReadOnlyService(accessory, 'co1-diagnostics', 'Timel CO1 Diagnostics',
          co1Diagnostics, hap.Units.CELSIUS);
      }
      if (!existing) this.api.registerPlatformAccessories(plugin, alias, [accessory]);
    }
    if (this.cached.size) this.api.unregisterPlatformAccessories(plugin, alias, [...this.cached.values()]);
    this.cached.clear();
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
    for (const [field, label, minValue, maxValue, { divisor = 100, unit = defaultUnit, boolean = false } = {}] of readings) {
      const uuid = hap.uuid.generate(namespace + '/' + field);
      let characteristic = service.characteristics.find(item => item.UUID === uuid);
      if (!characteristic) {
        characteristic = new hap.Characteristic(label, uuid, {
          format: boolean ? hap.Formats.BOOL : hap.Formats.FLOAT,
          perms: [hap.Perms.PAIRED_READ, hap.Perms.NOTIFY],
          ...(boolean ? {} : { minValue, maxValue, minStep: 1 / divisor }),
          ...(!boolean && unit !== undefined ? { unit } : {}),
        });
        service.addCharacteristic(characteristic);
      }
      this.bindReading(field, characteristic);
    }
  }

  bindReading(field, characteristic, fault) {
    const getValue = () => this.readings.get(field, performance.now());
    const { HapStatusError, HAPStatus } = this.api.hap;
    characteristic.onGet(() => {
      const value = getValue();
      if (value === undefined) throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
      return value;
    });
    fault?.onGet(() => Number(getValue() === undefined));
    this.channels.push({ characteristic, fault, getValue, previous: null });
  }

  refresh() {
    for (const channel of this.channels) {
      const value = channel.getValue();
      if (value === channel.previous) continue;
      channel.previous = value;
      channel.fault?.updateValue(Number(value === undefined));
      const { HapStatusError, HAPStatus } = this.api.hap;
      channel.characteristic.updateValue(value ?? new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE));
    }
  }

  async poll() {
    try {
      const frame = await this.client.read();
      if (this.stopped) return;
      this.readings.accept(frame, performance.now());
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
