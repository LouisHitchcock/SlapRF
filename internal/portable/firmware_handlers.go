package portable

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"slaprf/internal/domain"
	"slaprf/internal/firmware"
)

type firmwareImageCatalogEntry struct {
	Filename  string `json:"filename"`
	Target    string `json:"target"`          // "timer" | "p4_poe_bridge" | "s3_eth_poe_bridge"
	Board     string `json:"board,omitempty"` // TimerBoard when Target == "timer"
	BoardName string `json:"boardName"`
	HubLink   string `json:"hubLink,omitempty"` // "usb" | "ble"
	Available bool   `json:"available"`
	SizeBytes int    `json:"sizeBytes,omitempty"`
}

func (s *Server) loadStagedFirmwareBytes(filename string) ([]byte, error) {
	filename = strings.TrimSpace(filename)
	if filename == "" || strings.Contains(filename, "/") || strings.Contains(filename, "\\") || strings.Contains(filename, "..") {
		return nil, fmt.Errorf("invalid firmware image filename %q", filename)
	}
	if s.cfg.StaticFS != nil {
		if b, err := fs.ReadFile(s.cfg.StaticFS, "firmware/"+filename); err == nil && len(b) > 0 {
			return b, nil
		}
	}
	for _, candidate := range []string{
		filepath.Join("web", "firmware", filename),
		filepath.Join("_site", "firmware", filename),
	} {
		if b, err := os.ReadFile(candidate); err == nil && len(b) > 0 {
			return b, nil
		}
	}
	return nil, fmt.Errorf("firmware image %q is not staged on this server", filename)
}

func (s *Server) writeUIRPCOutcome(w http.ResponseWriter, res any, err error) {
	if err != nil {
		code := http.StatusBadGateway
		if errors.Is(err, errNoOpenUITab) {
			code = http.StatusConflict
		}
		writeJSONNoStore(w, code, map[string]any{"error": err.Error()})
		return
	}
	if res == nil {
		writeJSONNoStore(w, http.StatusOK, map[string]any{"ok": true})
		return
	}
	writeJSONNoStore(w, http.StatusOK, res)
}

// handleFirmwareImages serves `GET /v1/firmware/images`.
func (s *Server) handleFirmwareImages(w http.ResponseWriter, r *http.Request) {
	if !s.isAllowedOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	boards := []firmware.TimerBoard{
		firmware.BoardXiaoC5,
		firmware.BoardWaveshareC5Zero,
		firmware.BoardWaveshareC5Wifi6Kit,
		firmware.BoardWaveshareC5MiniKit,
		firmware.BoardWaveshareC5Pico,
	}
	entries := make([]firmwareImageCatalogEntry, 0, len(boards)*2+2)
	for _, b := range boards {
		for _, link := range []firmware.HubLink{firmware.HubLinkUSB, firmware.HubLinkBLE} {
			fn := firmware.ImageNameForBoard(b, firmware.RoleHubTimer, link)
			raw, _ := s.loadStagedFirmwareBytes(fn)
			entries = append(entries, firmwareImageCatalogEntry{
				Filename:  fn,
				Target:    "timer",
				Board:     string(b),
				BoardName: firmware.BoardDisplayName(b),
				HubLink:   string(link),
				Available: len(raw) > 0,
				SizeBytes: len(raw),
			})
		}
	}
	for _, br := range []struct {
		fn     string
		target string
		name   string
	}{
		{firmware.PoEBridgeImageName, "p4_poe_bridge", "Waveshare ESP32-P4-ETH PoE Bridge"},
		{firmware.S3PoEBridgeImageName, "s3_eth_poe_bridge", "Waveshare ESP32-S3-ETH PoE Bridge"},
	} {
		raw, _ := s.loadStagedFirmwareBytes(br.fn)
		entries = append(entries, firmwareImageCatalogEntry{
			Filename:  br.fn,
			Target:    br.target,
			BoardName: br.name,
			Available: len(raw) > 0,
			SizeBytes: len(raw),
		})
	}
	writeJSONNoStore(w, http.StatusOK, map[string]any{
		"latestFirmwareVersion": domain.LatestFirmwareVersion,
		"nativeUsbSupported":    !s.cfg.DisableUSB,
		"openUiTabs":            s.stream.clientCount(),
		"images":                entries,
	})
}

// handleFirmwareRead serves `POST /v1/firmware:read` by driving the open SlapRF `#/flasher` UI tab.
func (s *Server) handleFirmwareRead(w http.ResponseWriter, r *http.Request) {
	if !s.isAllowedOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	var req struct {
		PortName string `json:"portName,omitempty"`
	}
	_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&req)

	res, err := s.stream.requestUIRPC(r.Context(), "flasher.read", map[string]any{
		"portName": strings.TrimSpace(req.PortName),
	}, 45*time.Second)
	s.writeUIRPCOutcome(w, res, err)
}

// handleFirmwareDetect serves `POST /v1/firmware:detect` by driving the open SlapRF `#/flasher` UI tab.
func (s *Server) handleFirmwareDetect(w http.ResponseWriter, r *http.Request) {
	if !s.isAllowedOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	var req struct {
		PortName string `json:"portName,omitempty"`
	}
	_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&req)

	res, err := s.stream.requestUIRPC(r.Context(), "flasher.detect", map[string]any{
		"portName": strings.TrimSpace(req.PortName),
	}, 45*time.Second)
	s.writeUIRPCOutcome(w, res, err)
}

type firmwareFlashRequest struct {
	Confirm         bool     `json:"confirm"`
	PortName        string   `json:"portName,omitempty"`
	Target          string   `json:"target,omitempty"`      // "auto" | "timer" | "p4_poe_bridge" | "s3_eth_poe_bridge"
	Board           string   `json:"board,omitempty"`       // "auto" | "xiao_c5" | "waveshare_c5_zero" | "waveshare_c5_wifi6_kit" | "waveshare_c5_mini_kit" | "waveshare_c5_pico"
	Role            string   `json:"role,omitempty"`        // "hub" | "spoke"
	HubLink         string   `json:"hubLink,omitempty"`     // "usb" | "ble"
	TimerLabel      string   `json:"timerLabel,omitempty"`  // e.g. "H1", "T1"
	KeepFingerprint *bool    `json:"keepFingerprint,omitempty"`
	Fingerprint     string   `json:"fingerprint,omitempty"`
	AntennaMode     string   `json:"antennaMode,omitempty"` // "onboard" | "ceramic" | "external"
	HubGroup        int      `json:"hubGroup,omitempty"`    // 1..3
	FrequenciesMHz  []uint16 `json:"frequenciesMHz,omitempty"`
}

// handleFirmwareFlash serves `POST /v1/firmware:flash` by driving the open SlapRF `#/flasher` UI tab
// (`esptool-js` over `/v1/ws/slaprf/usb-raw`) with live progress bars visible on screen.
func (s *Server) handleFirmwareFlash(w http.ResponseWriter, r *http.Request) {
	if !s.isAllowedOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	var req firmwareFlashRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req); err != nil {
		writeJSONNoStore(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON body"})
		return
	}
	if !req.Confirm {
		writeJSONNoStore(w, http.StatusBadRequest, map[string]any{
			"error": "flashing overwrites physical board firmware; set confirm=true to proceed",
		})
		return
	}

	res, err := s.stream.requestUIRPC(r.Context(), "flasher.flash", req, 150*time.Second)
	s.writeUIRPCOutcome(w, res, err)
}

// handleFirmwareErase serves `POST /v1/firmware:erase` by driving the open SlapRF `#/flasher` UI tab.
func (s *Server) handleFirmwareErase(w http.ResponseWriter, r *http.Request) {
	if !s.isAllowedOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	var req struct {
		Confirm  bool   `json:"confirm"`
		PortName string `json:"portName,omitempty"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&req); err != nil {
		writeJSONNoStore(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON body"})
		return
	}
	if !req.Confirm {
		writeJSONNoStore(w, http.StatusBadRequest, map[string]any{
			"error": "erasing wipes the entire SPI flash chip; set confirm=true to proceed",
		})
		return
	}

	res, err := s.stream.requestUIRPC(r.Context(), "flasher.erase", map[string]any{
		"portName": strings.TrimSpace(req.PortName),
	}, 150*time.Second)
	s.writeUIRPCOutcome(w, res, err)
}
