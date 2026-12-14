# Midas HD96 — Companion Module

Unofficial module providing **direct control of the Midas HD96 console** over the
network using the console's native ZeroMQ/Protobuf protocol — no Mixing Station
or other bridge software required.

> ⚠️ **Unofficial, use at your own risk.** Not affiliated with or endorsed by
> Midas / Music Group. Verified on console firmware **2.4.x**; future firmware
> updates may change the (unpublished) network protocol.

## Configuration

| Field | Description |
|---|---|
| Console IP | HD96 IP address (a static address is strongly recommended) |
| Local IP | This machine's LAN IP (optional — used for the client identity) |
| Identity | Client identity override (optional) |
| Meter update rate (ms) | How often changed meter values are pushed to variables (default 500 ms = 2 Hz) |
| Enable writes | ⚠️ Safety lock. When OFF only feedbacks/variables work. Turn ON to allow actions to change console parameters |

## Actions

| Action | Notes |
|---|---|
| Set Fader Level (dB) | All channel categories, -60…+10 dB |
| Mute (on/off/toggle) | Input, Mix/IEM, Main Out/Matrix, Master, Mute Group, VCA (the correct mute parameter per category is used automatically) |
| Set Pan | -1 left … 0 center … 1 right |
| HPF (on/off/toggle) | Input channels |
| Set Main Send Level (dB) | Input channels |
| Set Input Source (Source 1 / Source 2) | Input channels. Requires **both** Source 1 and Source 2 patched on the channel, otherwise the console ignores it. "Tape Return" not supported |
| Insert (on/off/toggle) | Input channels |
| Insert Return B (on/off/toggle) | Input channels |
| Custom Parameter (advanced) | Send any `msg:...;pt:...;param:...` key — useful for testing/extension |

## Feedbacks

| Feedback | Notes |
|---|---|
| Console online | Connection state |
| Mute state | Per channel |
| Fader above threshold | dB threshold |
| Audio level above threshold | 0–255 meter threshold (meter-driven button colour) |
| Console channel colour | Applies the console's channel colour to the button background; auto-syncs when the colour changes on the console |

## Variables

Per channel (315 channels: Input 144, Mix/IEM 96, Main Out/Matrix 24, Master 3,
Mute Group 12, VCA 24, Pop Group 24):

- `*_name_N` — channel name from the console
- `*_fader_N` — fader level (dB)
- `*_mute_N` — MUTED / ON
- `*_color_N` — console colour as #RRGGBB
- `input_meter_N` (and mix/main/master) — audio level 0–255 (8-step quantized, changed values only)
- `input_source_N`, `input_insert_N`, `input_insert_ret_b_N` — input source / insert states
- `connected`, `console_version`

## Known limitations

- The console's meter stream (TCP 5555) accepts very few concurrent clients and
  its handshake is fragile. If the meter stream fails, the module retries every
  60 s — avoid rapidly restarting the module.
- VCA channels have no level meters in the console meter stream.
- Input "Tape Return" source selection is not supported.
- The console only pushes parameter changes to subscribed clients; the module
  subscribes to everything it displays, so values stay in sync automatically.

## Safety

This module can change live-audio parameters when *Enable writes* is on. For
broadcast/live use, keep it OFF until you explicitly need it, and test actions
on a spare channel first.
