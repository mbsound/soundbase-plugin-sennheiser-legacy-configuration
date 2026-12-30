# Working on this plugin with Claude

Context for Claude Code and any other coding agent working in this repository.

## What this repository is

A **SoundBase plugin**: a small service that provides devices to SoundBase over
a versioned HTTP contract. SoundBase spawns it as a child process and
supervises it. This one provides Sennheiser receivers that SoundBase does not
drive natively, as monitored devices with settings (the ChannelMonitoring and
PropertyControl modules).

```
soundbase-plugin.json   identity, products, card layouts, state keys, config fields
main.js                 shell bootstrap — never edit
adapter.js              turns any family's sessions into SoundBase state
driver/families.js      the families the adapter serves
driver/em373x/          EM 3731, EM 3732, EM 3732 COM (and -II): binary structs over UDP 8137/8138
driver/em9046/          Digital 9000 EM 9046: key-value coding over GNUstep Distributed Objects,
                        TCP 9046 (gsdo.js is the codec)
driver/net1/            NET 1 and the receivers on its ten ports (EM 3532, EM 300/500/550 G2,
                        SR 300 IEM G2): multicast memory images, UDP 8101
driver/common/          settings-table helpers, ids, a DNS-SD browser, a small JSON store,
                        a note of the remote access asked for
driver/data/            meter lookup tables
driver/fake/            one simulator per family; the tests and "Simulate Receivers" use them
__tests__/              drivers against the simulators; the adapter alone; the adapter through the shell
docs/                   the general SoundBase plugin guide set (not specific to this plugin)
scripts/                doctor, smoke, validate-manifest, sync-state-keys, bump-version, pack-release
```

Each family folder has the same shape. `family.js` is what the adapter sees:
`{ id, models, discover, createUnit, simulate, buildSettings, reportExtras }`.
A unit is an EventEmitter with `open()`, `close()`, `status`, `channelCount`,
optional `warnings`, and the events `status`, `meters` (optional, meters only)
and `lost`. `status` is one normalized shape, `{ device, channels[] }`.
Settings are tables built per unit when it opens (`driver/common/settings.js`):
`{ id, scope, label, group, access, value, key, read(status, i), write(unit, value, ch) }`.

**Nothing here has run against real hardware yet.** The simulators are the
only thing the tests prove the drivers against, so keep each simulator as
strict as its driver's assumptions, and change both together.

## Invariants — do not violate these without being asked

- **Never edit `main.js`.** It is the contract's entry point and identical
  across plugins. Device logic belongs in `adapter.js` and `driver/`.
- **Never implement HTTP, routing, SSE or auth.** `@soundbase/plugin-shell`
  owns all of it.
- **Never read a device address from machine-local state.** Addressing arrives
  in `device.config` on `POST /devices` (or the `net:<host>` id). The store in
  `driver/common/store.js` holds only what a device cannot report back.
- **Device ids are stable across restarts**: `net:<host>`, `sim:<model>`.
- **Refuse a frequency outside the receiver's range** with a message that names
  the range; never tune to the nearest edge instead. Reject with a clear message
  what is not a value at all. The host shows no reason for a refused change, so
  the adapter reports it as a warning on the device for a while.
- **The host's property list is fixed while a device is open.** When a receiver
  offers something new (a module, a preset list), the adapter rebuilds its own
  settings (`unit.shape` counts such changes) and warns that the dialog is short.
- **Every product the adapter announces is declared in the manifest**, every
  card row binds a key that model reports, and every `x.sennheiser-legacy.*` key is
  declared with the scope it is reported in. `npm run state-keys` rewrites the
  declarations from what the simulators report; `npm test` checks them.
- **A unit must never throw from a socket handler or leave a promise
  unhandled**: either takes the whole plugin, and every device in it, down.
- **Only one controller changes a receiver at a time.** Each family takes the
  receiver's remote access before a change, checks who holds it every time,
  and gives back only what it asked for (`driver/common/access.js`): access this
  computer already held belongs to another program and is left alone.
- **Labels are Title Case; Bank and Channel (or Preset) sit on one row** — rows
  flow two per line in declaration order. Choosing a preset retunes; a typed
  frequency that is a preset selects it.
- **No tick labels on card meters.** Each labelled scale adds a column that
  pushes the value cells off the card. Look at a changed card layout in
  SoundBase before releasing it.
- **No model or tool names in commits, and nothing in this repository about how
  a protocol was learned.** Describe what the wire format is, not where it came from.

## Verifying a change

```sh
npm run doctor    # is the plugin well-formed at all?
npm test          # state-key check, drivers, adapter, adapter through the real shell
npm run manifest  # the manifest the host will refuse or accept
npm run smoke     # boots as a child process and handshakes
```

The contract's normative files ship in the dependency; read them rather than
guessing: `node_modules/@soundbase/plugin-contract/spec/` (the manifest schema,
`channel-monitoring.openapi.yaml`, `property-control.openapi.yaml`, `state-keys.json`).

## Adding a receiver family or model

1. A folder under `driver/` with `family.js` and a simulator under `driver/fake/`.
2. Add it to `driver/families.js`; give its models a fixed simulator address in
   `SIM_OCTET` in `adapter.js`.
3. Add its products and card layouts to `soundbase-plugin.json`, then
   `npm run state-keys`.
4. Tests: the driver against its simulator (including a receiver that stops
   answering, a failed send, and remote access held elsewhere), and a case in
   `__tests__/plugin.test.js`. `__tests__/resilience.test.js` covers every
   model in the manifest by itself.
