# Midas HD96 — Companion Module

Direct control of the Midas HD96 console over the network using the console's
native ZeroMQ/Protobuf protocol (TCP 9990) — no Mixing Station or other bridge
software required.

## Configuration

| Field | Description |
|---|---|
| Console IP | HD96 IP address (a static address is strongly recommended) |
| Local IP | This machine's LAN IP |
| Identity | Client identity, `MS_` prefix recommended |
| Enable writes | ⚠️ Safety lock. When OFF only feedbacks/variables work. Turn ON to allow actions to change console parameters |

## Actions

- **Set Fader Level** — channel 1-80, level in dB (-60 to +10, 0.5 dB steps)
- **Mute (on/off/toggle)** — channel 1-80
- **Set Pan** — channel pan, -1 (left) to 1 (right)
- **HPF (on/off/toggle)** — high-pass filter
- **Set Main Send Level (dB)** — channel send to main bus
- **Custom Parameter (advanced)** — send any parameter key (message class, path
  type, index, parameter name, value). Useful for testing/extension.

Actions are marked "(untested)" in their description where the value semantics
still need on-console verification. Always test on a spare channel first.

## Feedbacks

- **Channel mute state** — true when muted
- **Fader above threshold** — true when the fader (dB) is at/above a threshold

## Variables

- `connected` — OK / DOWN
- `console_version` — firmware version reported by the console
- `fader_1` … `fader_80` — fader level in dB
- `fader_N_pct` — approximate fader position in % (assumes -60…+10 dB range)
- `mute_1` … `mute_80` — MUTED / ON

## Notes

- Channels are numbered 1-80 in this module; the console protocol is 0-based
  and the conversion is handled internally.
- The connection uses a reverse-engineered protocol (ZeroMQ DEALER +
  Protobuf over TCP 9990). See `lib/zmtp.js`.
- Writes are blocked while "Enable writes" is off — feedbacks and variables
  keep working, making it safe to leave enabled during a live show.
