package ingest

import (
	"context"
	"errors"
	"fmt"
	"math"
	"strings"
	"sync/atomic"

	"slaprf/internal/domain"
	"slaprf/internal/fpvgate"
	"slaprf/internal/rotorhazard"
	"slaprf/internal/tracker"
)

type pendingFPVGateHeartbeat struct {
	timerID      uint8
	label        string
	hostTimeUs   uint64
	slotRSSI     [domain.MaxPilotSlots]float32
	sampleTimeUs [domain.MaxPilotSlots]uint64
}

type simFPVGateUnitState struct {
	domain.SimFPVGateUnit
	simNowUs          atomic.Uint64
	gate              *fpvgate.SimGate
	client            *fpvgate.Client
	usbNode           *rotorhazard.SimSerialNode
	usbClient         *rotorhazard.SerialClient
	usbSess           *rotorhazard.SerialSession
	sessionAttached   bool
	clockSyncTicks    uint32
	sweepEmitters     []simRHSweepEmitter
	pendingHeartbeats []pendingFPVGateHeartbeat
	pendingCrossings  []pendingRHCrossing
}

// SimFPVGateActionRequest mutates simulated FPVGate timing devices in Simulation Mode.
type SimFPVGateActionRequest struct {
	Action     string `json:"action"` // "toggle-power" | "connect" | "toggle-connect" | "connect-host" | "connect-port" | "disconnect" | "update" | "add" | "delete" | "reset" | "test-pass" | "identify"
	TimerID    uint8  `json:"timerId,omitempty"`
	Label      string `json:"label,omitempty"`
	Transport  string `json:"transport,omitempty"`
	PortName   string `json:"portName,omitempty"`
	BaudRate   int    `json:"baudRate,omitempty"`
	Host       string `json:"host,omitempty"`
	Port       int    `json:"port,omitempty"`
	NodeCount  int    `json:"nodeCount,omitempty"` // 1 (RX5808) or 8 (ESP32-C5)
	MirrorRace *bool  `json:"mirrorRace,omitempty"`
	IdentifyOn *bool  `json:"on,omitempty"`
	NodeIndex  int    `json:"nodeIndex,omitempty"` // 0-based for "test-pass"
}

func normalizeSimFPVGateLabel(label string, timerID uint8) string {
	unitNum := int(timerID) - 1
	if unitNum < 1 {
		unitNum = 1
	}
	clean := strings.TrimSpace(label)
	lower := strings.ToLower(clean)
	if clean == "" || strings.HasPrefix(lower, "fpvgate #") || strings.HasPrefix(lower, "fpvgate (") {
		return fmt.Sprintf("F%d", unitNum)
	}
	if len(lower) >= 3 && strings.HasPrefix(lower, "fg") {
		allDigits := true
		for i := 2; i < len(lower); i++ {
			if lower[i] < '0' || lower[i] > '9' {
				allDigits = false
				break
			}
		}
		if allDigits {
			return "F" + clean[2:]
		}
	}
	return clean
}

func normalizeSimFPVGateNodeCount(n int) int {
	if n == 1 {
		return 1
	}
	return 8
}

func (u *simFPVGateUnitState) isUSB() bool {
	return strings.EqualFold(u.Transport, "usb")
}

func (u *simFPVGateUnitState) isUSBNet() bool {
	return strings.EqualFold(u.Transport, "usbnet")
}

func (u *simFPVGateUnitState) modeTag() string {
	if u.isUSB() {
		return "usb"
	}
	if u.isUSBNet() {
		return "usbnet"
	}
	return "network"
}

func simFPVGateTagForMode(mode domain.TimingHardwareMode) string {
	switch domain.NormalizeTimingHardwareMode(mode) {
	case domain.HardwareModeFPVGateUSB:
		return "usb"
	case domain.HardwareModeFPVGateUSBNet:
		return "usbnet"
	default:
		return "network"
	}
}

func (u *simFPVGateUnitState) initProtocolObjectsLocked() {
	if u.NodeCount != 1 && u.NodeCount != 8 {
		u.NodeCount = 8
	}
	if u.Color == "" {
		u.Color = domain.DefaultGateColors[(int(u.TimerID)-2+len(domain.DefaultGateColors))%len(domain.DefaultGateColors)]
	}

	if u.isUSB() {
		if u.PortName == "" {
			unitNum := int(u.TimerID) - 1
			if unitNum < 1 {
				unitNum = 1
			}
			u.PortName = fmt.Sprintf("SIM-FG-USB%d", unitNum)
		}
		if u.BaudRate <= 0 {
			u.BaudRate = 115200
		}
		if u.APILevel < 21 {
			u.APILevel = int(rotorhazard.DefaultRHSerialAPI)
		}
		if u.Board == "" {
			u.Board = "FPVGateC5MK"
		}
		if u.FirmwareVersion == "" {
			u.FirmwareVersion = fmt.Sprintf("FPVGateC5 1.2 (API %d)", u.APILevel)
		}
		if u.usbNode == nil {
			u.usbNode = rotorhazard.NewSimSerialNode(rotorhazard.SimSerialNodeConfig{
				SeatCount: u.NodeCount,
				APILevel:  uint8(u.APILevel),
				FwVersion: "FPVGateC5 1.2",
				ProcType:  "ESP32-C5",
				NowUs:     u.simNowUs.Load,
			})
		} else {
			u.usbNode.SetSeatCount(u.NodeCount)
		}
		if u.usbClient == nil {
			u.usbClient = rotorhazard.NewSerialClient(rotorhazard.SerialClientConfig{
				PortName:        u.PortName,
				BaudRate:        u.BaudRate,
				NoRxSettleDelay: true,
				BootTimeout:     100,
				ReadTimeout:     50,
				SweepFeed: func(freqs []uint16) {
					if u.usbNode == nil {
						return
					}
					curUs := u.simNowUs.Load()
					for seat := 0; seat < len(freqs) && seat < u.NodeCount; seat++ {
						f := float64(freqs[seat])
						val := 22.0
						if f > 0 {
							for _, em := range u.sweepEmitters {
								df := (f - em.freqMHz) / em.halfWidthMHz
								contrib := em.aboveFloor * math.Exp(-0.5*df*df)
								if 22.0+contrib > val {
									val = 22.0 + contrib
								}
							}
						}
						if val > 248 {
							val = 248
						}
						u.usbNode.FeedSeatRSSI(seat, float32(math.Round(val)), curUs)
					}
				},
				Hooks: rotorhazard.ClientHooks{
					NowUs: u.simNowUs.Load,
					OnHeartbeat: func(ev rotorhazard.ClientHeartbeatEvent) {
						u.SlotRSSI = ev.SlotRSSI
						u.CrossingFlag = ev.CrossingFlag
						var st [domain.MaxPilotSlots]uint64
						u.pendingHeartbeats = append(u.pendingHeartbeats, pendingFPVGateHeartbeat{
							timerID:      u.TimerID,
							label:        u.Label,
							hostTimeUs:   u.simNowUs.Load(),
							slotRSSI:     ev.SlotRSSI,
							sampleTimeUs: st,
						})
					},
					OnPass: func(ev rotorhazard.ClientPassEvent) {
						u.pendingCrossings = append(u.pendingCrossings, pendingRHCrossing{
							timerID:   u.TimerID,
							hwSlotIdx: ev.SlotIndex,
							peakTsUs:  ev.HostTimeUs,
							peakRSSI:  ev.PeakRSSI,
							passNum:   ev.PassingNumber,
						})
					},
				},
			})
		}
		return
	}

	// Network WebSocket + HTTP + SSE (`FPVGateC5MKAIO` 8-pilot C5 or `FPVGateSolo` 1-pilot RX5808)
	radio := fpvgate.FPVGateRadioC5
	if u.NodeCount == 1 {
		radio = 1
	}
	u.Radio = radio
	v1On := fpvgate.ExperimentalV1Enabled()
	defC5Fw := "1.9.0-Multi-Alpha-6"
	defSoloFw := "1.9.0-Solo"
	defAPI := 2
	if v1On {
		defC5Fw = "1.9.1"
		defSoloFw = "1.9.1-Solo"
		defAPI = 3
	}
	if radio == fpvgate.FPVGateRadioC5 {
		u.RawMax = 1023
		if u.Board == "" {
			u.Board = "FPVGateC5MKAIO"
		}
		if u.FirmwareVersion == "" {
			u.FirmwareVersion = defC5Fw
		}
	} else {
		u.RawMax = 0
		if u.Board == "" {
			u.Board = "FPVGateSolo"
		}
		if u.FirmwareVersion == "" {
			u.FirmwareVersion = defSoloFw
		}
	}
	if u.APILevel == 0 {
		u.APILevel = defAPI
	}
	if u.Port <= 0 {
		u.Port = fpvgate.DefaultPort
	}
	if u.Host == "" {
		u.Host = fpvgate.DefaultUSBNetAddress
	}

	if u.gate == nil {
		bootOffset := int64(u.TimerID)*120_000_000 - 80_000_000
		u.gate = fpvgate.NewSimGate(fpvgate.SimGateConfig{
			FirmwareVersion: u.FirmwareVersion,
			Board:           u.Board,
			Radio:           radio,
			BootOffsetUs:    bootOffset,
			NowUs:           u.simNowUs.Load,
		})
	}
	if u.client == nil {
		u.client = fpvgate.NewClient(fpvgate.ClientConfig{
			BaseURL:    fmt.Sprintf("http://%s:%d", u.Host, u.Port),
			MirrorRace: u.MirrorRace,
			Transport:  u.gate.RoundTripper(),
			Hooks: fpvgate.ClientHooks{
				NowUs: u.simNowUs.Load,
				OnHeartbeat: func(ev fpvgate.HeartbeatEvent) {
					u.SlotRSSI = ev.SlotRSSI
					u.CrossingFlag = ev.CrossingFlag
					u.pendingHeartbeats = append(u.pendingHeartbeats, pendingFPVGateHeartbeat{
						timerID:      u.TimerID,
						label:        u.Label,
						hostTimeUs:   ev.HostTimeUs,
						slotRSSI:     ev.SlotRSSI,
						sampleTimeUs: ev.SampleTimeUs,
					})
				},
				OnPass: func(ev fpvgate.PassEvent) {
					u.pendingCrossings = append(u.pendingCrossings, pendingRHCrossing{
						timerID:   u.TimerID,
						hwSlotIdx: ev.SlotIndex,
						peakTsUs:  ev.HostTimeUs,
						peakRSSI:  ev.PeakRSSI,
						passNum:   ev.PassingNumber,
					})
				},
			},
		})
	}
}

func (u *simFPVGateUnitState) syncLinkStateLocked(nowUs uint64) {
	if nowUs == 0 {
		nowUs = 1_000_000
	}
	u.simNowUs.Store(nowUs)
	u.initProtocolObjectsLocked()

	wantAttached := u.PoweredOn && u.Connected
	if u.isUSB() {
		if wantAttached && (!u.sessionAttached || u.usbSess == nil) {
			sess, err := u.usbClient.ConnectPort(context.Background(), rotorhazard.NewSyncLoopbackPort(u.usbNode), u.BaudRate)
			if err == nil {
				u.usbSess = sess
				u.sessionAttached = true
			}
		} else if !wantAttached && u.sessionAttached {
			if u.usbSess != nil {
				_ = u.usbSess.Close()
				u.usbSess = nil
			}
			u.sessionAttached = false
		}
		return
	}

	u.client.SetMirrorRace(u.MirrorRace)
	if wantAttached && !u.sessionAttached {
		_ = u.gate.DrainPendingFrames()
		if err := u.client.ConnectDirect(context.Background()); err == nil {
			u.sessionAttached = true
			u.clockSyncTicks = 0
		}
	} else if !wantAttached && u.sessionAttached {
		u.client.DisconnectDirect()
		_ = u.gate.DrainPendingFrames()
		u.sessionAttached = false
		u.clockSyncTicks = 0
	}
}

func defaultSimFPVGateVersionMeta() (apiLevel, schemaVer int, fw string) {
	if fpvgate.ExperimentalV1Enabled() {
		return 3, 1, "1.9.1"
	}
	return 2, 0, "1.9.0-Multi-Alpha-6"
}

func defaultSimFPVGateUnits() []*simFPVGateUnitState {
	apiLvl, schemaVer, fw := defaultSimFPVGateVersionMeta()
	baseRSSI := [domain.MaxPilotSlots]float32{24, 25, 23, 26, 24, 25, 22, 24}
	units := []*simFPVGateUnitState{
		{
			SimFPVGateUnit: domain.SimFPVGateUnit{
				TimerID:         2,
				Label:           "F1",
				Transport:       "network",
				Host:            "192.168.1.101",
				Port:            fpvgate.DefaultPort,
				NodeCount:       8,
				Radio:           fpvgate.FPVGateRadioC5,
				RawMax:          1023,
				APILevel:        apiLvl,
				SchemaVersion:   schemaVer,
				Board:           "FPVGateC5MKAIO",
				FirmwareVersion: fw,
				MirrorRace:      true,
				Color:           domain.DefaultGateColors[0],
				PoweredOn:       true,
				Connected:       false,
				Online:          false,
				GateArmed:       false,
				SlotRSSI:        baseRSSI,
			},
		},
		{
			SimFPVGateUnit: domain.SimFPVGateUnit{
				TimerID:         3,
				Label:           "F2",
				Transport:       "network",
				Host:            "192.168.1.102",
				Port:            fpvgate.DefaultPort,
				NodeCount:       8,
				Radio:           fpvgate.FPVGateRadioC5,
				RawMax:          1023,
				APILevel:        apiLvl,
				SchemaVersion:   schemaVer,
				Board:           "FPVGateC5MKAIO",
				FirmwareVersion: fw,
				MirrorRace:      false,
				Color:           domain.DefaultGateColors[1],
				PoweredOn:       true,
				Connected:       false,
				Online:          false,
				GateArmed:       false,
				SlotRSSI:        baseRSSI,
			},
		},
	}
	for _, u := range units {
		u.syncLinkStateLocked(1_000_000)
		u.pendingHeartbeats = nil
		u.pendingCrossings = nil
	}
	return units
}

func defaultSimFPVGateUSBNetUnits() []*simFPVGateUnitState {
	apiLvl, schemaVer, fw := defaultSimFPVGateVersionMeta()
	baseRSSI := [domain.MaxPilotSlots]float32{24, 25, 23, 26, 24, 25, 22, 24}
	units := []*simFPVGateUnitState{
		{
			SimFPVGateUnit: domain.SimFPVGateUnit{
				TimerID:         2,
				Label:           "F1",
				Transport:       "usbnet",
				Host:            fpvgate.DefaultUSBNetAddress,
				Port:            fpvgate.DefaultPort,
				NodeCount:       8,
				Radio:           fpvgate.FPVGateRadioC5,
				RawMax:          1023,
				APILevel:        apiLvl,
				SchemaVersion:   schemaVer,
				Board:           "FPVGateC5MKAIO",
				FirmwareVersion: fw,
				MirrorRace:      true,
				Color:           domain.DefaultGateColors[0],
				PoweredOn:       true,
				Connected:       false,
				Online:          false,
				GateArmed:       false,
				SlotRSSI:        baseRSSI,
			},
		},
	}
	for _, u := range units {
		u.syncLinkStateLocked(1_000_000)
		u.pendingHeartbeats = nil
		u.pendingCrossings = nil
	}
	return units
}

func defaultSimFPVGateUSBUnits() []*simFPVGateUnitState {
	baseRSSI := [domain.MaxPilotSlots]float32{24, 25, 23, 26, 24, 25, 22, 24}
	units := []*simFPVGateUnitState{
		{
			SimFPVGateUnit: domain.SimFPVGateUnit{
				TimerID:         2,
				Label:           "F1",
				Transport:       "usb",
				PortName:        "SIM-FG-USB1",
				BaudRate:        115200,
				APILevel:        36,
				NodeCount:       8,
				Board:           "FPVGateC5MK",
				FirmwareVersion: "FPVGateC5 1.2 (API 36)",
				Color:           domain.DefaultGateColors[0],
				PoweredOn:       true,
				Connected:       false,
				Online:          false,
				GateArmed:       false,
				SlotRSSI:        baseRSSI,
			},
		},
		{
			SimFPVGateUnit: domain.SimFPVGateUnit{
				TimerID:         3,
				Label:           "F2",
				Transport:       "usb",
				PortName:        "SIM-FG-USB2",
				BaudRate:        115200,
				APILevel:        36,
				NodeCount:       8,
				Board:           "FPVGateC5MK",
				FirmwareVersion: "FPVGateC5 1.2 (API 36)",
				Color:           domain.DefaultGateColors[1],
				PoweredOn:       true,
				Connected:       false,
				Online:          false,
				GateArmed:       false,
				SlotRSSI:        baseRSSI,
			},
		},
	}
	for _, u := range units {
		u.syncLinkStateLocked(1_000_000)
		u.pendingHeartbeats = nil
		u.pendingCrossings = nil
	}
	return units
}

func defaultSimFPVGateUnitsForMode(mode domain.TimingHardwareMode) []*simFPVGateUnitState {
	switch domain.NormalizeTimingHardwareMode(mode) {
	case domain.HardwareModeFPVGateUSB:
		return defaultSimFPVGateUSBUnits()
	case domain.HardwareModeFPVGateUSBNet:
		return defaultSimFPVGateUSBNetUnits()
	default:
		return defaultSimFPVGateUnits()
	}
}

func (s *TrackSimulator) ensureFPVGateUnitsLocked() {
	if len(s.fpvgateUnits) == 0 {
		s.fpvgateUnits = defaultSimFPVGateUnitsForMode(s.engine.TimingHardwareMode())
	}
}

func (s *TrackSimulator) ensureFPVGateUnitsForModeLocked(mode domain.TimingHardwareMode) {
	wantTag := simFPVGateTagForMode(mode)
	if len(s.fpvgateUnits) == 0 || s.fpvgateUnits[0].modeTag() != wantTag {
		s.fpvgateUnits = defaultSimFPVGateUnitsForMode(mode)
	}
}

func (s *TrackSimulator) snapshotFPVGateUnitsLocked(gateByTimer map[uint8]string) []domain.SimFPVGateUnit {
	s.ensureFPVGateUnitsLocked()
	out := make([]domain.SimFPVGateUnit, len(s.fpvgateUnits))
	for i, u := range s.fpvgateUnits {
		u.initProtocolObjectsLocked()
		cp := u.SimFPVGateUnit
		if u.isUSB() {
			if u.sessionAttached && u.usbClient != nil {
				st := u.usbClient.Snapshot()
				cp.GateArmed = st.GateArmed
				cp.ClockDeltaMs = st.ClockOffsetMs
				cp.HeartbeatsRx = st.HeartbeatsRx
				cp.PassesRx = st.PassesRx
				cp.SlotRSSI = st.SlotRSSI
				cp.CrossingFlag = st.CrossingFlag
				cp.NodeEnterLevels = st.NodeEnterLevels
				cp.NodeExitLevels = st.NodeExitLevels
				cp.NodeFreqsMHz = st.NodeFreqsMHz
				cp.ScanLive = st.ScanLive
				cp.LastScan = st.LastScan
				if st.APILevel > 0 {
					cp.APILevel = st.APILevel
				}
				if st.BaudRate > 0 {
					cp.BaudRate = st.BaudRate
				}
				if st.ServerVersion != "" {
					cp.FirmwareVersion = st.ServerVersion
				}
			} else if u.usbNode != nil {
				cp.NodeFreqsMHz, cp.NodeEnterLevels, cp.NodeExitLevels = u.usbNode.SeatSnapshot()
			}
		} else if u.sessionAttached && u.client != nil {
			st := u.client.Snapshot()
			cp.GateArmed = st.GateArmed
			cp.MirrorRace = st.MirrorRace
			cp.ClockDeltaMs = st.ClockSyncMs
			cp.HeartbeatsRx = st.HeartbeatsRx
			cp.PassesRx = st.PassesRx
			cp.SlotRSSI = st.SlotRSSI
			cp.CrossingFlag = st.CrossingFlag
			cp.NodeEnterLevels = st.NodeEnterLevels
			cp.NodeExitLevels = st.NodeExitLevels
			cp.NodeFreqsMHz = st.NodeFreqsMHz
			cp.FreqErrors = st.FreqErrors
			cp.SchemaVersion = st.SchemaVersion
			cp.WSConnected = st.WSConnected || st.SchemaVersion >= 1
			cp.GateID = st.GateID
			cp.UID = st.UID
			cp.GateName = st.GateName
			cp.SampleHz = st.SampleHz
			cp.Gain = st.Gain
			cp.Capabilities = st.Capabilities
			if st.APILevel > 0 {
				cp.APILevel = st.APILevel
			}
			if st.LastScan != nil && cp.LastScan == nil {
				cp.LastScan = st.LastScan
			}
			if st.FirmwareVersion != "" {
				cp.FirmwareVersion = st.FirmwareVersion
			}
			if st.Board != "" {
				cp.Board = st.Board
			}
			if st.RawMax > 0 {
				cp.RawMax = st.RawMax
			}
		} else if u.gate != nil {
			cp.NodeFreqsMHz, cp.NodeEnterLevels, cp.NodeExitLevels = u.gate.NodeStates()
		}
		cp.Online = cp.PoweredOn && cp.Connected
		cp.AssignedGateName = gateByTimer[cp.TimerID]
		if !cp.PoweredOn {
			cp.SlotRSSI = [domain.MaxPilotSlots]float32{}
			cp.CrossingFlag = [domain.MaxPilotSlots]bool{}
			cp.GateArmed = false
		}
		out[i] = cp
	}
	return out
}

// DiscoverSimFPVGateUnits returns powered-on simulated FPVGate devices.
func (s *TrackSimulator) DiscoverSimFPVGateUnits() []domain.SimFPVGateUnit {
	hwMode := s.engine.TimingHardwareMode()
	_, gates, _, _, _ := s.engine.StateSnapshot()
	gateByTimer := make(map[uint8]string, len(gates))
	for idx, g := range gates {
		if g.AssignedTimerID > 0 {
			gateByTimer[g.AssignedTimerID] = fmt.Sprintf("#%d", idx+1)
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureFPVGateUnitsForModeLocked(hwMode)
	var found []domain.SimFPVGateUnit
	for _, u := range s.fpvgateUnits {
		if !u.PoweredOn {
			continue
		}
		cp := u.SimFPVGateUnit
		cp.AssignedGateName = gateByTimer[cp.TimerID]
		found = append(found, cp)
	}
	return found
}

// ApplyFPVGateAction mutates simulated FPVGate timing devices and syncs the engine's detected list.
func (s *TrackSimulator) ApplyFPVGateAction(req SimFPVGateActionRequest) ([]domain.SimFPVGateUnit, error) {
	act := strings.ToLower(strings.TrimSpace(req.Action))
	nowUs := s.engine.NowUs()
	hwMode := s.engine.TimingHardwareMode()
	normMode := domain.NormalizeTimingHardwareMode(hwMode)
	isUSBMode := normMode == domain.HardwareModeFPVGateUSB
	isUSBNetMode := normMode == domain.HardwareModeFPVGateUSBNet

	s.mu.Lock()
	s.ensureFPVGateUnitsForModeLocked(hwMode)

	findIdx := func(id uint8) int {
		for i := range s.fpvgateUnits {
			if s.fpvgateUnits[i].TimerID == id {
				return i
			}
		}
		return -1
	}

	switch act {
	case "reset":
		s.fpvgateUnits = defaultSimFPVGateUnitsForMode(hwMode)
		unitsCopy := make([]domain.SimFPVGateUnit, len(s.fpvgateUnits))
		for i := range s.fpvgateUnits {
			unitsCopy[i] = s.fpvgateUnits[i].SimFPVGateUnit
		}
		s.mu.Unlock()
		if domain.IsFPVGateMode(hwMode) {
			s.engine.ResetTrackToDefault(true)
			for idx, u := range unitsCopy {
				s.engine.EnsureRHTimerRegistered(u.TimerID, u.Label, idx == 0 && u.Connected && u.PoweredOn)
				s.engine.SetDetectedTimerOnline(u.TimerID, u.PoweredOn && u.Connected)
			}
		}
		return s.Snapshot().FPVGateUnits, nil

	case "toggle-power":
		idx := findIdx(req.TimerID)
		if idx < 0 {
			s.mu.Unlock()
			return nil, tracker.ErrInvalidTimerID
		}
		s.fpvgateUnits[idx].PoweredOn = !s.fpvgateUnits[idx].PoweredOn
		s.fpvgateUnits[idx].syncLinkStateLocked(nowUs)
		u := s.fpvgateUnits[idx].SimFPVGateUnit
		s.mu.Unlock()
		if domain.IsFPVGateMode(hwMode) {
			s.engine.SetDetectedTimerOnline(u.TimerID, u.PoweredOn && u.Connected)
		}
		return s.Snapshot().FPVGateUnits, nil

	case "connect":
		idx := findIdx(req.TimerID)
		if idx < 0 {
			s.mu.Unlock()
			return nil, tracker.ErrInvalidTimerID
		}
		if !s.fpvgateUnits[idx].PoweredOn {
			s.mu.Unlock()
			return nil, fmt.Errorf("simulated FPVGate device #%d is powered off", req.TimerID)
		}
		if req.BaudRate > 0 && s.fpvgateUnits[idx].isUSB() {
			s.fpvgateUnits[idx].BaudRate = req.BaudRate
		}
		if req.MirrorRace != nil {
			s.fpvgateUnits[idx].MirrorRace = *req.MirrorRace
		}
		s.fpvgateUnits[idx].Connected = true
		s.fpvgateUnits[idx].syncLinkStateLocked(nowUs)
		u := s.fpvgateUnits[idx].SimFPVGateUnit
		s.mu.Unlock()
		if domain.IsFPVGateMode(hwMode) {
			s.engine.EnsureRHTimerRegistered(u.TimerID, u.Label, true)
			s.engine.SetDetectedTimerOnline(u.TimerID, u.PoweredOn && u.Connected)
		}
		s.SyncFPVGateNodesNow()
		return s.Snapshot().FPVGateUnits, nil

	case "toggle-connect":
		idx := findIdx(req.TimerID)
		if idx < 0 {
			s.mu.Unlock()
			return nil, tracker.ErrInvalidTimerID
		}
		s.fpvgateUnits[idx].Connected = !s.fpvgateUnits[idx].Connected
		s.fpvgateUnits[idx].syncLinkStateLocked(nowUs)
		u := s.fpvgateUnits[idx].SimFPVGateUnit
		s.mu.Unlock()
		if domain.IsFPVGateMode(hwMode) {
			if u.Connected && u.PoweredOn {
				s.engine.EnsureRHTimerRegistered(u.TimerID, u.Label, true)
			}
			s.engine.SetDetectedTimerOnline(u.TimerID, u.PoweredOn && u.Connected)
		}
		if u.Connected && u.PoweredOn {
			s.SyncFPVGateNodesNow()
		}
		return s.Snapshot().FPVGateUnits, nil

	case "disconnect":
		idx := findIdx(req.TimerID)
		if idx < 0 {
			s.mu.Unlock()
			return nil, tracker.ErrInvalidTimerID
		}
		s.fpvgateUnits[idx].Connected = false
		s.fpvgateUnits[idx].syncLinkStateLocked(nowUs)
		u := s.fpvgateUnits[idx].SimFPVGateUnit
		s.mu.Unlock()
		if domain.IsFPVGateMode(hwMode) {
			s.engine.SetDetectedTimerOnline(u.TimerID, false)
		}
		return s.Snapshot().FPVGateUnits, nil

	case "connect-host":
		host := strings.TrimSpace(req.Host)
		port := req.Port
		if port <= 0 {
			port = fpvgate.DefaultPort
		}
		if host == "" {
			s.mu.Unlock()
			return nil, errors.New("missing FPVGate host")
		}
		matchIdx := -1
		for i := range s.fpvgateUnits {
			if !s.fpvgateUnits[i].isUSB() && strings.EqualFold(s.fpvgateUnits[i].Host, host) && s.fpvgateUnits[i].Port == port {
				matchIdx = i
				break
			}
		}
		if matchIdx < 0 && strings.EqualFold(host, fpvgate.DefaultGateAPAddress) && port == fpvgate.DefaultPort && len(s.fpvgateUnits) > 0 && s.fpvgateUnits[0].modeTag() == "network" && !s.fpvgateUnits[0].Connected {
			matchIdx = 0
			s.fpvgateUnits[0].Host = fpvgate.DefaultGateAPAddress
			s.fpvgateUnits[0].client = nil
			s.fpvgateUnits[0].sessionAttached = false
		}
		if matchIdx < 0 {
			s.mu.Unlock()
			return nil, fmt.Errorf("no simulated FPVGate S3 timer listening at %s:%d", host, port)
		}
		if !s.fpvgateUnits[matchIdx].PoweredOn {
			s.mu.Unlock()
			return nil, fmt.Errorf("FPVGate timer %s (%s:%d) is powered off", s.fpvgateUnits[matchIdx].Label, host, port)
		}
		if req.Label != "" {
			s.fpvgateUnits[matchIdx].Label = normalizeSimFPVGateLabel(req.Label, s.fpvgateUnits[matchIdx].TimerID)
		}
		if req.MirrorRace != nil {
			s.fpvgateUnits[matchIdx].MirrorRace = *req.MirrorRace
		}
		s.fpvgateUnits[matchIdx].Connected = true
		s.fpvgateUnits[matchIdx].syncLinkStateLocked(nowUs)
		u := s.fpvgateUnits[matchIdx].SimFPVGateUnit
		s.mu.Unlock()
		if domain.IsFPVGateMode(hwMode) {
			s.engine.EnsureRHTimerRegistered(u.TimerID, u.Label, true)
			s.engine.SetDetectedTimerOnline(u.TimerID, true)
		}
		s.SyncFPVGateNodesNow()
		return s.Snapshot().FPVGateUnits, nil

	case "connect-port":
		portName := strings.TrimSpace(req.PortName)
		if portName == "" {
			s.mu.Unlock()
			return nil, errors.New("missing FPVGate USB serial port")
		}
		matchIdx := -1
		for i := range s.fpvgateUnits {
			if s.fpvgateUnits[i].isUSB() && strings.EqualFold(s.fpvgateUnits[i].PortName, portName) {
				matchIdx = i
				break
			}
		}
		if matchIdx < 0 {
			s.mu.Unlock()
			return nil, fmt.Errorf("no simulated FPVGate USB device on port %s", portName)
		}
		if !s.fpvgateUnits[matchIdx].PoweredOn {
			s.mu.Unlock()
			return nil, fmt.Errorf("simulated FPVGate USB device %s is powered off", s.fpvgateUnits[matchIdx].Label)
		}
		if req.BaudRate > 0 {
			s.fpvgateUnits[matchIdx].BaudRate = req.BaudRate
		}
		if req.Label != "" {
			s.fpvgateUnits[matchIdx].Label = normalizeSimFPVGateLabel(req.Label, s.fpvgateUnits[matchIdx].TimerID)
		}
		s.fpvgateUnits[matchIdx].Connected = true
		s.fpvgateUnits[matchIdx].syncLinkStateLocked(nowUs)
		u := s.fpvgateUnits[matchIdx].SimFPVGateUnit
		s.mu.Unlock()
		if domain.IsFPVGateMode(hwMode) {
			s.engine.EnsureRHTimerRegistered(u.TimerID, u.Label, true)
			s.engine.SetDetectedTimerOnline(u.TimerID, true)
		}
		s.SyncFPVGateNodesNow()
		return s.Snapshot().FPVGateUnits, nil

	case "update":
		idx := findIdx(req.TimerID)
		if idx < 0 {
			s.mu.Unlock()
			return nil, tracker.ErrInvalidTimerID
		}
		u := s.fpvgateUnits[idx]
		if strings.TrimSpace(req.Label) != "" {
			u.Label = normalizeSimFPVGateLabel(req.Label, u.TimerID)
		}
		if strings.TrimSpace(req.Host) != "" && !u.isUSB() {
			u.Host = strings.TrimSpace(req.Host)
		}
		if req.Port > 0 && !u.isUSB() {
			u.Port = req.Port
		}
		if strings.TrimSpace(req.PortName) != "" && u.isUSB() {
			u.PortName = strings.TrimSpace(req.PortName)
		}
		if req.BaudRate > 0 && u.isUSB() {
			u.BaudRate = req.BaudRate
		}
		if req.NodeCount == 1 || req.NodeCount == 8 {
			if u.NodeCount != req.NodeCount {
				u.NodeCount = req.NodeCount
				u.gate = nil
				u.client = nil
				u.sessionAttached = false
			}
		}
		if req.MirrorRace != nil {
			u.MirrorRace = *req.MirrorRace
		}
		u.syncLinkStateLocked(nowUs)
		snapUnit := u.SimFPVGateUnit
		s.mu.Unlock()
		if domain.IsFPVGateMode(hwMode) {
			s.engine.EnsureRHTimerRegistered(snapUnit.TimerID, snapUnit.Label, false)
			s.engine.SetDetectedTimerOnline(snapUnit.TimerID, snapUnit.PoweredOn && snapUnit.Connected)
		}
		s.SyncFPVGateNodesNow()
		return s.Snapshot().FPVGateUnits, nil

	case "add":
		used := make(map[uint8]bool, len(s.fpvgateUnits))
		for _, u := range s.fpvgateUnits {
			used[u.TimerID] = true
		}
		var nextID uint8
		for candidate := uint8(2); candidate <= 7; candidate++ {
			if !used[candidate] {
				nextID = candidate
				break
			}
		}
		if nextID == 0 {
			s.mu.Unlock()
			return nil, errors.New("maximum of 6 simulated FPVGate timers reached")
		}
		lbl := normalizeSimFPVGateLabel(req.Label, nextID)
		nc := normalizeSimFPVGateNodeCount(req.NodeCount)
		wantUSB := strings.EqualFold(req.Transport, "usb") || (req.Transport == "" && isUSBMode)
		wantUSBNet := !wantUSB && (strings.EqualFold(req.Transport, "usbnet") || (req.Transport == "" && isUSBNetMode))
		unitNum := int(nextID) - 1
		var nu *simFPVGateUnitState
		if wantUSB {
			pName := strings.TrimSpace(req.PortName)
			if pName == "" {
				pName = fmt.Sprintf("SIM-FG-USB%d", unitNum)
			}
			baud := req.BaudRate
			if baud <= 0 {
				baud = 115200
			}
			nu = &simFPVGateUnitState{
				SimFPVGateUnit: domain.SimFPVGateUnit{
					TimerID:         nextID,
					Label:           lbl,
					Transport:       "usb",
					PortName:        pName,
					BaudRate:        baud,
					APILevel:        36,
					NodeCount:       8,
					Board:           "FPVGateC5MK",
					FirmwareVersion: "FPVGateC5 1.2 (API 36)",
					Color:           domain.DefaultGateColors[int(nextID-2)%len(domain.DefaultGateColors)],
					PoweredOn:       true,
					Connected:       true,
					Online:          true,
					GateArmed:       true,
					SlotRSSI:        [domain.MaxPilotSlots]float32{24, 24, 24, 24, 24, 24, 24, 24},
				},
			}
		} else {
			host := strings.TrimSpace(req.Host)
			transport := "network"
			if wantUSBNet {
				transport = "usbnet"
				if host == "" {
					host = fmt.Sprintf("192.168.%d.1", 6+unitNum)
				}
			} else if host == "" {
				host = fmt.Sprintf("192.168.1.%d", 100+unitNum)
			}
			port := req.Port
			if port <= 0 {
				port = fpvgate.DefaultPort
			}
			mirror := false
			if req.MirrorRace != nil {
				mirror = *req.MirrorRace
			}
			nu = &simFPVGateUnitState{
				SimFPVGateUnit: domain.SimFPVGateUnit{
					TimerID:    nextID,
					Label:      lbl,
					Transport:  transport,
					Host:       host,
					Port:       port,
					NodeCount:  nc,
					MirrorRace: mirror,
					Color:      domain.DefaultGateColors[int(nextID-2)%len(domain.DefaultGateColors)],
					PoweredOn:  true,
					Connected:  true,
					Online:     true,
					GateArmed:  true,
					SlotRSSI:   [domain.MaxPilotSlots]float32{24, 24, 24, 24, 24, 24, 24, 24},
				},
			}
		}
		nu.syncLinkStateLocked(nowUs)
		nu.pendingHeartbeats = nil
		nu.pendingCrossings = nil
		s.fpvgateUnits = append(s.fpvgateUnits, nu)
		s.mu.Unlock()
		if domain.IsFPVGateMode(hwMode) {
			s.engine.EnsureRHTimerRegistered(nextID, lbl, true)
			s.engine.SetDetectedTimerOnline(nextID, true)
		}
		s.SyncFPVGateNodesNow()
		return s.Snapshot().FPVGateUnits, nil

	case "delete":
		idx := findIdx(req.TimerID)
		if idx < 0 {
			s.mu.Unlock()
			return nil, tracker.ErrInvalidTimerID
		}
		delID := s.fpvgateUnits[idx].TimerID
		if s.fpvgateUnits[idx].usbSess != nil {
			_ = s.fpvgateUnits[idx].usbSess.Close()
		}
		s.fpvgateUnits = append(s.fpvgateUnits[:idx], s.fpvgateUnits[idx+1:]...)
		s.mu.Unlock()
		if domain.IsFPVGateMode(hwMode) {
			_ = s.engine.DeleteDetectedTimer(delID)
		}
		return s.Snapshot().FPVGateUnits, nil

	case "test-pass":
		idx := findIdx(req.TimerID)
		if idx < 0 {
			s.mu.Unlock()
			return nil, tracker.ErrInvalidTimerID
		}
		u := s.fpvgateUnits[idx]
		if !u.PoweredOn || !u.Connected {
			s.mu.Unlock()
			return nil, fmt.Errorf("simulated FPVGate timer %s is not connected", u.Label)
		}
		u.syncLinkStateLocked(nowUs)
		nodeIdx := req.NodeIndex
		if nodeIdx < 0 {
			nodeIdx = 0
		}
		var crossings []pendingRHCrossing
		if u.isUSB() {
			if nodeIdx >= u.NodeCount {
				s.mu.Unlock()
				return nil, fmt.Errorf("invalid node index %d", nodeIdx)
			}
			u.usbNode.FeedSeatRSSI(nodeIdx, 200, nowUs)
			u.usbNode.FeedSeatRSSI(nodeIdx, 30, nowUs+350_000)
			if u.usbSess != nil {
				_ = u.usbSess.Step(context.Background(), false)
			}
		} else {
			if err := u.client.TriggerTestPass(context.Background(), nodeIdx); err != nil {
				s.mu.Unlock()
				return nil, err
			}
			for _, f := range u.gate.DrainPendingFrames() {
				u.client.FeedSSEEvent(f.Event, f.Data)
			}
		}
		if len(u.pendingCrossings) > 0 {
			crossings = append(crossings, u.pendingCrossings...)
			u.pendingCrossings = u.pendingCrossings[:0]
		}
		s.mu.Unlock()
		for _, cr := range crossings {
			s.engine.InjectExternalRHCrossing(cr.timerID, cr.hwSlotIdx, cr.peakTsUs, cr.peakRSSI, cr.passNum)
		}
		return s.Snapshot().FPVGateUnits, nil

	case "identify":
		idx := findIdx(req.TimerID)
		if idx < 0 {
			s.mu.Unlock()
			return nil, tracker.ErrInvalidTimerID
		}
		u := s.fpvgateUnits[idx]
		if !u.PoweredOn || !u.Connected {
			s.mu.Unlock()
			return nil, fmt.Errorf("simulated FPVGate timer %s is not connected", u.Label)
		}
		on := true
		if req.IdentifyOn != nil {
			on = *req.IdentifyOn
		}
		u.Identifying = on
		s.mu.Unlock()
		return s.Snapshot().FPVGateUnits, nil

	default:
		s.mu.Unlock()
		return nil, fmt.Errorf("unknown FPVGate sim action %q", req.Action)
	}
}

// SyncFPVGateNodesNow immediately pushes ActiveRHNodeSpecs into all connected simulated FPVGate units.
func (s *TrackSimulator) SyncFPVGateNodesNow() {
	hwMode := s.engine.TimingHardwareMode()
	if !domain.IsFPVGateMode(hwMode) {
		return
	}
	nowUs := s.engine.NowUs()
	isArmed := s.engine.IsRaceArmed()

	s.mu.Lock()
	s.ensureFPVGateUnitsForModeLocked(hwMode)
	timerIDs := make([]uint8, 0, len(s.fpvgateUnits))
	for _, u := range s.fpvgateUnits {
		timerIDs = append(timerIDs, u.TimerID)
	}
	s.mu.Unlock()

	specsByTimer := make(map[uint8][domain.MaxPilotSlots]tracker.RHNodeHardwareSpec, len(timerIDs))
	for _, tid := range timerIDs {
		specsByTimer[tid] = s.engine.ActiveRHNodeSpecs(tid)
	}

	var heartbeats []pendingFPVGateHeartbeat

	s.mu.Lock()
	for _, u := range s.fpvgateUnits {
		if !u.PoweredOn || !u.Connected {
			continue
		}
		u.syncLinkStateLocked(nowUs)
		if u.isUSB() {
			var cfg [domain.MaxPilotSlots]rotorhazard.NodeConfig
			if specs, ok := specsByTimer[u.TimerID]; ok {
				for i := 0; i < domain.MaxPilotSlots; i++ {
					cfg[i] = rotorhazard.NodeConfig{
						Enabled:      specs[i].Enabled && i < u.NodeCount,
						Band:         specs[i].Band,
						Channel:      specs[i].Channel,
						FrequencyMHz: specs[i].FrequencyMHz,
						EnterAtLevel: specs[i].EnterAtLevel,
						ExitAtLevel:  specs[i].ExitAtLevel,
					}
				}
			}
			u.usbClient.SyncNodesAndArm(cfg, isArmed)
			for ch := 0; ch < u.NodeCount && ch < domain.MaxPilotSlots; ch++ {
				val := u.SlotRSSI[ch]
				if val <= 0 {
					val = 24
				}
				u.usbNode.FeedSeatRSSI(ch, val, nowUs)
			}
			if u.usbSess != nil {
				_ = u.usbSess.Step(context.Background(), true)
			}
		} else {
			var cfg [domain.MaxPilotSlots]fpvgate.NodeConfig
			if specs, ok := specsByTimer[u.TimerID]; ok {
				for i := 0; i < domain.MaxPilotSlots; i++ {
					cfg[i] = fpvgate.NodeConfig{
						Enabled:      specs[i].Enabled && i < u.NodeCount,
						Band:         specs[i].Band,
						Channel:      specs[i].Channel,
						FrequencyMHz: specs[i].FrequencyMHz,
						EnterAtLevel: specs[i].EnterAtLevel,
						ExitAtLevel:  specs[i].ExitAtLevel,
						Name:         specs[i].Name,
						Phonetic:     specs[i].Phonetic,
						Color:        specs[i].Color,
					}
				}
			}
			u.client.SyncNodesAndArm(cfg, isArmed)
			u.client.SyncDirect(context.Background())
			var raw1023 [domain.MaxPilotSlots]uint16
			for ch := 0; ch < u.NodeCount && ch < domain.MaxPilotSlots; ch++ {
				val := u.SlotRSSI[ch]
				if val <= 0 {
					val = 24
				}
				raw1023[ch] = uint16(val * 4)
			}
			u.gate.StepPhysics(raw1023, true)
			for _, f := range u.gate.DrainPendingFrames() {
				u.client.FeedSSEEvent(f.Event, f.Data)
			}
		}
		if len(u.pendingHeartbeats) > 0 {
			heartbeats = append(heartbeats, u.pendingHeartbeats...)
			u.pendingHeartbeats = u.pendingHeartbeats[:0]
		}
		u.pendingCrossings = u.pendingCrossings[:0]
	}
	s.mu.Unlock()

	for _, hb := range heartbeats {
		s.engine.IngestExternalNode255Heartbeat(hb.timerID, hb.label, hb.slotRSSI, hb.hostTimeUs, &hb.sampleTimeUs)
	}
}

func (s *TrackSimulator) stepFPVGateLocked(
	nowUs uint64,
	pilots []domain.PilotSlot,
	gates []domain.TrackGate,
	sectorLen float64,
	specsByTimer map[uint8][domain.MaxPilotSlots]tracker.RHNodeHardwareSpec,
	isArmed bool,
) ([]pendingFPVGateHeartbeat, []pendingRHCrossing) {
	s.ensureFPVGateUnitsLocked()

	_, slotToPilot := tracker.ComputeActivePilotChannels(pilots)
	gateIdxByTimer := make(map[uint8]int, len(gates))
	for idx := range gates {
		tid := gates[idx].AssignedTimerID
		if tid > 0 {
			gateIdxByTimer[tid] = idx
		}
	}

	var heartbeats []pendingFPVGateHeartbeat
	var crossings []pendingRHCrossing
	// Simulator ticks at 50 Hz (20 ms); emit SSE `rhRssi` on 2 out of every 5 ticks (~20 Hz / 50 ms).
	rssiTick := s.seqCounter%5 == 0 || s.seqCounter%5 == 2
	emitHeartbeat := !s.prewarming && rssiTick

	for _, u := range s.fpvgateUnits {
		if !u.PoweredOn || !u.Connected {
			u.syncLinkStateLocked(nowUs)
			continue
		}
		u.syncLinkStateLocked(nowUs)

		gatePosMeters := 0.0
		if gIdx, ok := gateIdxByTimer[u.TimerID]; ok {
			gatePosMeters = float64(gIdx) * sectorLen
		}

		// Compute 10-bit (0..1023) RF power for each slot at 50 Hz
		var raw1023 [domain.MaxPilotSlots]uint16
		var nodeRSSI255 [domain.MaxPilotSlots]float32
		for ch := 0; ch < domain.MaxPilotSlots; ch++ {
			noise := (s.rng.Float64() - 0.5) * 12.0
			rawVal := 96.0 + noise // ~24.0 in 0..255 scale
			pIdx := slotToPilot[ch]

			if ch < u.NodeCount && pIdx >= 0 && pIdx < len(pilots) && pIdx < len(s.pilotStates) {
				p := pilots[pIdx]
				ps := s.pilotStates[pIdx]
				vtxOn := p.Enabled && p.Channel > 0 &&
					(ps.status == domain.SimStatusFlying ||
						ps.status == domain.SimStatusAvoiding ||
						ps.status == domain.SimStatusCrashedVtxOn ||
						ps.status == domain.SimStatusTurtleRecovery)

				if vtxOn {
					dx := math.Abs(ps.trackPosMeters - gatePosMeters)
					if dx > s.trackLengthMeters/2.0 {
						dx = s.trackLengthMeters - dx
					}
					alt := ps.altitudeMeters
					if alt < 0.8 {
						alt = 0.8
					}
					dist3D := math.Sqrt(dx*dx + alt*alt)
					multipathRipple := math.Sin(dx*2.7)*1.8 + math.Cos(dx*1.3)*1.2
					sigDbm := -24.5 - 23.5*math.Log10(dist3D) + multipathRipple
					aboveFloor := (sigDbm + 92.0) * 11.52 // 2.88 * 4 for 10-bit 0..1023 scale
					if aboveFloor > 0 {
						rawVal = 96.0 + aboveFloor + noise
					}
				}
			}

			if rawVal < 56 {
				rawVal = 56
			} else if rawVal > 996 {
				rawVal = 996
			}
			r10 := uint16(math.Round(rawVal))
			raw1023[ch] = r10
			nodeRSSI255[ch] = float32(r10 / 4)
		}

		if u.isUSB() {
			if specs, ok := specsByTimer[u.TimerID]; ok {
				var cfg [domain.MaxPilotSlots]rotorhazard.NodeConfig
				for i := 0; i < domain.MaxPilotSlots; i++ {
					cfg[i] = rotorhazard.NodeConfig{
						Enabled:      specs[i].Enabled && i < u.NodeCount,
						Band:         specs[i].Band,
						Channel:      specs[i].Channel,
						FrequencyMHz: specs[i].FrequencyMHz,
						EnterAtLevel: specs[i].EnterAtLevel,
						ExitAtLevel:  specs[i].ExitAtLevel,
					}
				}
				u.usbClient.SyncNodesAndArm(cfg, isArmed)
			}
			u.sweepEmitters = s.buildRHUSBSweepEmittersLocked(pilots, gatePosMeters)
			if u.usbClient.IsScanLive() {
				scanTick := !s.prewarming && s.seqCounter%10 == 0
				if scanTick && u.usbSess != nil {
					_ = u.usbSess.Step(context.Background(), false)
				}
			} else {
				for ch := 0; ch < u.NodeCount && ch < domain.MaxPilotSlots; ch++ {
					u.usbNode.FeedSeatRSSI(ch, nodeRSSI255[ch], nowUs)
				}
				pollTick := s.seqCounter%2 == 0 // ~25 Hz USB serial polling
				if pollTick && u.usbSess != nil {
					_ = u.usbSess.Step(context.Background(), !s.prewarming && pollTick)
				}
			}
		} else {
			if specs, ok := specsByTimer[u.TimerID]; ok {
				var cfg [domain.MaxPilotSlots]fpvgate.NodeConfig
				for i := 0; i < domain.MaxPilotSlots; i++ {
					cfg[i] = fpvgate.NodeConfig{
						Enabled:      specs[i].Enabled && i < u.NodeCount,
						Band:         specs[i].Band,
						Channel:      specs[i].Channel,
						FrequencyMHz: specs[i].FrequencyMHz,
						EnterAtLevel: specs[i].EnterAtLevel,
						ExitAtLevel:  specs[i].ExitAtLevel,
						Name:         specs[i].Name,
						Phonetic:     specs[i].Phonetic,
						Color:        specs[i].Color,
					}
				}
				u.client.SyncNodesAndArm(cfg, isArmed)
				u.client.SyncDirect(context.Background())
			}
			if u.ScanLive && u.gate != nil {
				scanTick := !s.prewarming && s.seqCounter%15 == 0
				if scanTick {
					emList := s.buildRHUSBSweepEmittersLocked(pilots, gatePosMeters)
					u.gate.SetSweepEmitter(func(freqMHz uint16) uint8 {
						val := 22.0
						f := float64(freqMHz)
						for _, em := range emList {
							df := (f - em.freqMHz) / em.halfWidthMHz
							contrib := em.aboveFloor * math.Exp(-0.5*df*df)
							if 22.0+contrib > val {
								val = 22.0 + contrib
							}
						}
						if val > 248 {
							val = 248
						}
						return uint8(math.Round(val))
					})
					start := 5180
					stop := 5917
					step := 5
					if u.LastScan != nil && u.LastScan.Step > 0 {
						start = u.LastScan.Start
						stop = u.LastScan.Stop
						step = u.LastScan.Step
					}
					if pass, err := u.gate.SynthesizeScanPass(start, stop, step, true); err == nil {
						if u.LastScan != nil {
							pass.Seq = u.LastScan.Seq + 1
						}
						u.LastScan = &pass
					}
				}
			} else {
				u.clockSyncTicks++
				// Poll clock every 250 ticks (5.0 s at 50 Hz) so the 15 s firmware keepalive never expires!
				if u.clockSyncTicks == 1 || u.clockSyncTicks%250 == 0 {
					_ = u.client.PollClockDirect(context.Background())
				}
				u.gate.StepPhysics(raw1023, emitHeartbeat)
				for _, f := range u.gate.DrainPendingFrames() {
					u.client.FeedSSEEvent(f.Event, f.Data)
				}
			}
		}

		if len(u.pendingHeartbeats) > 0 {
			heartbeats = append(heartbeats, u.pendingHeartbeats...)
			u.pendingHeartbeats = u.pendingHeartbeats[:0]
		}
		if isArmed && len(u.pendingCrossings) > 0 {
			crossings = append(crossings, u.pendingCrossings...)
		}
		u.pendingCrossings = u.pendingCrossings[:0]
	}

	return heartbeats, crossings
}

func (s *TrackSimulator) findConnectedFPVGateScanUnitLocked(timerID uint8) (*simFPVGateUnitState, error) {
	s.ensureFPVGateUnitsForModeLocked(s.engine.TimingHardwareMode())
	if timerID > 0 {
		for _, u := range s.fpvgateUnits {
			if u.TimerID == timerID {
				if !u.PoweredOn || !u.Connected {
					return nil, fmt.Errorf("simulated FPVGate device %s is offline", u.Label)
				}
				return u, nil
			}
		}
	}
	for _, u := range s.fpvgateUnits {
		if u.PoweredOn && u.Connected {
			return u, nil
		}
	}
	return nil, errors.New("no connected simulated FPVGate device")
}

// RunFPVGateUSBScanOnce performs one synchronous 0..255 RSSI spectrum sweep on a simulated FPVGate USB or v1.9.1 C5 network device.
func (s *TrackSimulator) RunFPVGateUSBScanOnce(timerID uint8, startMHz, stopMHz, stepMHz int) (domain.RHScanPass, error) {
	pilots, gates, _, _, _ := s.engine.StateSnapshot()
	nowUs := s.engine.NowUs()
	isArmed := s.engine.IsRaceArmed()

	s.mu.Lock()
	u, err := s.findConnectedFPVGateScanUnitLocked(timerID)
	if err != nil {
		s.mu.Unlock()
		return domain.RHScanPass{}, err
	}
	targetTid := u.TimerID
	s.mu.Unlock()

	specs := s.engine.ActiveRHNodeSpecs(targetTid)

	s.mu.Lock()
	defer s.mu.Unlock()
	u, err = s.findConnectedFPVGateScanUnitLocked(targetTid)
	if err != nil {
		return domain.RHScanPass{}, err
	}
	u.syncLinkStateLocked(nowUs)

	gatePosMeters := 0.0
	if len(gates) > 0 && s.trackLengthMeters > 0 {
		sectorLen := s.trackLengthMeters / float64(len(gates))
		for idx := range gates {
			if gates[idx].AssignedTimerID == u.TimerID {
				gatePosMeters = float64(idx) * sectorLen
				break
			}
		}
	}
	emList := s.buildRHUSBSweepEmittersLocked(pilots, gatePosMeters)

	if !u.isUSB() {
		if u.gate == nil {
			return domain.RHScanPass{}, errors.New("simulated FPVGate timer is not initialized")
		}
		u.gate.SetSweepEmitter(func(freqMHz uint16) uint8 {
			val := 22.0
			f := float64(freqMHz)
			for _, em := range emList {
				df := (f - em.freqMHz) / em.halfWidthMHz
				contrib := em.aboveFloor * math.Exp(-0.5*df*df)
				if 22.0+contrib > val {
					val = 22.0 + contrib
				}
			}
			if val > 248 {
				val = 248
			}
			return uint8(math.Round(val))
		})
		pass, sErr := u.gate.SynthesizeScanPass(startMHz, stopMHz, stepMHz, false)
		if sErr != nil {
			return domain.RHScanPass{}, sErr
		}
		if u.LastScan != nil {
			pass.Seq = u.LastScan.Seq + 1
		}
		u.LastScan = &pass
		return pass, nil
	}

	if u.usbSess == nil {
		return domain.RHScanPass{}, errors.New("simulated FPVGate USB serial session is not attached")
	}

	var cfg [domain.MaxPilotSlots]rotorhazard.NodeConfig
	for i := 0; i < domain.MaxPilotSlots; i++ {
		cfg[i] = rotorhazard.NodeConfig{
			Enabled:      specs[i].Enabled && i < u.NodeCount,
			Band:         specs[i].Band,
			Channel:      specs[i].Channel,
			FrequencyMHz: specs[i].FrequencyMHz,
			EnterAtLevel: specs[i].EnterAtLevel,
			ExitAtLevel:  specs[i].ExitAtLevel,
		}
	}
	u.usbClient.SyncNodesAndArm(cfg, isArmed)
	u.sweepEmitters = emList

	resCh := make(chan struct {
		pass domain.RHScanPass
		err  error
	}, 1)
	go func(cl *rotorhazard.SerialClient) {
		p, e := cl.RunScanOnce(context.Background(), startMHz, stopMHz, stepMHz)
		resCh <- struct {
			pass domain.RHScanPass
			err  error
		}{pass: p, err: e}
	}(u.usbClient)

	for i := 0; i < 8 && len(resCh) == 0; i++ {
		_ = u.usbSess.Step(context.Background(), false)
	}
	res := <-resCh
	return res.pass, res.err
}

// SetFPVGateUSBScanLive toggles continuous background spectrum scanning on a simulated FPVGate USB or v1.9.1 C5 network device.
func (s *TrackSimulator) SetFPVGateUSBScanLive(timerID uint8, active bool, startMHz, stopMHz, stepMHz int) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !active && timerID == 0 {
		for _, u := range s.fpvgateUnits {
			u.ScanLive = false
			if u.isUSB() && u.usbClient != nil {
				u.usbClient.SetScanLive(false, startMHz, stopMHz, stepMHz)
			}
		}
		return nil
	}
	u, err := s.findConnectedFPVGateScanUnitLocked(timerID)
	if err != nil {
		if !active {
			return nil
		}
		return err
	}
	if !u.isUSB() {
		if active && u.NodeCount <= 1 {
			return errors.New("spectrum scan requires an 8-node ESP32-C5 FPVGate receiver")
		}
		u.ScanLive = active
		if active && u.gate != nil {
			pilots, gates, _, _, _ := s.engine.StateSnapshot()
			gatePosMeters := 0.0
			if len(gates) > 0 && s.trackLengthMeters > 0 {
				sectorLen := s.trackLengthMeters / float64(len(gates))
				for idx := range gates {
					if gates[idx].AssignedTimerID == u.TimerID {
						gatePosMeters = float64(idx) * sectorLen
						break
					}
				}
			}
			emList := s.buildRHUSBSweepEmittersLocked(pilots, gatePosMeters)
			u.gate.SetSweepEmitter(func(freqMHz uint16) uint8 {
				val := 22.0
				f := float64(freqMHz)
				for _, em := range emList {
					df := (f - em.freqMHz) / em.halfWidthMHz
					contrib := em.aboveFloor * math.Exp(-0.5*df*df)
					if 22.0+contrib > val {
						val = 22.0 + contrib
					}
				}
				if val > 248 {
					val = 248
				}
				return uint8(math.Round(val))
			})
			if pass, sErr := u.gate.SynthesizeScanPass(startMHz, stopMHz, stepMHz, true); sErr == nil {
				if u.LastScan != nil {
					pass.Seq = u.LastScan.Seq + 1
				}
				u.LastScan = &pass
			}
		}
		return nil
	}
	u.usbClient.SetScanLive(active, startMHz, stopMHz, stepMHz)
	if active && u.usbSess != nil {
		pilots, gates, _, _, _ := s.engine.StateSnapshot()
		gatePosMeters := 0.0
		if len(gates) > 0 && s.trackLengthMeters > 0 {
			sectorLen := s.trackLengthMeters / float64(len(gates))
			for idx := range gates {
				if gates[idx].AssignedTimerID == u.TimerID {
					gatePosMeters = float64(idx) * sectorLen
					break
				}
			}
		}
		u.sweepEmitters = s.buildRHUSBSweepEmittersLocked(pilots, gatePosMeters)
		_ = u.usbSess.Step(context.Background(), false)
	}
	return nil
}
