# Homebridge Timel

Dynamic Homebridge 2.x platform for a Timel SKZP-02S V2.10. Each sensor is a separate TemperatureSensor accessory. IDs derive from controller ID and field. Turning outdoor off removes only that accessory.

| Accessory | SkzpData field | Accepted °C |
|---|---|---|
| Boiler | BoilerTempAct | 0 to 100 |
| Outdoor (optional) | WeaTempAct | −55 to 65 |
| CWU (domestic hot water) | DHWTempAct | 0 to 100 |
| CO1 (room) | C008 / CH1RoomTempAct | −20 to 65 |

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
2. Download the versioned .tgz and SHA256SUMS from [GitHub Releases](https://github.com/Buslowicz/homebridge-timel/releases) to that host. In the download directory, run `sha256sum -c SHA256SUMS`. The release archive is available without a GitHub login. From the Homebridge service environment, run `npm install --global --offline --ignore-scripts /absolute/path/buslowicz-homebridge-timel-VERSION.tgz` using the service's npm prefix. Confirm the UI lists the plugin after a restart.
3. Set `credentialsFile` as described below, or set TIMEL_EMAIL and TIMEL_PASSWORD privately in the **service** environment. For a Pi managed by systemd use an owner-only EnvironmentFile referenced in its unit override. For a Mac managed by launchd use the service launch configuration with restricted permissions. Apply the service manager's reload/restart procedure. An interactive shell export generally does not reach a background service. Restrict credential files to the service owner or administrator (0600), protect backups, and keep secrets out of config.json, shell command history, chat and source control.
4. Add this object to the Homebridge config platforms array, replacing the example ID locally. Set outdoor to false if Aqara already supplies the outdoor temperature.

```json
{"platform":"TimelReadOnly","name":"Timel","controllerId":"YOUR_CONTROLLER_ID","outdoor":true}
```

5. Enable the plugin's child bridge in Homebridge UI, save, restart, then pair the child bridge using its QR code. See [child bridges](https://github.com/homebridge/homebridge/wiki/Child-Bridges). Verify temperatures against the Timel panel, including units and outdoor sign, check accessory identity after restart and confirm stale behaviour during a telemetry interruption. If the sensor remains unavailable, first check the service environment, ID and JSON envelope locally. Keep credentials and raw panel responses private.

## Timel credentials without sudo

Run the setup as the Homebridge service user. Check with `id -un`. Choose a writable private directory outside Homebridge UI backup data if your Pi provides one. If you use a directory under `/var/lib/homebridge`, treat backups as potentially containing the credential file and protect any backup or export accordingly.

The following example uses the current absolute directory. First confirm it is an appropriate location, then use a private editor session with terminal recording and screen sharing disabled.

```sh
umask 077
mkdir -m 700 .timel-private
nano "$PWD/.timel-private/credentials.json"
```

Enter this JSON in the editor, replacing the placeholders with your own values. Save and close the editor. Use JSON escapes for any quotes or backslashes in a value.

```json
{"email":"YOUR_TIMEL_EMAIL","password":"YOUR_TIMEL_PASSWORD"}
```

The file must be a regular file up to 4 KiB, owned by the service user, with mode 0600 or stricter. The file itself cannot be a symlink. Keep its directory private. Add only its absolute path as `credentialsFile` in the existing Timel platform configuration, then restart the existing child bridge. Its pairing and sensor IDs are unchanged. Keep the values out of shell commands, logs, Git, Homebridge configuration, and chat.

An explicit `credentialsFile` takes precedence over both environment variables. Invalid or unreadable files stop authentication and log a generic reason. When the path is omitted, both `TIMEL_EMAIL` and `TIMEL_PASSWORD` must be set in the service environment.

## Release automation

Pushes to main and manual runs on main test and pack the runtime, smoke-test an offline installation, then publish the archive and SHA256SUMS to a versioned GitHub Release. A separate job publishes the same archive to GitHub Packages using the workflow token, checks the latest tag and archive integrity, and installs it by name. The first version uses the manifest baseline. Subsequent commits advance the patch version. Installing the archive requires no package registry credentials. Configure the platform using the JSON example above.

## Offline development

Run `npm test` and `npm run build` in the source directory. Build checks JavaScript syntax and produces an installable npm tarball containing the source, schema and synthetic tests. No dependencies are required to run the tests. API and Homebridge doubles exercise v0.1 without a device or live service. End-to-end Homebridge, Apple Home, network login, actual response envelopes and hardware behaviour require local verification.

Future design: CWU could become a HeaterCooler and CO1 a temperature dial without a power control. Boiler activity and alarms need independently validated mappings before adding sensors. DevStatus and Alarms are ignored in v0.1.

## Fuel readings in Controller for HomeKit

Open **Accessories → Boiler → Timel Fuel Usage** in Controller for HomeKit.
The service exposes two read-only values, **Fuel Used Last 24 Hours (kg)** and
**Total Fuel Used (kg)**. They come from the controller’s rolling 24-hour and
cumulative fuel counters, respectively. A valid zero displays as zero. Readings
become unavailable after three minutes without a valid update for that field.

The fuel service is added to the existing Boiler accessory. Restart Homebridge
after upgrading so it publishes the added service. The Boiler accessory retains
its identity and its primary temperature service. Custom service and field names
may be presented differently by HomeKit apps and versions.

## Boiler diagnostics in Controller for HomeKit

Under **Accessories → Boiler → Timel Boiler Diagnostics**, the read-only
**Boiler Target Temperature (°C)** and **Flue Gas Temperature (°C)** report the
controller setpoint and flue probe reading. **Burner Modulation (%)** reports the
percentage from the controller status. Each value becomes unavailable after
three minutes without a valid update for that field.

## CO1 diagnostics in Controller for HomeKit

Open **Accessories → CO1 → Timel CO1 Diagnostics** for the read-only
**CO1 Supply Temperature (°C)** after the mixing valve, **CO1 Supply Target
Temperature (°C)**, and **CO1 Mixing Valve Opening (%)**. The existing CO1
room temperature remains the primary service. Each reading becomes unavailable
after three minutes without a valid update for that field.

### Boiler status indicators

**Kocioł grzeje** reports the controller's active burner modes (MOD or PRA)
and standby or stopped modes (CZU, STO or OFF). Other modes are unavailable. It does not
measure a flame or heat output. **Alarm kotła** reports alarms recognized by
the official Timel panel. A status containing only zeroes and the unclassified
marker L has no panel-recognized alarm. Missing, malformed or unknown codes
make the alarm reading unavailable. The decoding follows the
[public Timel panel](https://e.timel.pl/). Use the controller itself for
safety alerts.

### Contact sensors in Apple Home

Open **Home → Security** in Apple Home to find **Kocioł grzeje** and
**Alarm kotła** as separate contact sensors. Open means the confirmed burner
mode is active or a panel-recognized alarm is present, respectively. Closed
means the corresponding field confirms standby, a stop or no recognized alarm.
If a reading is missing, unknown, or stale, the bridge reports it as
unavailable. The controller itself remains the source for safety alerts.

In **Controller for HomeKit → Accessories → Alarm kotła**, the contact service
also exposes **Kod alarmu** and **Opis alarmu** as read-only text. Multiple
codes are listed in panel order. A long description ends with an ellipsis
when it reaches the HomeKit text limit. A confirmed clear state shows **—**
and **Brak alarmów**. Missing, invalid and stale readings are unavailable.

## CWU and CO1 controls

By default, the existing Apple Home sensors remain read-only. Enable the
switches independently in Homebridge settings. Accessory UUIDs are retained
and starting or updating the plugin sends no controller commands.

- **CWU** (`cwuControl`): HeaterCooler, on/off and hot-water setpoint (default range 20–60 °C,
  decimal setpoints). On selects Timel's `Still_On` mode and Off selects `Stop`.
  The plugin does not override an existing Timel timer mode or enable a
  previously configured setpoint outside the chosen range.
- **Podłogówka** (`co1Control`): thermostat for the **room comfort
  temperature** (default range 7–30 °C, 0.1 °C steps), not the floor supply temperature.
  Writes require active CO1 in Comfort mode and a valid room reading. No
  switching the circuit off, changing schedules, or editing mixing-valve
  setpoints. On SKZP-02S V2.10 the [Timel web panel](https://e.timel.pl/) reads the
  coded comfort setpoint `C013` before the legacy `CH1RoomTempCom`.
  Room temperature and modes can likewise be coded (`C008`, `C012`, `C016`)
  or named. Normally, a disagreement between the two representations is
  read-only. There is one narrowly scoped exception for a legacy SKZP-02S
  V2.10 report with no coded CO1 modes or room sensor: the named active
  Comfort mode, a valid named room sensor and equal valid
  `CH1RoomTempCom` / `CH1RoomTempCmd` prove the controller's actual
  room comfort target. The controller's named value is then used by HomeKit
  and diagnostics even if the independent cloud-panel `C013` value differs.
  A verified preflight selects **one** wire key; in this legacy case the
  plugin writes only `CH1RoomTempCom`, waits for both named settings to
  agree with the requested value in a new verified Comfort-mode frame and
  does not alter `C013`. The web panel may therefore show a separate,
  stale setting. This exception is based on the observed controller
  report, not a live write test. Ambiguous authority is still read-only;
  an echo or readback through a different key cannot confirm the write.

Set `cwuMinTemp` / `cwuMaxTemp` and `co1MinTemp` / `co1MaxTemp` in the
plugin settings to customize the control ranges. The same limits apply
to the Apple Home tile and to commands sent to Timel. A malformed pair
falls back to the default range and logs a warning. A restart updates
the control ranges without changing any existing controller setpoint.
The outer limits follow the Timel web panel's input bounds, not a recommendation
for operating temperatures. Higher tank setpoints increase scald risk if
the water delivered to taps is not safely limited. See
[ASHRAE: Service Water Heating](https://handbook.ashrae.org/Handbooks/A15/IP/a15_ch50/a15_ch50_ip.aspx).

CWU and CO1 are opt-in. The optional CO2 thermostat is experimental and has
only been tested with simulated controller responses. A write requires fresh
`SkzpData` from the supported controller. The plugin ignores `DataToSend`
and `DataSent` as confirmation. A validated setting is shown optimistically
in Apple Home while the controller is checked every 5 seconds for up to
60 seconds. Ordinary polling is every 30 seconds; actual sensor readings
remain independent of the optimistic display. The first matching fresh
controller frame ends the pending state. On timeout, the bridge logs an
unconfirmed command and returns to real controller state (or unavailable
if no fresh state exists). There is no automatic command replay. The last structurally valid advancing report can be displayed for up to
90 seconds, independently of verified write readiness. Duplicates cannot
extend that display indefinitely. If continuity is not established yet,
preflight uses read-only requests every two seconds for up to 40 seconds
within the same 60-second deadline, instead of giving up on a cached response
after two seconds. It sends nothing if no verified advancing reading arrives. The strict timestamp checks, configured range guards and
exclusive transport handling still apply. Apple Home immediately presents the
latest desired value per characteristic. A fixed five-second trailing window
opens on the first edit; subsequent edits do not restart it. The newest value
for each field is combined into a batch of supported CWU and CO1
fields. CO2 is still sent independently. The panel evidence allows the
CWU setpoint plus `Stop`, and combined CWU/CO1 requests; arbitrary settings
and writing both CO1 aliases together remain forbidden. Decimal setpoints are normalized to their validated wire values before optimistic display and confirmation. A new CWU target is verified
before sending a separate explicit CWU activation (`Still_On`), as combined
activation and target writes are not proven atomic. Explicit `Stop` bypasses
the five-second delay and can include a pending explicit CWU target, never
waiting for a different circuit's readiness.

Each batch uses one serial POST, with confirmation of every requested field
in the same independently advancing controller frame. Partial application,
missing acknowledgements, mismatched modes and stale frames are not success
and do not cause automatic retries. New edits arriving during an issued batch
remain pending and are never overwritten by its readback; the old verification
continues for its unchanged fields. Queued settings expire if they cannot
begin within 65 seconds. An explicit Stop interrupts confirmation of another
command without cancelling an already-issued transport or replaying it.

Full telemetry/setting reads recur every 30 seconds when idle. Accepted user
interactions reset that idle interval; verification reads are independent and
do not reset it. If the idle interval falls due during an active POST/readback,
the full read is deferred until the serial operation settles. Pending values
remain optimistic during reads and diagnostics always reflect real telemetry.
Network backoff still applies; no parallel full fetch or automatic settings
write is triggered by the idle sync.
Current heating status follows the controller's pump outputs, not a sensor
measurement of delivered heat. Existing diagnostic values remain read-only
and show the controller's actual configured settings even outside the controls' ranges.

## Accessory names and the optional CO2 sensor

Use `cwuName` and `co1Name` in the Homebridge plugin settings to rename
the existing CWU and CO1 accessories. The names apply to the temperature
sensor and the control tile, if enabled. Restart the bridge after saving;
the plugin keeps the same accessory identifiers. Apple Home may retain a
name you previously set in the Home app. If so, rename it there too.

Enable `co2Control` to show the second room thermostat and use `co2Name`
to rename it. It is hidden by default. It controls only the room comfort
setpoint when Timel provides the CO2 fields used by its web panel (`C113`
setpoint, `C116` room mode, and an active circuit). Missing or unsupported
fields do not authorize writes. It does not switch the circuit or adjust
supply temperature. Its default range is 7–30 °C and can be customized with
`co2MinTemp` and `co2MaxTemp`.

## Fuel correction

`fuelCorrectionFactor` multiplies only the displayed last-24-hour and total
fuel figures in **Boiler → Timel Fuel Usage**. It does not change the raw
readings or any controller setting. The default **1** means no correction.
For example, set **0.715** to use the same calibration as Żar.

Run `npm test` and `bash .github/scripts/pack-runtime.sh` for offline verification.
