package firmware

import (
	"fmt"
	"strings"
)

// SlapRF ships isolated per-board ESP-IDF projects under firmware/ (`slaprf_xiao_c5_usb`,
// `slaprf_xiao_c5_ble`, `slaprf_waveshare_c5_zero_usb`, `slaprf_waveshare_c5_zero_ble`,
// `slaprf_waveshare_c5_wifi6_kit_usb`, `slaprf_waveshare_c5_wifi6_kit_ble`,
// `slaprf_waveshare_c5_mini_kit_usb`, `slaprf_waveshare_c5_mini_kit_ble`) that share
// the exact same 160-byte SLAPRF02 config block and over-the-air 2.4 GHz ESP-NOW protocol.

const (
	// ImageName is the merged ESP-IDF flash image (bootloader + partition table + app) built from
	// firmware/slaprf_xiao_c5_usb and served to the browser flasher as web/firmware/<ImageName>.
	ImageName = "slaprf-xiao-c5.bin"

	// BLEImageName is the merged Bluetooth Hub flash image built from firmware/slaprf_xiao_c5_ble
	// and served as web/firmware/<BLEImageName>.
	BLEImageName = "slaprf-xiao-c5-ble.bin"

	// WaveshareC5ZeroUSBImageName is the merged USB Hub & Spoke flash image built from
	// firmware/slaprf_waveshare_c5_zero_usb.
	WaveshareC5ZeroUSBImageName = "slaprf-waveshare-c5-zero-usb.bin"

	// WaveshareC5ZeroBLEImageName is the merged Bluetooth Hub flash image built from
	// firmware/slaprf_waveshare_c5_zero_ble.
	WaveshareC5ZeroBLEImageName = "slaprf-waveshare-c5-zero-ble.bin"

	// WaveshareC5Wifi6KitUSBImageName is the merged USB Hub & Spoke flash image built from
	// firmware/slaprf_waveshare_c5_wifi6_kit_usb.
	WaveshareC5Wifi6KitUSBImageName = "slaprf-waveshare-c5-wifi6-kit-usb.bin"

	// WaveshareC5Wifi6KitBLEImageName is the merged Bluetooth Hub flash image built from
	// firmware/slaprf_waveshare_c5_wifi6_kit_ble.
	WaveshareC5Wifi6KitBLEImageName = "slaprf-waveshare-c5-wifi6-kit-ble.bin"

	// WaveshareC5MiniKitUSBImageName is the merged USB Hub & Spoke flash image built from
	// firmware/slaprf_waveshare_c5_mini_kit_usb.
	WaveshareC5MiniKitUSBImageName = "slaprf-waveshare-c5-mini-kit-usb.bin"

	// WaveshareC5MiniKitBLEImageName is the merged Bluetooth Hub flash image built from
	// firmware/slaprf_waveshare_c5_mini_kit_ble.
	WaveshareC5MiniKitBLEImageName = "slaprf-waveshare-c5-mini-kit-ble.bin"

	// WaveshareC5PicoUSBImageName is the merged USB Hub & Spoke flash image built from
	// firmware/slaprf_waveshare_c5_pico_usb.
	WaveshareC5PicoUSBImageName = "slaprf-waveshare-c5-pico-usb.bin"

	// WaveshareC5PicoBLEImageName is the merged Bluetooth Hub flash image built from
	// firmware/slaprf_waveshare_c5_pico_ble.
	WaveshareC5PicoBLEImageName = "slaprf-waveshare-c5-pico-ble.bin"

	// PoEBridgeImageName is the merged ESP32-P4 PoE Ethernet <-> USB Host bridge image built
	// from firmware/slaprf_p4_poe_bridge and served as web/firmware/<PoEBridgeImageName>.
	PoEBridgeImageName = "slaprf-p4-poe-bridge.bin"

	// S3PoEBridgeImageName is the merged ESP32-S3-ETH PoE Ethernet <-> 3.3V UART bridge image
	// built from firmware/slaprf_s3_poe_bridge and served as web/firmware/<S3PoEBridgeImageName>.
	S3PoEBridgeImageName = "slaprf-s3-eth-poe-bridge.bin"

	// SweepHz is the 5.8 GHz sweep rate compiled into the USB/Spoke firmware (SWEEP_HZ in main.c).
	SweepHz = 100

	// MaxWindowSamples bounds the sliding-window frame size the laptop ingest accepts.
	MaxWindowSamples = 6
)

// TimerBoard identifies a supported ESP32-C5 gate timer board variant.
type TimerBoard string

const (
	BoardXiaoC5              TimerBoard = "xiao_c5"
	BoardWaveshareC5Zero     TimerBoard = "waveshare_c5_zero"
	BoardWaveshareC5Wifi6Kit TimerBoard = "waveshare_c5_wifi6_kit"
	BoardWaveshareC5MiniKit  TimerBoard = "waveshare_c5_mini_kit"
	BoardWaveshareC5Pico     TimerBoard = "waveshare_c5_pico"
)

// ParseTimerBoard normalizes a board identifier string, defaulting to BoardXiaoC5.
func ParseTimerBoard(s string) TimerBoard {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "waveshare_c5_zero", "waveshare-c5-zero", "c5_zero", "c5-zero":
		return BoardWaveshareC5Zero
	case "waveshare_c5_wifi6_kit", "waveshare-c5-wifi6-kit", "c5_wifi6_kit", "c5-wifi6-kit":
		return BoardWaveshareC5Wifi6Kit
	case "waveshare_c5_mini_kit", "waveshare-c5-mini-kit", "c5_mini_kit", "c5-mini-kit":
		return BoardWaveshareC5MiniKit
	case "waveshare_c5_pico", "waveshare-c5-pico", "c5_pico", "c5-pico":
		return BoardWaveshareC5Pico
	default:
		return BoardXiaoC5
	}
}

// BoardDisplayName returns the human-readable hardware board name for a TimerBoard.
func BoardDisplayName(board TimerBoard) string {
	switch ParseTimerBoard(string(board)) {
	case BoardWaveshareC5Zero:
		return "Waveshare ESP32-C5-Zero"
	case BoardWaveshareC5Wifi6Kit:
		return "Waveshare ESP32-C5-WIFI6-KIT"
	case BoardWaveshareC5MiniKit:
		return "Waveshare ESP32-C5-MINI-KIT"
	case BoardWaveshareC5Pico:
		return "Waveshare ESP32-C5-Pico"
	default:
		return "Seeed Studio XIAO ESP32-C5"
	}
}

// HubLink is how a Hub timer talks to the host: over the USB cable (default image) or over
// Bluetooth LE (dedicated BLE image). Spokes always use the USB image.
type HubLink string

const (
	HubLinkUSB HubLink = "usb"
	HubLinkBLE HubLink = "ble"
)

// ParseHubLink maps a user / API string to a HubLink. Anything unknown is USB.
func ParseHubLink(s string) HubLink {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "ble", "bluetooth":
		return HubLinkBLE
	default:
		return HubLinkUSB
	}
}

// ImageNames lists every firmware image file the web flasher may serve, primary XIAO USB image first.
func ImageNames() []string {
	return []string{
		ImageName,
		BLEImageName,
		WaveshareC5ZeroUSBImageName,
		WaveshareC5ZeroBLEImageName,
		WaveshareC5Wifi6KitUSBImageName,
		WaveshareC5Wifi6KitBLEImageName,
		WaveshareC5MiniKitUSBImageName,
		WaveshareC5MiniKitBLEImageName,
		WaveshareC5PicoUSBImageName,
		WaveshareC5PicoBLEImageName,
		PoEBridgeImageName,
		S3PoEBridgeImageName,
	}
}

// OptionalImageNames lists optional compiled `.bin` files copied when present in `web/firmware/`
// (with no synthetic placeholder written when absent).
func OptionalImageNames() []string {
	return []string{
		BLEImageName,
		WaveshareC5ZeroUSBImageName,
		WaveshareC5ZeroBLEImageName,
		WaveshareC5Wifi6KitUSBImageName,
		WaveshareC5Wifi6KitBLEImageName,
		WaveshareC5MiniKitUSBImageName,
		WaveshareC5MiniKitBLEImageName,
		WaveshareC5PicoUSBImageName,
		WaveshareC5PicoBLEImageName,
		PoEBridgeImageName,
		S3PoEBridgeImageName,
	}
}

// ImageNameForBoard returns the firmware image file for a specific ESP32-C5 board, role, and Hub link.
// Spokes always get the board's USB image; only a Hub with HubLinkBLE gets the Bluetooth image.
func ImageNameForBoard(board TimerBoard, role uint8, link HubLink) string {
	isBLE := role == RoleHubTimer && link == HubLinkBLE
	switch ParseTimerBoard(string(board)) {
	case BoardWaveshareC5Zero:
		if isBLE {
			return WaveshareC5ZeroBLEImageName
		}
		return WaveshareC5ZeroUSBImageName
	case BoardWaveshareC5Wifi6Kit:
		if isBLE {
			return WaveshareC5Wifi6KitBLEImageName
		}
		return WaveshareC5Wifi6KitUSBImageName
	case BoardWaveshareC5MiniKit:
		if isBLE {
			return WaveshareC5MiniKitBLEImageName
		}
		return WaveshareC5MiniKitUSBImageName
	case BoardWaveshareC5Pico:
		if isBLE {
			return WaveshareC5PicoBLEImageName
		}
		return WaveshareC5PicoUSBImageName
	default:
		if isBLE {
			return BLEImageName
		}
		return ImageName
	}
}

// ImageNameFor returns the XIAO ESP32-C5 firmware image file for a timer role and Hub link.
func ImageNameFor(role uint8, link HubLink) string {
	return ImageNameForBoard(BoardXiaoC5, role, link)
}

func boardDownloadPrefix(board TimerBoard) string {
	switch ParseTimerBoard(string(board)) {
	case BoardWaveshareC5Zero:
		return "slaprf-waveshare-c5-zero"
	case BoardWaveshareC5Wifi6Kit:
		return "slaprf-waveshare-c5-wifi6-kit"
	case BoardWaveshareC5MiniKit:
		return "slaprf-waveshare-c5-mini-kit"
	case BoardWaveshareC5Pico:
		return "slaprf-waveshare-c5-pico"
	default:
		return "slaprf-xiao-c5"
	}
}

// PatchImageForBoard stamps cfg into base for the given board and Hub link.
func PatchImageForBoard(base []byte, cfg TimerConfig, board TimerBoard, link HubLink) (*BuiltImage, error) {
	if link == HubLinkBLE {
		cfg.Role = RoleHubTimer
	}
	built, err := PatchImage(base, cfg)
	if err != nil {
		return nil, err
	}
	prefix := boardDownloadPrefix(board)
	roleSlug := "hub"
	if built.Config.Role == RoleSpokeTimer {
		roleSlug = "spoke"
	}
	if link == HubLinkBLE {
		built.Filename = fmt.Sprintf("%s-ble-hub-%s.bin", prefix, built.Config.FirmwareVersion)
	} else {
		built.Filename = fmt.Sprintf("%s-%s-%s.bin", prefix, roleSlug, built.Config.FirmwareVersion)
	}
	return built, nil
}

// PatchImageForLink is PatchImageForBoard for the default XIAO ESP32-C5 board.
func PatchImageForLink(base []byte, cfg TimerConfig, link HubLink) (*BuiltImage, error) {
	return PatchImageForBoard(base, cfg, BoardXiaoC5, link)
}
