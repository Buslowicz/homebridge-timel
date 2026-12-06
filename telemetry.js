'use strict';

const sensors = [
  ['BoilerTempAct', 'Boiler', 0, 100],
  ['WeaTempAct', 'Outdoor', -55, 65],
  ['DHWTempAct', 'CWU', 0, 100],
  ['CH1RoomTempAct', 'CO1', -20, 65],
];

class Readings {
  values = new Map();

  accept(frame, now) {
    if (frame?.FrameType !== 'SkzpData') return;
    for (const [field, , min, max] of sensors) {
      const raw = frame[field];
      if (typeof raw !== 'string' || !/^-?\d+$/.test(raw)) continue;
      const value = Number(raw) / 100;
      if (value >= min && value <= max) this.values.set(field, { value, now });
    }
  }

  get(field, now) {
    const sample = this.values.get(field);
    if (sample && now - sample.now < 180_000) return sample.value;
  }
}

class TimelClient {
  #token;
  constructor(id, env = process.env, request = fetch) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id)) throw Error('Invalid controller ID');
    this.id = id;
    this.env = env;
    this.request = request;
  }

  async call(path, options) {
    return this.request('https://e.timel.pl/api/' + path, {
      ...options, redirect: 'error', signal: AbortSignal.timeout(8000),
    });
  }

  async login() {
    const { TIMEL_EMAIL: email, TIMEL_PASSWORD: password } = this.env;
    if (!email || !password) throw Error('Missing local credentials');
    const res = await this.call('auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    if (!res.ok) throw Error('Login failed');
    const data = await res.json();
    const token = data?.token ?? data?.access_token ?? data?.accessToken;
    if (typeof token !== 'string' || !token.trim()) throw Error('Missing login token');
    this.#token = token;
  }

  async read() {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!this.#token) await this.login();
      const res = await this.call('controllers/' + this.id + '/data', {
        method: 'GET', headers: { Authorization: 'Bearer ' + this.#token },
      });
      if (res.status === 401) {
        this.#token = undefined;
        continue;
      }
      if (!res.ok) throw Error('Telemetry unavailable');
      return res.json();
    }
    throw Error('Telemetry authentication failed');
  }
}

module.exports = { sensors, Readings, TimelClient };

