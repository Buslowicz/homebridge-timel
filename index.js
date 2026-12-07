'use strict';

const { sensors, Readings, TimelClient, CredentialsError } = require('./telemetry');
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
      const getValue = () => this.readings.get(field, performance.now());
      temp.onGet(() => {
        const value = getValue();
        if (value === undefined) throw new hap.HapStatusError(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
        return value;
      });
      const fault = service.getCharacteristic(C.StatusFault);
      fault.onGet(() => Number(getValue() === undefined));
      this.channels.push({ temp, fault, getValue, previous: null });
      if (!existing) this.api.registerPlatformAccessories(plugin, alias, [accessory]);
    }
    if (this.cached.size) this.api.unregisterPlatformAccessories(plugin, alias, [...this.cached.values()]);
    this.cached.clear();
  }

  refresh() {
    for (const channel of this.channels) {
      const value = channel.getValue();
      if (value === channel.previous) continue;
      channel.previous = value;
      channel.fault.updateValue(Number(value === undefined));
      const { HapStatusError, HAPStatus } = this.api.hap;
      channel.temp.updateValue(value ?? new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE));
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
