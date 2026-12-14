# Companion Module: Midas HD96-24 (direct connection)

Unofficial Bitfocus Companion module for the **Midas HD96-24** console.
It connects **directly** to the console over TCP — no Mixing Station or other bridge software required.

> ⚠️ **Unofficial, use at your own risk.** This module is not affiliated with or endorsed by Midas / Music Group. It is based on protocol behaviour observed on firmware **2.4.x**. Future firmware updates may change or break the protocol.

## Features

- **Connection**: direct TCP connection to the console (control port 9990 + meter stream port 5555)
- **Actions**
  - Fader level (dB), Pan
  - Mute (on/off/toggle) — all categories (Input, Mix/IEM, Main Out/Matrix, Master, Mute Group, VCA)
  - HPF on/off
  - Main send level
  - **Input Source selector** (Source 1 / Source 2) — *requires both sources patched on the channel*
  - **Insert** on/off, **Insert Return B** on/off
  - Custom parameter (advanced, for extensions)
- **Feedbacks**
  - Console online
  - Mute state
  - Fader above threshold (dB)
  - Audio level above threshold (0–255 meter)
  - **Console channel colour** — applies the console's channel colour to the button background (auto-syncs)
- **Variables** (per channel, all 315 channels)
  - Name, fader level (dB), mute state, colour (#RRGGBB)
  - Audio meter (0–255, quantized, changed values only — configurable update rate)
  - Input source / insert state (input channels)

## Requirements

- Midas HD96-24 on the same network (static IP recommended), firmware 2.4.x
- Companion v5.1.3+ (module API 1.12.1)

## Configuration

| Field | Description |
|---|---|
| Console IP | Console address (static recommended) |
| Local IP | Optional; used for the client identity. Leave empty if unsure |
| Client identity | Optional override of the ZMTP identity string |
| Meter update rate (ms) | How often changed meter values are pushed to variables (default 500 ms = 2 Hz) |
| **Enable writes** | **OFF by default.** When OFF the module is read-only (feedbacks/variables still work). Turn on only when you intend to control the console |

## Known limitations

- The console allows very few concurrent meter-stream sessions and its meter handshake is fragile. If the meter stream fails to connect, the module retries every 60 s — avoid rapidly restarting the module.
- Input Source 1/2 switching requires **both** Source 1 and Source 2 to be patched on the channel; otherwise the console silently ignores the command.
- "Tape Return" input source selection is not supported (console-side key event, format not yet confirmed).
- VCA channels have no level meters in the console meter stream.
- The console does not push parameter changes to clients that are not subscribed; the module subscribes to everything it displays, so values stay in sync automatically.

## Notes on safety

This module can change live-audio parameters when *Enable writes* is on. For broadcast/live use, keep it OFF until you explicitly need it, and test actions on a spare channel first.

## License

MIT — see [LICENSE](LICENSE).
