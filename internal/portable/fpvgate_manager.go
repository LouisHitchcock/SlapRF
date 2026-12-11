package portable

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"slaprf/internal/domain"
	"slaprf/internal/firmware"
	"slaprf/internal/fpvgate"
	"slaprf/internal/rotorhazard"
	rhusb "slaprf/internal/rotorhazard/usb"
	"slaprf/internal/storage"
	"slaprf/internal/tracker"
)

const (
	kvFPVGateTargetsKey       = "hw.fpvgate_targets"
	kvFPVGateUSBNetTargetsKey = "hw.fpvgate_usbnet_targets"
	kvFPVGateUSBTargetsKey    = "hw.fpvgate_usb_targets"
)

// SavedFPVGateTarget persists an FPVGate connection target (S3 HTTP/SSE, S3 USB Networking, or C5MK USB Serial) in `BoltStore`.
type SavedFPVGateTarget struct {
	TimerID    uint8  `json:"timerId"`
	Label      string `json:"label"`
	Transport  string `json:"transport,omitempty"` // "http" | "usbnet" | "usb"
	PortName   string `json:"portName,omitempty"`  // For "usb"
	BaudRate   int    `json:"baudRate,omitempty"`  // For "usb" (0 = auto 115200/921600)
	Host       string `json:"host,omitempty"`      // For "http" / "usbnet"
	Port       int    `json:"port,omitempty"`      // For "http" / "usbnet" (default 80)
	MirrorRace *bool  `json:"mirrorRace,omitempty"`
}

// FPVGateDiagSnapshot matches `FPVGateClientDiagSnapshot` in `web/src/services/fpvgate_hardware_link.ts`.
type FPVGateDiagSnapshot struct {
	TimerID         uint8                         `json:"timerId"`
	Label           string                        `json:"label"`
	Transport       string                        `json:"transport"` // "http" | "usbnet" | "usb"
	Endpoint        string                        `json:"endpoint"`
	Host            string                        `json:"host,omitempty"`
	Port            int                           `json:"port,omitempty"`
	PortName        string                        `json:"portName,omitempty"`
	BaudRate        int                           `json:"baudRate,omitempty"`
	APILevel        int                           `json:"apiLevel,omitempty"`
	SchemaVersion   int                           `json:"schemaVersion,omitempty"`
	WSConnected     bool                          `json:"wsConnected,omitempty"`
	GateID          string                        `json:"gateId,omitempty"`
	UID             string                        `json:"uid,omitempty"`
	GateName        string                        `json:"gateName,omitempty"`
	BootID          int64                         `json:"bootId,omitempty"`
	SampleHz        int                           `json:"sampleHz,omitempty"`
	Gain            int                           `json:"gain,omitempty"`
	Capabilities    []string                      `json:"capabilities,omitempty"`
	Identifying     bool                          `json:"identifying,omitempty"`
	Connected       bool                          `json:"connected"`
	FirmwareVersion string                        `json:"firmwareVersion"`
	Board           string                        `json:"board,omitempty"`
	Radio           int                           `json:"radio,omitempty"`
	RawMax          int                           `json:"rawMax,omitempty"`
	NodeCount       int                           `json:"nodeCount"`
	GateArmed       bool                          `json:"gateArmed"`
	MirrorRace      bool                          `json:"mirrorRace"`
	ClockSynced     bool                          `json:"clockSynced"`
	ClockSyncMs     float64                       `json:"clockSyncMs"`
	HeartbeatsRx    uint64                        `json:"heartbeatsRx"`
	PassesRx        uint64                        `json:"passesRx"`
	SlotRSSI        [domain.MaxPilotSlots]float32 `json:"slotRssi"`
	CrossingFlag    [domain.MaxPilotSlots]bool    `json:"crossingFlag"`
	NodeEnterLevels [domain.MaxPilotSlots]uint8   `json:"nodeEnterLevels"`
	NodeExitLevels  [domain.MaxPilotSlots]uint8   `json:"nodeExitLevels"`
	NodeFreqsMHz    [domain.MaxPilotSlots]uint16  `json:"nodeFreqsMhz"`
	FreqErrors      [domain.MaxPilotSlots]string  `json:"freqErrors,omitempty"`
	LastError       string                        `json:"lastError,omitempty"`
	ScanLive        bool                          `json:"scanLive,omitempty"`
	LastScan        *domain.RHScanPass            `json:"lastScan,omitempty"`
}

type fpvgateManagedSession struct {
	target    SavedFPVGateTarget
	endpoint  string
	client    *fpvgate.Client
	usbClient *rotorhazard.SerialClient
	cancel    context.CancelFunc
	mu        sync.Mutex
	connected bool
	lastErr   string
}

func (s *fpvgateManagedSession) isUSB() bool {
	return strings.EqualFold(s.target.Transport, "usb")
}

func (s *fpvgateManagedSession) isUSBNet() bool {
	return strings.EqualFold(s.target.Transport, "usbnet")
}

func (s *fpvgateManagedSession) modeForSession() domain.TimingHardwareMode {
	if s.isUSB() {
		return domain.HardwareModeFPVGateUSB
	}
	if s.isUSBNet() {
		return domain.HardwareModeFPVGateUSBNet
	}
	return domain.HardwareModeFPVGate
}

type fpvgateManager struct {
	engine    *tracker.Engine
	store     *storage.BoltStore
	openPort  firmware.SerialOpener
	transport http.RoundTripper // Optional custom RoundTripper for unit tests
	logf      func(string, ...any)
	onDirty   func()

	mu         sync.RWMutex
	sessions   map[uint8]*fpvgateManagedSession
	simMode    bool
	activeMode domain.TimingHardwareMode
	stopCh     chan struct{}
	stopOnce   sync.Once
}

func newFPVGateManager(
	engine *tracker.Engine,
	store *storage.BoltStore,
	openPort firmware.SerialOpener,
	logf func(string, ...any),
	onDirty func(),
) *fpvgateManager {
	if openPort == nil {
		openPort = rhusb.DefaultOpener()
	}
	m := &fpvgateManager{
		engine:   engine,
		store:    store,
		openPort: openPort,
		logf:     logf,
		onDirty:  onDirty,
		sessions: make(map[uint8]*fpvgateManagedSession),
		stopCh:   make(chan struct{}),
	}
	engine.Subscribe(&rhEngineSub{onSync: m.SyncAll})
	return m
}

func (m *fpvgateManager) closeAllSessionsWithoutPersist() {
	m.mu.Lock()
	list := make([]*fpvgateManagedSession, 0, len(m.sessions))
	for _, s := range m.sessions {
		list = append(list, s)
	}
	m.sessions = make(map[uint8]*fpvgateManagedSession)
	m.mu.Unlock()

	for _, s := range list {
		s.cancel()
		m.engine.SetDetectedTimerOnline(s.target.TimerID, false)
	}
}

func (m *fpvgateManager) close() {
	m.stopOnce.Do(func() {
		close(m.stopCh)
	})
	m.closeAllSessionsWithoutPersist()
}

func (m *fpvgateManager) RestorePersistedTargets(simRunning bool) {
	m.reconcile(simRunning, true)
}

func (m *fpvgateManager) Reconcile(simRunning bool) {
	m.reconcile(simRunning, false)
}

func (m *fpvgateManager) reconcile(simRunning bool, restoreSaved bool) {
	hwMode := domain.NormalizeTimingHardwareMode(m.engine.TimingHardwareMode())
	wantActive := !simRunning && domain.IsFPVGateMode(hwMode)

	m.mu.Lock()
	prevSim := m.simMode
	prevMode := m.activeMode
	m.simMode = simRunning
	if !wantActive {
		m.activeMode = ""
		m.mu.Unlock()
		if prevMode != "" || (!prevSim && simRunning) {
			m.closeAllSessionsWithoutPersist()
		}
		return
	}
	if prevMode == hwMode && !prevSim {
		m.mu.Unlock()
		return
	}
	m.activeMode = hwMode
	m.mu.Unlock()

	m.closeAllSessionsWithoutPersist()
	if !restoreSaved || m.store == nil {
		return
	}
	kvKey := kvFPVGateTargetsKey
	switch hwMode {
	case domain.HardwareModeFPVGateUSB:
		kvKey = kvFPVGateUSBTargetsKey
	case domain.HardwareModeFPVGateUSBNet:
		kvKey = kvFPVGateUSBNetTargetsKey
	}
	var saved []SavedFPVGateTarget
	if ok, err := m.store.GetJSON(kvKey, &saved); err == nil && ok {
		for _, tgt := range saved {
			t := tgt
			switch hwMode {
			case domain.HardwareModeFPVGateUSB:
				t.Transport = "usb"
			case domain.HardwareModeFPVGateUSBNet:
				t.Transport = "usbnet"
			default:
				t.Transport = "http"
			}
			go func() {
				_, _ = m.Connect(t)
			}()
		}
	}
}

func (m *fpvgateManager) persistTargetsForMode(mode domain.TimingHardwareMode) {
	if m.store == nil {
		return
	}
	norm := domain.NormalizeTimingHardwareMode(mode)
	m.mu.RLock()
	out := make([]SavedFPVGateTarget, 0, len(m.sessions))
	for _, s := range m.sessions {
		if s.modeForSession() == norm {
			out = append(out, s.target)
		}
	}
	m.mu.RUnlock()
	sort.Slice(out, func(i, j int) bool { return out[i].TimerID < out[j].TimerID })
	switch norm {
	case domain.HardwareModeFPVGateUSB:
		_ = m.store.PutJSON(kvFPVGateUSBTargetsKey, out)
	case domain.HardwareModeFPVGateUSBNet:
		_ = m.store.PutJSON(kvFPVGateUSBNetTargetsKey, out)
	default:
		_ = m.store.PutJSON(kvFPVGateTargetsKey, out)
	}
}

func (m *fpvgateManager) syncOne(sess *fpvgateManagedSession) {
	specs := m.engine.ActiveRHNodeSpecs(sess.target.TimerID)
	armed := m.engine.IsRaceArmed()
	if sess.isUSB() && sess.usbClient != nil {
		var nodes [domain.MaxPilotSlots]rotorhazard.NodeConfig
		for i := 0; i < domain.MaxPilotSlots; i++ {
			nodes[i] = rotorhazard.NodeConfig{
				Enabled:      specs[i].Enabled,
				Band:         specs[i].Band,
				Channel:      specs[i].Channel,
				FrequencyMHz: specs[i].FrequencyMHz,
				EnterAtLevel: specs[i].EnterAtLevel,
				ExitAtLevel:  specs[i].ExitAtLevel,
			}
		}
		sess.usbClient.SyncNodesAndArm(nodes, armed)
	} else if sess.client != nil {
		var nodes [domain.MaxPilotSlots]fpvgate.NodeConfig
		for i := 0; i < domain.MaxPilotSlots; i++ {
			nodes[i] = fpvgate.NodeConfig{
				Enabled:      specs[i].Enabled,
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
		sess.client.SyncNodesAndArm(nodes, armed)
	}
}

func (m *fpvgateManager) SyncAll() {
	m.mu.RLock()
	list := make([]*fpvgateManagedSession, 0, len(m.sessions))
	for _, s := range m.sessions {
		list = append(list, s)
	}
	m.mu.RUnlock()
	for _, s := range list {
		m.syncOne(s)
	}
}

func defaultFPVGateLabel(label string, assignedID uint8) string {
	clean := strings.TrimSpace(label)
	if clean == "" || strings.HasPrefix(strings.ToLower(clean), "fpvgate (") {
		unitNum := int(assignedID) - 1
		if unitNum < 1 {
			unitNum = 1
		}
		return fmt.Sprintf("F%d", unitNum)
	}
	return clean
}

func (m *fpvgateManager) Connect(req SavedFPVGateTarget) (FPVGateDiagSnapshot, error) {
	hwMode := domain.NormalizeTimingHardwareMode(m.engine.TimingHardwareMode())
	isUSB := strings.EqualFold(req.Transport, "usb") ||
		(req.Transport == "" && strings.TrimSpace(req.PortName) != "") ||
		(req.Transport == "" && hwMode == domain.HardwareModeFPVGateUSB)
	if isUSB {
		return m.connectUSB(req)
	}
	isUSBNet := strings.EqualFold(req.Transport, "usbnet") ||
		(req.Transport == "" && hwMode == domain.HardwareModeFPVGateUSBNet)
	return m.connectHTTP(req, isUSBNet)
}

func (m *fpvgateManager) connectUSB(req SavedFPVGateTarget) (FPVGateDiagSnapshot, error) {
	req.Transport = "usb"
	req.PortName = strings.TrimSpace(req.PortName)
	if req.PortName == "" {
		return FPVGateDiagSnapshot{}, errors.New("missing FPVGate USB serial port name")
	}

	m.mu.RLock()
	for tid, existing := range m.sessions {
		if existing.isUSB() && strings.EqualFold(existing.target.PortName, req.PortName) && req.TimerID == 0 {
			req.TimerID = tid
			break
		}
	}
	m.mu.RUnlock()

	if m.engine.TimingHardwareMode() != domain.HardwareModeFPVGateUSB {
		m.engine.SetTimingHardwareMode(domain.HardwareModeFPVGateUSB, false)
	}
	label := strings.TrimSpace(req.Label)
	assignedID := m.engine.EnsureRHTimerRegistered(req.TimerID, label, true)
	req.TimerID = assignedID
	req.Label = defaultFPVGateLabel(label, assignedID)

	m.mu.Lock()
	if prev := m.sessions[assignedID]; prev != nil {
		prev.cancel()
	}
	ctx, cancel := context.WithCancel(context.Background())
	sess := &fpvgateManagedSession{
		target:   req,
		endpoint: req.PortName,
		cancel:   cancel,
	}
	lbl := req.Label
	sess.usbClient = rotorhazard.NewSerialClient(rotorhazard.SerialClientConfig{
		PortName: req.PortName,
		BaudRate: req.BaudRate,
		OpenPort: func(portName string, baud int) (rotorhazard.SerialPort, error) {
			return m.openPort(portName, baud)
		},
		Hooks: rotorhazard.ClientHooks{
			NowUs: m.engine.NowUs,
			OnHeartbeat: func(ev rotorhazard.ClientHeartbeatEvent) {
				m.engine.IngestExternalRHHeartbeat(assignedID, lbl, ev.SlotRSSI)
			},
			OnPass: func(ev rotorhazard.ClientPassEvent) {
				m.engine.InjectExternalRHCrossing(assignedID, ev.SlotIndex, ev.HostTimeUs, ev.PeakRSSI, ev.PassingNumber)
			},
		},
	})
	m.sessions[assignedID] = sess
	m.activeMode = domain.HardwareModeFPVGateUSB
	m.mu.Unlock()

	m.syncOne(sess)
	m.persistTargetsForMode(domain.HardwareModeFPVGateUSB)
	if m.onDirty != nil {
		m.onDirty()
	}

	firstDone := make(chan error, 1)
	go m.runUSBSessionLoop(ctx, sess, firstDone)

	select {
	case cErr := <-firstDone:
		if cErr != nil {
			return m.snapshotOne(sess), cErr
		}
	case <-time.After(4500 * time.Millisecond):
	}
	return m.snapshotOne(sess), nil
}

func (m *fpvgateManager) runUSBSessionLoop(ctx context.Context, sess *fpvgateManagedSession, firstDone chan<- error) {
	first := true
	reportFirst := func(err error) {
		if first {
			first = false
			select {
			case firstDone <- err:
			default:
			}
		}
	}
	for {
		if ctx.Err() != nil {
			reportFirst(ctx.Err())
			return
		}
		err := sess.usbClient.RunOnce(ctx, func(readyErr error) {
			if readyErr == nil {
				sess.mu.Lock()
				sess.connected = true
				sess.lastErr = ""
				sess.mu.Unlock()
				m.engine.SetDetectedTimerOnline(sess.target.TimerID, true)
				if m.logf != nil {
					st := sess.usbClient.Snapshot()
					m.logf("[FPVGate USB] Connected to %s (%s · API %d · %d seats · %d baud)",
						sess.target.PortName, sess.target.Label, st.APILevel, st.NodeCount, st.BaudRate)
				}
				m.syncOne(sess)
			}
			reportFirst(readyErr)
		})
		sess.mu.Lock()
		sess.connected = false
		if err != nil && ctx.Err() == nil {
			sess.lastErr = err.Error()
		}
		sess.mu.Unlock()
		m.engine.SetDetectedTimerOnline(sess.target.TimerID, false)
		if ctx.Err() != nil {
			reportFirst(ctx.Err())
			return
		}
		reportFirst(err)
		select {
		case <-ctx.Done():
			return
		case <-time.After(2500 * time.Millisecond):
		}
	}
}

func (m *fpvgateManager) connectHTTP(req SavedFPVGateTarget, isUSBNet bool) (FPVGateDiagSnapshot, error) {
	targetMode := domain.HardwareModeFPVGate
	if isUSBNet {
		req.Transport = "usbnet"
		targetMode = domain.HardwareModeFPVGateUSBNet
		if strings.TrimSpace(req.Host) == "" {
			req.Host = fpvgate.DefaultUSBNetAddress
		}
	} else {
		req.Transport = "http"
	}
	host, port := fpvgate.ParseHostPort(req.Host, req.Port)
	if host == "" {
		return FPVGateDiagSnapshot{}, errors.New("missing FPVGate host address")
	}
	if req.Port > 0 {
		port = req.Port
	}
	req.Host = host
	req.Port = port
	baseURL := fpvgate.NormalizeBaseURL(fmt.Sprintf("%s:%d", host, port), port)

	m.mu.RLock()
	for tid, existing := range m.sessions {
		if !existing.isUSB() && strings.EqualFold(existing.target.Host, host) && existing.target.Port == port && req.TimerID == 0 {
			req.TimerID = tid
			break
		}
	}
	m.mu.RUnlock()

	if m.engine.TimingHardwareMode() != targetMode {
		m.engine.SetTimingHardwareMode(targetMode, false)
	}
	label := strings.TrimSpace(req.Label)
	assignedID := m.engine.EnsureRHTimerRegistered(req.TimerID, label, true)
	req.TimerID = assignedID
	req.Label = defaultFPVGateLabel(label, assignedID)
	if req.MirrorRace == nil {
		// Mirror race on the primary Start/Finish gate (`F1`, timerId == 2) by default; off on secondary split gates.
		defMirror := assignedID == 2
		req.MirrorRace = &defMirror
	}
	mirror := *req.MirrorRace

	m.mu.Lock()
	if prev := m.sessions[assignedID]; prev != nil {
		prev.cancel()
	}
	ctx, cancel := context.WithCancel(context.Background())
	sess := &fpvgateManagedSession{
		target:   req,
		endpoint: fmt.Sprintf("%s:%d", host, port),
		cancel:   cancel,
	}
	lbl := req.Label
	sess.client = fpvgate.NewClient(fpvgate.ClientConfig{
		BaseURL:    baseURL,
		MirrorRace: mirror,
		Transport:  m.transport,
		Hooks: fpvgate.ClientHooks{
			NowUs: m.engine.NowUs,
			OnHeartbeat: func(ev fpvgate.HeartbeatEvent) {
				sampleCopy := ev.SampleTimeUs
				m.engine.IngestExternalNode255Heartbeat(assignedID, lbl, ev.SlotRSSI, ev.HostTimeUs, &sampleCopy)
			},
			OnPass: func(ev fpvgate.PassEvent) {
				m.engine.InjectExternalRHCrossing(assignedID, ev.SlotIndex, ev.HostTimeUs, ev.PeakRSSI, ev.PassingNumber)
			},
			OnMeta: func(st fpvgate.StatusSnapshot) {
				sess.mu.Lock()
				sess.connected = st.Connected
				if st.Connected {
					sess.lastErr = ""
				}
				sess.mu.Unlock()
				m.engine.SetDetectedTimerOnline(assignedID, st.Connected)
			},
		},
	})
	m.sessions[assignedID] = sess
	m.activeMode = targetMode
	m.mu.Unlock()

	m.syncOne(sess)
	m.persistTargetsForMode(targetMode)
	if m.onDirty != nil {
		m.onDirty()
	}

	firstDone := make(chan error, 1)
	go func() {
		err := sess.client.Run(ctx, func(firstErr error) {
			if firstErr == nil {
				sess.mu.Lock()
				sess.connected = true
				sess.lastErr = ""
				sess.mu.Unlock()
				m.engine.SetDetectedTimerOnline(assignedID, true)
				if m.logf != nil {
					m.logf("[FPVGate] Connected to %s (%s)", sess.endpoint, sess.target.Label)
				}
				m.syncOne(sess)
			} else if ctx.Err() == nil {
				sess.mu.Lock()
				sess.lastErr = firstErr.Error()
				sess.mu.Unlock()
			}
			select {
			case firstDone <- firstErr:
			default:
			}
		})
		if err != nil && ctx.Err() == nil {
			sess.mu.Lock()
			sess.connected = false
			sess.lastErr = err.Error()
			sess.mu.Unlock()
		}
		m.engine.SetDetectedTimerOnline(assignedID, false)
	}()

	select {
	case cErr := <-firstDone:
		if cErr != nil {
			return m.snapshotOne(sess), cErr
		}
	case <-time.After(3500 * time.Millisecond):
	}
	return m.snapshotOne(sess), nil
}

func (m *fpvgateManager) SetMirrorRace(timerID uint8, enabled bool) error {
	m.mu.Lock()
	sess := m.sessions[timerID]
	if sess == nil || sess.isUSB() || sess.client == nil {
		m.mu.Unlock()
		return errors.New("no FPVGate S3 network session found")
	}
	v := enabled
	sess.target.MirrorRace = &v
	sessMode := sess.modeForSession()
	cl := sess.client
	m.mu.Unlock()

	cl.SetMirrorRace(enabled)
	m.persistTargetsForMode(sessMode)
	if m.onDirty != nil {
		m.onDirty()
	}
	return nil
}

func (m *fpvgateManager) TriggerTestPass(ctx context.Context, timerID uint8, nodeIdx int) error {
	m.mu.RLock()
	sess := m.sessions[timerID]
	m.mu.RUnlock()
	if sess == nil || sess.isUSB() || sess.client == nil {
		return errors.New("no connected FPVGate S3 network session")
	}
	return sess.client.TriggerTestPass(ctx, nodeIdx)
}

func (m *fpvgateManager) Disconnect(timerID uint8) {
	m.mu.Lock()
	sess := m.sessions[timerID]
	delete(m.sessions, timerID)
	m.mu.Unlock()
	sessMode := domain.NormalizeTimingHardwareMode(m.engine.TimingHardwareMode())
	if sess != nil {
		sessMode = sess.modeForSession()
		sess.cancel()
	}
	m.engine.SetDetectedTimerOnline(timerID, false)
	m.persistTargetsForMode(sessMode)
	if m.onDirty != nil {
		m.onDirty()
	}
}

func (m *fpvgateManager) snapshotOne(sess *fpvgateManagedSession) FPVGateDiagSnapshot {
	sess.mu.Lock()
	conn := sess.connected
	lastErr := sess.lastErr
	sess.mu.Unlock()

	if sess.isUSB() {
		var st rotorhazard.ClientStatusSnapshot
		if sess.usbClient != nil {
			st = sess.usbClient.Snapshot()
		}
		baud := st.BaudRate
		if baud <= 0 {
			baud = sess.target.BaudRate
		}
		return FPVGateDiagSnapshot{
			TimerID:         sess.target.TimerID,
			Label:           sess.target.Label,
			Transport:       "usb",
			Endpoint:        sess.endpoint,
			PortName:        sess.target.PortName,
			BaudRate:        baud,
			APILevel:        st.APILevel,
			Connected:       conn && st.Connected,
			FirmwareVersion: st.ServerVersion,
			Board:           "FPVGateC5MK",
			NodeCount:       st.NodeCount,
			GateArmed:       st.GateArmed,
			ClockSynced:     st.ClockSynced,
			ClockSyncMs:     st.ClockOffsetMs,
			HeartbeatsRx:    st.HeartbeatsRx,
			PassesRx:        st.PassesRx,
			SlotRSSI:        st.SlotRSSI,
			CrossingFlag:    st.CrossingFlag,
			NodeEnterLevels: st.NodeEnterLevels,
			NodeExitLevels:  st.NodeExitLevels,
			NodeFreqsMHz:    st.NodeFreqsMHz,
			LastError:       lastErr,
			ScanLive:        st.ScanLive,
			LastScan:        st.LastScan,
		}
	}

	var st fpvgate.StatusSnapshot
	if sess.client != nil {
		st = sess.client.Snapshot()
	}
	tr := sess.target.Transport
	if tr == "" {
		tr = "http"
	}
	return FPVGateDiagSnapshot{
		TimerID:         sess.target.TimerID,
		Label:           sess.target.Label,
		Transport:       tr,
		Endpoint:        sess.endpoint,
		Host:            sess.target.Host,
		Port:            sess.target.Port,
		APILevel:        st.APILevel,
		SchemaVersion:   st.SchemaVersion,
		WSConnected:     st.WSConnected,
		GateID:          st.GateID,
		UID:             st.UID,
		GateName:        st.GateName,
		BootID:          st.BootID,
		SampleHz:        st.SampleHz,
		Gain:            st.Gain,
		Capabilities:    st.Capabilities,
		Identifying:     st.Identifying,
		Connected:       conn && st.Connected,
		FirmwareVersion: st.FirmwareVersion,
		Board:           st.Board,
		Radio:           st.Radio,
		RawMax:          st.RawMax,
		NodeCount:       st.NodeCount,
		GateArmed:       st.GateArmed,
		MirrorRace:      st.MirrorRace,
		ClockSynced:     st.ClockSynced,
		ClockSyncMs:     st.ClockSyncMs,
		HeartbeatsRx:    st.HeartbeatsRx,
		PassesRx:        st.PassesRx,
		SlotRSSI:        st.SlotRSSI,
		CrossingFlag:    st.CrossingFlag,
		NodeEnterLevels: st.NodeEnterLevels,
		NodeExitLevels:  st.NodeExitLevels,
		NodeFreqsMHz:    st.NodeFreqsMHz,
		FreqErrors:      st.FreqErrors,
		LastError:       lastErr,
		ScanLive:        st.ScanLive,
		LastScan:        st.LastScan,
	}
}

func (m *fpvgateManager) Identify(ctx context.Context, timerID uint8, on bool) error {
	m.mu.RLock()
	sess := m.sessions[timerID]
	m.mu.RUnlock()
	if sess == nil || sess.isUSB() || sess.client == nil {
		return errors.New("no connected FPVGate network session")
	}
	return sess.client.Identify(ctx, on)
}

func (m *fpvgateManager) findScanSession(timerID uint8) (*fpvgateManagedSession, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if timerID > 0 {
		if s := m.sessions[timerID]; s != nil && (s.usbClient != nil || s.client != nil) {
			return s, nil
		}
	}
	for _, s := range m.sessions {
		if s.connected && (s.usbClient != nil || s.client != nil) {
			return s, nil
		}
	}
	for _, s := range m.sessions {
		if s.usbClient != nil || s.client != nil {
			return s, nil
		}
	}
	return nil, errors.New("no FPVGate device connected")
}

func (m *fpvgateManager) RunScanOnce(ctx context.Context, timerID uint8, startMHz, stopMHz, stepMHz int) (domain.RHScanPass, error) {
	sess, err := m.findScanSession(timerID)
	if err != nil {
		return domain.RHScanPass{}, err
	}
	if sess.isUSB() && sess.usbClient != nil {
		return sess.usbClient.RunScanOnce(ctx, startMHz, stopMHz, stepMHz)
	}
	if sess.client != nil {
		return sess.client.RunScanOnce(ctx, startMHz, stopMHz, stepMHz)
	}
	return domain.RHScanPass{}, errors.New("no FPVGate scanner available")
}

func (m *fpvgateManager) SetScanLive(ctx context.Context, timerID uint8, active bool, startMHz, stopMHz, stepMHz int) error {
	if !active && timerID == 0 {
		m.mu.RLock()
		list := make([]*fpvgateManagedSession, 0, len(m.sessions))
		for _, s := range m.sessions {
			if s.usbClient != nil || s.client != nil {
				list = append(list, s)
			}
		}
		m.mu.RUnlock()
		for _, s := range list {
			if s.isUSB() && s.usbClient != nil {
				s.usbClient.SetScanLive(false, startMHz, stopMHz, stepMHz)
			} else if s.client != nil {
				_ = s.client.SetScanLive(ctx, false, startMHz, stopMHz, stepMHz)
			}
			m.syncOne(s)
		}
		return nil
	}
	sess, err := m.findScanSession(timerID)
	if err != nil {
		if !active {
			return nil
		}
		return err
	}
	if sess.isUSB() && sess.usbClient != nil {
		sess.usbClient.SetScanLive(active, startMHz, stopMHz, stepMHz)
	} else if sess.client != nil {
		if err := sess.client.SetScanLive(ctx, active, startMHz, stopMHz, stepMHz); err != nil {
			return err
		}
	}
	if !active {
		m.syncOne(sess)
	}
	return nil
}

func (m *fpvgateManager) Snapshots() []FPVGateDiagSnapshot {
	m.mu.RLock()
	out := make([]FPVGateDiagSnapshot, 0, len(m.sessions))
	for _, s := range m.sessions {
		out = append(out, m.snapshotOne(s))
	}
	m.mu.RUnlock()
	sort.Slice(out, func(i, j int) bool { return out[i].TimerID < out[j].TimerID })
	return out
}

// --- HTTP Handlers ---

func (s *Server) handleFPVGateDiscover(w http.ResponseWriter, r *http.Request) {
	if !s.isAllowedOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	port := fpvgate.DefaultPort
	if pStr := strings.TrimSpace(r.URL.Query().Get("port")); pStr != "" {
		if p, err := strconv.Atoi(pStr); err == nil && p > 0 && p <= 65535 {
			port = p
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), 3200*time.Millisecond)
	defer cancel()
	found := fpvgate.DiscoverLAN(ctx, port)
	if found == nil {
		found = []fpvgate.DiscoveredDevice{}
	}
	writeJSONNoStore(w, http.StatusOK, map[string]any{
		"devices": found,
	})
}

func (s *Server) handleFPVGateUSBPorts(w http.ResponseWriter, r *http.Request) {
	if !s.isAllowedOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	showAll := r.URL.Query().Get("all") == "1" || strings.EqualFold(r.URL.Query().Get("all"), "true")
	ports, err := rhusb.ListPorts(s.cfg.USBListPorts, showAll)
	if err != nil {
		writeJSONNoStore(w, http.StatusOK, map[string]any{"ports": []rhusb.PortInfo{}, "error": err.Error()})
		return
	}
	if ports == nil {
		ports = []rhusb.PortInfo{}
	}
	writeJSONNoStore(w, http.StatusOK, map[string]any{"ports": ports})
}

func (s *Server) handleFPVGateStatus(w http.ResponseWriter, r *http.Request) {
	if !s.isAllowedOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	hwMode := domain.NormalizeTimingHardwareMode(s.realEngine.TimingHardwareMode())
	var savedNet []SavedFPVGateTarget
	var savedUSBNet []SavedFPVGateTarget
	var savedUSB []SavedFPVGateTarget
	if s.store != nil {
		_, _ = s.store.GetJSON(kvFPVGateTargetsKey, &savedNet)
		_, _ = s.store.GetJSON(kvFPVGateUSBNetTargetsKey, &savedUSBNet)
		_, _ = s.store.GetJSON(kvFPVGateUSBTargetsKey, &savedUSB)
	}
	for i := range savedNet {
		if savedNet[i].Transport == "" {
			savedNet[i].Transport = "http"
		}
	}
	for i := range savedUSBNet {
		savedUSBNet[i].Transport = "usbnet"
	}
	for i := range savedUSB {
		savedUSB[i].Transport = "usb"
	}
	activeSaved := savedNet
	switch hwMode {
	case domain.HardwareModeFPVGateUSB:
		activeSaved = savedUSB
	case domain.HardwareModeFPVGateUSBNet:
		activeSaved = savedUSBNet
	}
	if activeSaved == nil {
		activeSaved = []SavedFPVGateTarget{}
	}
	if savedNet == nil {
		savedNet = []SavedFPVGateTarget{}
	}
	if savedUSBNet == nil {
		savedUSBNet = []SavedFPVGateTarget{}
	}
	if savedUSB == nil {
		savedUSB = []SavedFPVGateTarget{}
	}
	writeJSONNoStore(w, http.StatusOK, map[string]any{
		"connections":        s.fpvgateMgr.Snapshots(),
		"savedTargets":       activeSaved,
		"savedUSBTargets":    savedUSB,
		"savedUSBNetTargets": savedUSBNet,
		"savedNetTargets":    savedNet,
	})
}

func (s *Server) handleFPVGateConnect(w http.ResponseWriter, r *http.Request) {
	if !s.isAllowedOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req SavedFPVGateTarget
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSONNoStore(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON body"})
		return
	}
	snap, err := s.fpvgateMgr.Connect(req)
	if err != nil {
		s.appLog.Warnf("[FPVGate] Connect failed (host=%q, portName=%q): %v", req.Host, req.PortName, err)
		writeJSONNoStore(w, http.StatusBadGateway, map[string]any{
			"error":      err.Error(),
			"connection": snap,
		})
		return
	}
	s.appLog.Infof("[FPVGate] Connected timer=#%d (host=%q, portName=%q)", snap.TimerID, req.Host, req.PortName)
	w.Header().Set("Location", fmt.Sprintf("/v1/fpvgate/connections/%d", snap.TimerID))
	writeJSONNoStore(w, http.StatusCreated, map[string]any{"connection": snap})
}

func (s *Server) handleFPVGateDisconnect(w http.ResponseWriter, r *http.Request) {
	if !s.isAllowedOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	rawID := strings.TrimSpace(r.PathValue("timerId"))
	if strings.Contains(rawID, ":") {
		w.Header().Set("Allow", "POST")
		writeJSONNoStore(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	tid, err := strconv.Atoi(rawID)
	if err != nil || tid <= 0 || tid > 255 {
		writeJSONNoStore(w, http.StatusBadRequest, map[string]any{"error": "invalid timerId"})
		return
	}
	s.fpvgateMgr.Disconnect(uint8(tid))
	s.appLog.Infof("[FPVGate] Disconnected timer=#%d", tid)
	writeJSONNoStore(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleFPVGateSync(w http.ResponseWriter, r *http.Request) {
	if !s.isAllowedOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	s.fpvgateMgr.SyncAll()
	s.appLog.Infof("[FPVGate] Synced active pilot channels and thresholds")
	writeJSONNoStore(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleFPVGateSessionAction(w http.ResponseWriter, r *http.Request) {
	if !s.isAllowedOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	rawVal := strings.TrimSpace(r.PathValue("timerId"))
	idStr, action, hasColon := strings.Cut(rawVal, ":")
	if !hasColon {
		w.Header().Set("Allow", "DELETE")
		writeJSONNoStore(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	tid, err := strconv.Atoi(strings.TrimSpace(idStr))
	if err != nil || tid <= 0 || tid > 255 {
		writeJSONNoStore(w, http.StatusBadRequest, map[string]any{"error": "invalid timerId"})
		return
	}
	timerID := uint8(tid)

	switch action {
	case "test-pass", "testPass":
		var req struct {
			Node int `json:"node"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
		defer cancel()
		if err := s.fpvgateMgr.TriggerTestPass(ctx, timerID, req.Node); err != nil {
			writeJSONNoStore(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
			return
		}
		s.appLog.Infof("[FPVGate] Triggered test pass on timer=#%d node=%d", timerID, req.Node+1)
		writeJSONNoStore(w, http.StatusOK, map[string]any{"ok": true})

	case "mirror-race", "mirrorRace":
		var req struct {
			MirrorRace bool `json:"mirrorRace"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeJSONNoStore(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON body"})
			return
		}
		if err := s.fpvgateMgr.SetMirrorRace(timerID, req.MirrorRace); err != nil {
			writeJSONNoStore(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
			return
		}
		s.appLog.Infof("[FPVGate] Set mirrorRace=%v on timer=#%d", req.MirrorRace, timerID)
		writeJSONNoStore(w, http.StatusOK, map[string]any{"ok": true, "mirrorRace": req.MirrorRace})

	case "identify":
		req := struct {
			On bool `json:"on"`
		}{On: true}
		_ = json.NewDecoder(r.Body).Decode(&req)
		ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
		defer cancel()
		if err := s.fpvgateMgr.Identify(ctx, timerID, req.On); err != nil {
			writeJSONNoStore(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
			return
		}
		s.appLog.Infof("[FPVGate] Set identify=%v on timer=#%d", req.On, timerID)
		writeJSONNoStore(w, http.StatusOK, map[string]any{"ok": true, "identifying": req.On})

	case "scan":
		var req struct {
			Mode  string `json:"mode"` // "once" | "live" | "stop"
			Start int    `json:"start"`
			Stop  int    `json:"stop"`
			Step  int    `json:"step"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeJSONNoStore(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON body"})
			return
		}
		mode := strings.ToLower(strings.TrimSpace(req.Mode))
		switch mode {
		case "once":
			ctx, cancel := context.WithTimeout(r.Context(), 12*time.Second)
			defer cancel()
			pass, err := s.fpvgateMgr.RunScanOnce(ctx, timerID, req.Start, req.Stop, req.Step)
			if err != nil {
				writeJSONNoStore(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
				return
			}
			s.appLog.Infof("[FPVGate] Spectrum scan mode=once on timer=#%d (%d..%d MHz)", timerID, req.Start, req.Stop)
			writeJSONNoStore(w, http.StatusOK, map[string]any{"ok": true, "scan": pass})
		case "live":
			ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
			defer cancel()
			if err := s.fpvgateMgr.SetScanLive(ctx, timerID, true, req.Start, req.Stop, req.Step); err != nil {
				writeJSONNoStore(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
				return
			}
			s.realEngine.SetRHDebugStream(timerID, false)
			s.appLog.Infof("[FPVGate] Spectrum scan mode=live on timer=#%d (%d..%d MHz)", timerID, req.Start, req.Stop)
			writeJSONNoStore(w, http.StatusOK, map[string]any{"ok": true, "scanLive": true})
		case "stop":
			ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
			defer cancel()
			if err := s.fpvgateMgr.SetScanLive(ctx, timerID, false, req.Start, req.Stop, req.Step); err != nil {
				writeJSONNoStore(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
				return
			}
			s.appLog.Infof("[FPVGate] Spectrum scan mode=stop on timer=#%d", timerID)
			writeJSONNoStore(w, http.StatusOK, map[string]any{"ok": true, "scanLive": false})
		default:
			writeJSONNoStore(w, http.StatusBadRequest, map[string]any{"error": "invalid scan mode (expected once, live, or stop)"})
		}

	default:
		writeJSONNoStore(w, http.StatusNotFound, map[string]any{"error": "unknown custom action"})
	}
}
