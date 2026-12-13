# SlapRF Bluetooth Hub link (BLE) protocol

Applies to the dedicated Bluetooth Hub firmware image `slaprf-xiao-c5-ble.bin` built from
`firmware/slaprf_ble/`. The USB firmware (`firmware/slaprf/`, `slaprf-xiao-c5.bin`) is unchanged.

## Summary

The BLE link carries **exactly the same byte stream as the Hub's USB serial port** (see [`usb-hub-protocol.md`](./usb-hub-protocol.md) for the complete command and `0xC5` binary frame reference):

- host -> hub: newline-terminated console commands (`STATUS?\n`, `SLAPRF?\n`, `LIVE 1\n`,
  `NETCHANNELS ...\n`, `SCAN ...\n`, ...).
- hub -> host: `@{json}\n` reply / status lines and binary Hub frame records
  `0x1E <len> <frame bytes>` (HELLO `0xC5 0x5A`, WINDOW `0xC5 0x60`, SINGLE `0xC5 0x61`), plus the
  raw 160-byte `SLAPRF02` block in reply to `SLAPRF?`.

Host code must treat the link as an ordered byte stream (like a serial port). Records and lines
may be split across notifications or several may share one notification.

## GATT

| Item | UUID | Properties |
|---|---|---|
| Service "SlapRF Hub" | `5d1a0001-5a7e-4c0b-9e5f-534c41505246` | primary, advertised |
| RX (host -> hub commands) | `5d1a0002-5a7e-4c0b-9e5f-534c41505246` | Write, Write Without Response |
| TX (hub -> host stream) | `5d1a0003-5a7e-4c0b-9e5f-534c41505246` | Notify |

- The host must enable notifications on TX (write `0x0001` to its CCCD) **before** sending the first
  command. The first command (normally `STATUS?`) marks the host as attached, which starts Hub frame
  streaming, exactly like USB.
- Writes may be any length up to `ATT_MTU - 3`; the hub reassembles lines across writes.
- One central at a time. The hub resumes advertising after a disconnect.

## Advertising

- Complete local name: `SlapRF <timer label>` (truncated to 14 bytes max), e.g. `SlapRF H1`.
- 128-bit service UUID above in the advertising data (filter on it when scanning).
- Manufacturer specific data (scan response, 13 bytes): company ID `0xFFFF`, then
  `'S' 'R' <fingerprint u32 LE> <role u8 (1 = Hub)> <fw major> <fw minor> <fw patch> <flags u8>`,
  where `flags & 0x01` is `1` when paired to a host and `0` when open in Pairing Mode.

## Claim-on-Pair Authentication (`AUTH <host_key>`)

- Each SlapRF host generates and persists a random 128-bit host key (`32` uppercase hex chars).
- Immediately after enabling TX CCCD notifications, the host sends `AUTH <32-hex-chars>\n` before
  any other commands.
- When the Hub is in **Pairing Mode** (freshly flashed, after holding `BOOT` (`GPIO28`) for 3 s, or
  after `BLEPAIR CLEAR`), the first valid `AUTH <key>` claims the Hub, saves `<key>` in NVS, and
  replies `@{"t":"ok","cmd":"auth","paired":true,"claimed":true}`.
- When already **Paired**, a matching `AUTH <key>` replies
  `@{"t":"ok","cmd":"auth","paired":true,"claimed":false}` and starts streaming; a mismatched key
  replies `@{"t":"err","code":"auth_mismatch","msg":"..."}` and terminates the BLE link.
- Unauthenticated BLE connections that send other commands or remain silent for >2.5 s are dropped.

## Link parameters (requested by the hub, final values chosen by the central)

- LE 2M PHY preferred, Data Length Extension 251 bytes, ATT MTU up to 247 (host should request
  `requestMtu(247)` on Android).
- Connection interval **`20 ms`** (`16 x 1.25 ms`, matching the `50 Hz` Hub superframe) requested
  first on subscribe for Linux/Windows phase-locked alignment, falling back to **`15 ms`**
  (`12 x 1.25 ms`, Apple CoreBluetooth Accessory Design Guidelines Sec. 41.6 explicit low-latency
  exception) and then `15..30 ms` (`12..24 x 1.25 ms`). Latency `0`, supervision timeout `4 s`.
- Because BLE GATT notifications are already link-layer ACKed (CRC-24 + infinite LL ARQ), the Hub
  packs its own `50 Hz` sweeps as `16`-byte `0xC5 0x61` (`SINGLE`) frames (`900 B/s`) and
  deduplicates/coalesces incoming `100 Hz` Spoke 4-sample ESP-NOW windows once per `20 ms`
  superframe (`1,400 B/s` per Spoke while preserving full 4-sample ESP-NOW air-drop recovery).
- Outbound BLE telemetry uses a `1,024`-byte record-atomic ring with oldest-record head-drop
  (`<= 120 ms` worst-case queue latency, zero torn `0x1E` records), separate from the reliable
  control/JSON stream (`SLAPRF?`, `STATUS?`, `BOOTLOG?`).

## STATUS? additions (BLE image only)

The status JSON carries an extra object:

```json
"image":"ble","transport":"ble",
"ble":{"connected":true,"intervalUs":10000,"mtu":247,"phy":2,"rssi":-58,"txNotifies":1234,
       "txBytes":56789,"txDrops":0,"rxWrites":12,"nocp":900,"connects":1,
       "sync":true,"syncLocked":true,"phaseUs":9310}
```

`transport` is `"usb"` when the BLE image is being talked to over its USB port. `phaseUs` is where
connection events end, measured from the start of a sweep (target 9300, sweeps occupy 0..7000).
Console command `BLESYNC 1|0` turns the sweep phase lock on or off (for A/B bench tests).

## Port naming on hosts

- Go / Android: a BLE hub is exposed as a port path `ble:<FINGERPRINT 8 hex>` (e.g. `ble:BE7C0001`),
  with a description like `SlapRF H1 (Bluetooth)`.
