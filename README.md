# doimus-vesync

Levoit, Etekcity and Cosori devices through the VeSync cloud. **This plugin requires
internet access and a VeSync account** — these devices have no documented local API.

## Setup

1. Install the plugin from the Doimus app's **Add plugin** catalog (or paste this repo's
   git URL under **Manual**).
2. Open **Configure** and enter the email and password you use in the VeSync app. The
   password is stored encrypted on the hub and redacted from every API response.
3. Devices already registered in the VeSync app appear on the dashboard within a minute.

The signed-in session is cached in `doimus-vesync-session.json` under the hub data
directory (mode `0600`). That file keeps VeSync's `terminalId` stable, so restarts and
connection tests do not look like new logins; a fresh sign-in only happens when the
cached token expires.

## Config

| Field | Required | Description |
|---|---|---|
| VeSync email | yes | The account email used in the VeSync app. |
| VeSync password | yes | The account password, stored encrypted on the hub. |
| Country code | no | Two-letter code (e.g. `IT`) for non-US accounts; leave empty for automatic detection. |
| Poll interval | no | Cloud refresh in seconds (default 60). |

## Devices

| Device | Type | Capabilities |
|---|---|---|
| Levoit purifier / humidifier | `air_purifier` + `air_quality` | `on`, `mode`, `rotation_speed`; PM, filter life, humidity |
| Etekcity outlet | `outlet` | `on`, `power`, `voltage`, `current` |
| VeSync bulb | `light` | `on`, `brightness`, `color_temp` |
| Wall switch | `switch` | `on` |

Cosori air fryers, scales and timers are not exposed in v1: the library does not yet
model them as controllable devices.

## Tests

```bash
npm test
```

## License

MIT — see [LICENSE.md](./LICENSE.md). The [`tsvesync`](https://github.com/mickgiles/tsvesync) dependency is MIT (Mick Giles) and
was inspired by [`pyvesync`](https://github.com/webdjoe/pyvesync) (MIT); the Doimus device mapping here was written
independently. See [NOTICE](./NOTICE).
