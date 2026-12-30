# Sennheiser Legacy Configuration

A SoundBase plugin for Sennheiser receivers.

Monitoring and control in [SoundBase](https://soundbase.app) for Sennheiser
receivers that SoundBase does not drive natively:

| Product | Channels | Link |
|---|---|---|
| EM 3731 / EM 3731-II | 1 | UDP 8137/8138, found by Bonjour |
| EM 3732 / EM 3732-II | 2 | UDP 8137/8138, found by Bonjour |
| EM 3732 COM / EM 3732 COM-II | 2 | UDP 8137/8138, found by Bonjour |
| EM 9046 (Digital 9000) | 8 | TCP 9046, found by Bonjour |
| NET 1 with EM 3532, EM 300/500/550 G2 and SR 300 IEM G2 on its ports | 10 ports | UDP 8101 multicast; NET 1 units announce themselves |

> **Status: untested on hardware.** Every family works against its
> simulator; none has yet been tried on a real unit. Reports from anyone with
> one of these receivers are very welcome (see *Reporting a problem*).

## What it shows and changes

**EM 3731 / 3732** — per receiver: RF on both antennas, active antenna,
deviation, mute, transmitter battery, bank and channel. The card draws the
meters on the receiver's own scales: RF on its 3–300 µV log bar, deviation in
% of nominal (full scale 150 %), and a green lamp above the RF
bar of the antenna in use; the timeline records RF in
dBm and AF in dB. Changes everything the receiver offers: name, bank, channel,
frequency, the 60-channel user bank "U" (Frequency List), squelch, display,
lock mode, AF out, booster feed and clock; on the EM 3732 COM also command
mode and the two "…and Command" displays. Shows each receiver's lower and
upper frequency limit and the unit's own description, and Identify flashes a
receiver once it has said it can. The plugin takes the receiver's remote access
before a change and gives it back when the device is removed. If one of an
EM 3732's two receivers stops answering, its card says "No Answer".

**EM 9046** — per channel: RF A/B, AF, diversity quality, transmitter battery,
preset, RF mode and encryption in use, AF source. Changes receiver and channel
names, preset, frequency, channel state, command mode, encryption and the
transmitter sync settings the receiver offers (gain, low cut, display, lock,
cable emulation, RF mode), with the option lists the receiver itself supplies.
For the unit: word clock, frequency range and the output levels of analog
output cards; network addresses, versions and operating hours are shown.
Channels without a receiver module show "No Receiver". Modules may be fitted or
swapped while connected; if that adds settings or choices the open settings
dialog does not list, the device says so.

**NET 1** — one device with a channel per port, each showing what is plugged
in. EM 3532: RF A/B, AF, squelch (µV), battery, mute; changes name, channel,
frequency, squelch, standby, booster feed and remote. EM 300/500/550 G2: RF A/B as relative percentages, AF, battery, name,
bank/channel, squelch, display, AF out, pilot, lock,
and the 500/550's equalizer; the transmitter's type, name and settings they
report. SR 300 IEM G2: AF I/II, name, bank/channel, sensitivity, mono/stereo,
display, lock. Transmitter settings (and the EK bodypack's, for the SR 300 IEM
G2) are held by the NET 1 and taken by the transmitter at its next sync. A
typed frequency that is in a receiver's bank table selects that bank and
channel; any other goes into the user bank (EM 3532: the current channel).
Receivers on old ew G2 firmware are named but cannot be read or changed. An
EM 3532 accepts a name but does not report it back, so the plugin remembers
the names it sets (per NET 1 and port, on this computer) and shows them again
after a restart; a name set elsewhere is not seen. The NET 1's IP settings are changed on its own web page.

## Scanning

The EM 3731, EM 3732 (and COM, -II) and EM 9046 can also be used as a scanner
for SoundBase's live spectrum plot, in 25 kHz steps across the receiver's
tuning range (the EM 9046: its booster's active range).

- **EM 3731 / 3732:** pick the scanning receiver in the scan settings. It
  retunes while it sweeps, so it can't carry a mic meanwhile; when scanning
  stops it is set back to the bank, channel and frequency it was on. Levels
  arrive in µV and are shown as dBm (dBµV − 107).
- **EM 9046:** pick the scanning channel. That channel is taken off air for
  each sweep and given back its state after. Levels arrive in dBm.
- Points a sweep did not deliver are drawn between their neighbours, and the
  scan view says how many there were.

How fast a sweep runs depends on the receiver; until one has been timed,
SoundBase is told the longest the receiver itself allows.

## Install

Needs SoundBase Desktop 2.29 or later (the card's meter scales need it). Download the release zip and unpack it
into SoundBase's plugin folder (`~/Library/Application Support/SoundBase
Desktop/plugins/` on macOS; the `plugins` folder of SoundBase's data folder on
Windows), then rescan plugins in SoundBase. Turn on **Simulate Receivers** in the plugin
settings to try it with no hardware.

The computer must be on the same subnet as the receivers: discovery and the
NET 1 use link-local multicast. A NET 1 or receiver with a static address can
be added by IP.

A device that has connected once is reconnected by itself after an outage; one
whose first connection fails stays failed until it is added again.

Only one controller should change a receiver at a time. Monitoring and
scanning the same receiver share one connection to it. Other control
software may hold the receiver's remote access; while it does, changes
from SoundBase are refused with a message naming the computer that holds it.

A frequency outside a receiver's tuning range is refused, not moved to the edge
of the range. The reason for any refused change is shown as a warning on the
device for a few seconds.

## Development

```sh
npm install
npm test          # drivers against the simulators, and the adapter through the real shell
npm run doctor
npm run manifest
npm run smoke
```

`CLAUDE.md` describes how the code is laid out; `docs/` is the general SoundBase
plugin guide set.

## Reporting a problem

Open an issue with the model, firmware, what you expected and the plugin log
(`~/Library/Application Support/SoundBase Desktop/pluginLogs/sennheiser-legacy.log`).

## License

MIT
