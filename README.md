# Homebridge Timel

Dynamic Homebridge 2.x platform for a Timel SKZP-02S V2.10. Each sensor is a separate TemperatureSensor accessory. IDs derive from controller ID and field. Turning outdoor off removes only that accessory.

| Accessory | SkzpData field | Accepted °C |
|---|---|---|
| Boiler | BoilerTempAct | 0 to 100 |
| Outdoor (optional) | WeaTempAct | −55 to 65 |
| CWU (domestic hot water) | DHWTempAct | 0 to 100 |
| CO1 (room) | CH1RoomTempAct | −20 to 65 |

Bounds are inclusive plausibility filters chosen for this release, not device specifications. The parser expects a single JSON object with FrameType and the four fields at its top level. It divides integer strings by 100. Invalid/missing fields and all other frames, including DataToSend and DataSent, leave the last accepted field value and timestamp untouched. At startup and after 180 seconds without an accepted sample, temperature reads report a HomeKit communication error and StatusFault becomes active. Freshness uses local receipt time. Repeated old SkzpData returned by the server cannot be distinguished from a new measurement without a validated device timestamp.

The only requests are POST /api/auth/login (JSON email/password) and GET /api/controllers/{id}/data on https://e.timel.pl. Login expects a JSON string property named token, access_token or accessToken. Bearers live in process memory. Redirects are rejected. Requests time out after 8 seconds, with one reauthentication per poll after a telemetry 401. Polls start 30 seconds after the previous successful poll completes. Failed polls back off to 60, 120, 240, then 300 seconds. Logs contain generic retry messages only. There is no diagnostics storage.

## Install by package name

On the Pi, run this in the Homebridge npm project using the same OS user and npm configuration as the Huawei plugin:

```sh
npm install --save @buslowicz/homebridge-timel@latest
```

This uses the existing `@buslowicz` mapping to `https://npm.pkg.github.com`. The existing GitHub token must still be valid and its account must have read access to Timel. The release archive below is also available without authentication.

When upgrading from the unscoped v0.1.0 package, remove that package before enabling the scoped one. Update any explicit plugin allowlist or fully qualified platform name. The platform alias remains `TimelReadOnly`. Check existing cached accessories and child bridge pairing after migration.

## Local configuration and archive installation

1. On the Raspberry Pi, confirm the Homebridge service account, Node version and plugin installation prefix. Use Homebridge 2.x and Node 22.12+, 24.x or 26.x within the supported major lines. See [Homebridge v2 guidance](https://github.com/homebridge/homebridge/wiki/Updating-To-Homebridge-v2.0) and the [dynamic platform template](https://github.com/homebridge/homebridge-plugin-template).
2. Download the versioned .tgz and SHA256SUMS from [GitHub Releases](https://github.com/Buslowicz/homebridge-timel/releases) to that host. In the download directory, run `sha256sum -c SHA256SUMS`. The release archive is available without a GitHub login. From the Homebridge service environment, run `npm install --global --offline --ignore-scripts /absolute/path/buslowicz-homebridge-timel-0.1.1.tgz` using the service's npm prefix. Confirm the UI lists the plugin after a restart.
3. Set TIMEL_EMAIL and TIMEL_PASSWORD privately in the **service** environment. For a Pi managed by systemd use an owner-only EnvironmentFile referenced in its unit override. For a Mac managed by launchd use the service launch configuration with restricted permissions. Apply the service manager's reload/restart procedure. An interactive shell export generally does not reach a background service. Restrict credential files to the service owner or administrator (0600), protect backups, and keep secrets out of config.json, shell command history, chat and source control.
4. Add this object to the Homebridge config platforms array, replacing the example ID locally. Set outdoor to false if Aqara already supplies the outdoor temperature.

```json
{"platform":"TimelReadOnly","name":"Timel","controllerId":"YOUR_CONTROLLER_ID","outdoor":true}
```

5. Enable the plugin's child bridge in Homebridge UI, save, restart, then pair the child bridge using its QR code. See [child bridges](https://github.com/homebridge/homebridge/wiki/Child-Bridges). Verify temperatures against the Timel panel, including units and outdoor sign, check accessory identity after restart and confirm stale behaviour during a telemetry interruption. If the sensor remains unavailable, first check the service environment, ID and JSON envelope locally. Keep credentials and raw panel responses private.

## Release automation

Pushes to main and manual runs on main test and pack the runtime, smoke-test an offline installation, then publish the archive and SHA256SUMS to a versioned GitHub Release. A separate job publishes the same archive to GitHub Packages using the workflow token, checks the latest tag and archive integrity, and installs it by name. The first version uses the manifest baseline. Subsequent commits advance the patch version. Installing the archive requires no package registry credentials. Configure the platform using the JSON example above.

## Offline development

Run `npm test` and `npm run build` in the source directory. Build checks JavaScript syntax and produces an installable npm tarball containing the source, schema and synthetic tests. No dependencies are required to run the tests. API and Homebridge doubles exercise v0.1 without a device or live service. End-to-end Homebridge, Apple Home, network login, actual response envelopes and hardware behaviour require local verification.

Future design: CWU could become a HeaterCooler and CO1 a temperature dial without a power control. Boiler activity and alarms need independently validated mappings before adding sensors. DevStatus and Alarms are ignored in v0.1.
