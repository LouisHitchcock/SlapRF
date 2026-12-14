package fpvgate

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"

	"slaprf/internal/domain"
)

const (
	DefaultPort               = 80
	DefaultHTTPTimeout        = 2 * time.Second
	StreamReadTimeout         = 20 * time.Second
	ClockPollInterval         = 5 * time.Second
	ClockStartupInterval      = 200 * time.Millisecond
	ClockStartupBurst         = 4
	ClockWindowSize           = 12
	ReconnectDelay            = 2 * time.Second
	PassFragmentWindowUs      = 500_000 // 0.5 s multipath fragment filter matching fpvgate-rh-plugin
	DefaultRX5808MinMHz       = 5645
	DefaultRX5808MaxMHz       = 5945
	DefaultC5MinMHz           = 5180
	DefaultC5MaxMHz           = 5917
	FPVGateRadioC5            = 2
	DefaultUSBNetAddress      = "192.168.7.1"
	DefaultGateAPAddress      = "192.168.4.1"
	DefaultEthFallbackAddress = "192.168.8.1"
	DefaultMDNSHostname       = "fpvgate.local"
)

// NodeConfig represents the desired RF frequency, 0..255 dual-hysteresis thresholds, and optional
// pilot identity metadata (`name`, `phonetic`, `color`) for one FPVGate slot (0..7).
type NodeConfig struct {
	Enabled      bool
	Band         domain.Band
	Channel      uint8
	FrequencyMHz uint16
	EnterAtLevel uint8
	ExitAtLevel  uint8
	Name         string
	Phonetic     string
	Color        string
}

// HeartbeatEvent delivers a live RSSI update (`50/100 Hz` `rssiBatch`, `30 Hz` `rssi`, or `20 Hz` `rhRssi`)
// in 0..255 scale (with 0.25-unit precision on C5 rawMax=1023 gates).
type HeartbeatEvent struct {
	NodeCount    int
	HostTimeUs   uint64
	SlotRSSI     [domain.MaxPilotSlots]float32
	SampleTimeUs [domain.MaxPilotSlots]uint64
	CrossingFlag [domain.MaxPilotSlots]bool
	FrequencyMHz [domain.MaxPilotSlots]uint16
}

// PassEvent delivers an accepted `pass` / `rhPass` mapped onto SlapRF's monotonic clock.
type PassEvent struct {
	SlotIndex     int // 1-based node slot (slot + 1)
	FrequencyMHz  uint16
	HostTimeUs    uint64
	PeakRSSI      float32 // 0..255 scale (rawPeak / 4.0 when rawMax == 1023)
	RawPeak       uint16  // 0..1023 raw peak when reported by C5 gate
	PassingNumber uint32
}

// StatusSnapshot exposes live FPVGate device diagnostics to `#/network`, `#/sim`, and `#/debug`.
type StatusSnapshot struct {
	Connected       bool                          `json:"connected"`
	WSConnected     bool                          `json:"wsConnected,omitempty"`
	SchemaVersion   int                           `json:"schemaVersion,omitempty"`
	GateID          string                        `json:"gateId,omitempty"`
	UID             string                        `json:"uid,omitempty"`
	GateName        string                        `json:"gateName,omitempty"`
	BootID          int64                         `json:"bootId,omitempty"`
	SampleHz        int                           `json:"sampleHz,omitempty"`
	Gain            int                           `json:"gain,omitempty"`
	Capabilities    []string                      `json:"capabilities,omitempty"`
	Identifying     bool                          `json:"identifying,omitempty"`
	FirmwareVersion string                        `json:"firmwareVersion"`
	Board           string                        `json:"board,omitempty"`
	Radio           int                           `json:"radio,omitempty"`
	APILevel        int                           `json:"apiLevel,omitempty"`
	BaudRate        int                           `json:"baudRate,omitempty"`
	NodeCount       int                           `json:"nodeCount"`
	MinMHz          uint16                        `json:"minMhz,omitempty"`
	MaxMHz          uint16                        `json:"maxMhz,omitempty"`
	RawMax          int                           `json:"rawMax,omitempty"`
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
	ScanLive        bool                          `json:"scanLive,omitempty"`
	LastScan        *domain.RHScanPass            `json:"lastScan,omitempty"`
}

// ClientHooks connects an FPVGate protocol Client to SlapRF's timing engine.
type ClientHooks struct {
	NowUs       func() uint64
	OnHeartbeat func(ev HeartbeatEvent)
	OnPass      func(ev PassEvent)
	OnMeta      func(st StatusSnapshot)
}

// ClientConfig configures an FPVGate S3 / C5MK AIO WebSocket + HTTP + SSE client.
type ClientConfig struct {
	BaseURL              string // e.g. "http://192.168.7.1:80" or "http://192.168.4.1"
	MirrorRace           bool   // Mirror stage/start/stop/clear to `/api/v1/race/*` or `/timer/*` on the gate
	EnableV1             *bool  // Optional override for `ExperimentalV1Enabled()` (`SLAPRF_FPVGATE_V1=1`)
	SampleHz             int    // Desired v1.9.1 `rssiBatch` sample rate (`50` or `100` Hz; defaults to `50` Hz)
	DisableWebSocket     bool   // Force `/api/v1/events` SSE instead of `/api/v1/ws` (for SSE fallback testing)
	Transport            http.RoundTripper
	HTTPTimeout          time.Duration
	ClockPollInterval    time.Duration
	ClockStartupInterval time.Duration
	ReconnectDelay       time.Duration
	Hooks                ClientHooks
}

type clockSample struct {
	rttUs    uint64
	offsetUs int64 // hostUs - gateUs
}

type rhInfoNode struct {
	Frequency uint16 `json:"frequency"`
	Enter     uint8  `json:"enter"`
	Exit      uint8  `json:"exit"`
	Name      string `json:"name,omitempty"`
}

// InfoResponse represents the JSON payload returned by legacy `GET /api/rh/info` (FPVGate v1.9.0).
type InfoResponse struct {
	API     int          `json:"api"`
	Version string       `json:"version"`
	Board   string       `json:"board"`
	Radio   int          `json:"radio"`
	RSSIMax int          `json:"rssiMax"`
	RawMax  int          `json:"rawMax,omitempty"`
	MinMHz  uint16       `json:"minMhz"`
	MaxMHz  uint16       `json:"maxMhz"`
	Nodes   []rhInfoNode `json:"nodes"`
	Us      int64        `json:"us"`
}

type rhClockResponse struct {
	Us int64 `json:"us"`
}

type rhNodeRequest struct {
	Node      int     `json:"node"`
	Frequency *uint16 `json:"frequency,omitempty"`
	Enter     *uint8  `json:"enter,omitempty"`
	Exit      *uint8  `json:"exit,omitempty"`
}

type rhNodeResponse struct {
	Node      int    `json:"node"`
	Frequency uint16 `json:"frequency"`
	Enter     uint8  `json:"enter"`
	Exit      uint8  `json:"exit"`
}

type rhPassMessage struct {
	Node    int    `json:"node"`
	Us      int64  `json:"us"`
	Peak    uint8  `json:"peak"`
	RawPeak uint16 `json:"rawPeak,omitempty"`
	LevelUs int64  `json:"levelUs,omitempty"`
}

type rhRssiMessage struct {
	RSSI         []uint8  `json:"rssi"`
	Raw          []uint16 `json:"raw,omitempty"`
	Us           *int64   `json:"us,omitempty"`
	PeakAge      []uint32 `json:"peakAge,omitempty"`
	LevelPeakAge []uint32 `json:"levelPeakAge,omitempty"`
	In           uint8    `json:"in"`
}

// Client implements FPVGate's v1.9.1+ Timing API v1 (`/api/v1/ws` WebSocket + `/api/v1/*`)
// with seamless automatic fallback to v1.9.0 (`/api/rh/*` HTTP + Server-Sent Events).
type Client struct {
	cfg        ClientConfig
	baseURL    string
	httpClient *http.Client
	sseClient  *http.Client

	pushMu    sync.Mutex // Serializes slot tuning & race-control calls
	clockMu   sync.Mutex // Serializes clock sync samples
	wsMu      sync.Mutex
	wsWriteMu sync.Mutex

	wsConn        *websocket.Conn
	wsSeq         int64
	wsPongWaiters map[int64]chan v1PongMessage
	wsAckWaiters  map[int64]chan v1AckMessage

	mu               sync.Mutex
	connected        bool
	wsConnected      bool
	everConnected    bool
	everWSConnected  bool
	protocolVersion  int // 1 = v1.9.1+ (`/api/v1/*`), 0 = v1.9.0 (`/api/rh/*`)
	schemaVersion    int
	gateID           string
	uid              string
	gateName         string
	bootID           v1BootID
	hasBootID        bool
	lastPassSeq      int64
	hasLastPassSeq   bool
	lastRssiSeq      int64
	hasLastRssiSeq   bool
	sampleHz         int
	maxSampleHz      int
	maxRssiHz        int
	gain             int
	capabilities     []string
	identifyingUntil time.Time

	firmwareVersion string
	board           string
	radio           int
	apiLevel        int
	nodeCount       int
	minMHz          uint16
	maxMHz          uint16
	rawMax          int
	mirrorRace      bool

	clockSynced    bool
	clockOffsetUs  int64
	lastGateClock  int64
	hasLastClock   bool
	clockSamples   []clockSample
	lastPassGateUs [domain.MaxPilotSlots]int64
	hasLastPass    [domain.MaxPilotSlots]bool

	hasDesired       bool
	desiredArmed     bool
	appliedArmed     int // -1 unknown, 0 stopped, 1 armed
	desiredGain      *int
	appliedGain      int // -1 unknown
	desiredNodes     [domain.MaxPilotSlots]NodeConfig
	appliedSlotsV1   [domain.MaxPilotSlots]v1SlotWriteEntry
	appliedSlotValid [domain.MaxPilotSlots]bool
	appliedFreqs     [domain.MaxPilotSlots]int // -1 unknown
	appliedEnter     [domain.MaxPilotSlots]int // -1 unknown
	appliedExit      [domain.MaxPilotSlots]int // -1 unknown
	reportedFreqs    [domain.MaxPilotSlots]uint16
	reportedEnter    [domain.MaxPilotSlots]uint8
	reportedExit     [domain.MaxPilotSlots]uint8
	freqErrors       [domain.MaxPilotSlots]string

	slotRSSI       [domain.MaxPilotSlots]float32
	crossingFlags  [domain.MaxPilotSlots]bool
	heartbeatsRx   uint64
	passesRx       uint64
	passingCounter uint32

	scanLive       bool
	scanSeq        uint64
	lastScan       *domain.RHScanPass
	scanPassWaiter chan domain.RHScanPass

	syncWakeCh chan struct{}
}

// NormalizeBaseURL formats host/port inputs into a canonical `http://host:port` base URL without trailing slash.
func NormalizeBaseURL(raw string, defaultPort int) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if !strings.Contains(s, "://") {
		s = "http://" + s
	}
	s = strings.TrimRight(s, "/")
	schemeIdx := strings.Index(s, "://")
	hostPort := s[schemeIdx+3:]
	if slash := strings.IndexByte(hostPort, '/'); slash >= 0 {
		hostPort = hostPort[:slash]
	}
	if defaultPort <= 0 {
		defaultPort = DefaultPort
	}
	if _, _, err := net.SplitHostPort(hostPort); err != nil {
		if strings.HasPrefix(hostPort, "[") && strings.HasSuffix(hostPort, "]") {
			hostPort = fmt.Sprintf("%s:%d", hostPort, defaultPort)
		} else if strings.Count(hostPort, ":") > 0 {
			hostPort = fmt.Sprintf("[%s]:%d", hostPort, defaultPort)
		} else if hostPort != "" {
			hostPort = fmt.Sprintf("%s:%d", hostPort, defaultPort)
		}
	}
	return s[:schemeIdx+3] + hostPort
}

// NewClient constructs a stateful FPVGate WebSocket + HTTP + SSE client.
func NewClient(cfg ClientConfig) *Client {
	if cfg.HTTPTimeout <= 0 {
		cfg.HTTPTimeout = DefaultHTTPTimeout
	}
	if cfg.ClockPollInterval <= 0 {
		cfg.ClockPollInterval = ClockPollInterval
	}
	if cfg.ClockStartupInterval <= 0 {
		cfg.ClockStartupInterval = ClockStartupInterval
	}
	if cfg.ReconnectDelay <= 0 {
		cfg.ReconnectDelay = ReconnectDelay
	}
	rt := cfg.Transport
	if rt == nil {
		rt = &http.Transport{
			Proxy: http.ProxyFromEnvironment,
			DialContext: (&net.Dialer{
				Timeout:   cfg.HTTPTimeout,
				KeepAlive: 15 * time.Second,
			}).DialContext,
			MaxIdleConns:        4,
			MaxIdleConnsPerHost: 2,
			IdleConnTimeout:     30 * time.Second,
		}
	}
	c := &Client{
		cfg:     cfg,
		baseURL: NormalizeBaseURL(cfg.BaseURL, DefaultPort),
		httpClient: &http.Client{
			Transport: rt,
			Timeout:   cfg.HTTPTimeout,
		},
		sseClient: &http.Client{
			Transport: rt,
		},
		nodeCount:    domain.MaxPilotSlots,
		minMHz:       DefaultC5MinMHz,
		maxMHz:       DefaultC5MaxMHz,
		mirrorRace:   cfg.MirrorRace,
		appliedArmed: -1,
		appliedGain:  -1,
		syncWakeCh:   make(chan struct{}, 1),
	}
	c.resetAppliedLocked()
	return c
}

func (c *Client) resetAppliedLocked() {
	c.appliedArmed = -1
	c.appliedGain = -1
	c.appliedSlotsV1 = [domain.MaxPilotSlots]v1SlotWriteEntry{}
	c.appliedSlotValid = [domain.MaxPilotSlots]bool{}
	for i := 0; i < domain.MaxPilotSlots; i++ {
		c.appliedFreqs[i] = -1
		c.appliedEnter[i] = -1
		c.appliedExit[i] = -1
	}
}

func (c *Client) nowUs() uint64 {
	if c.cfg.Hooks.NowUs != nil {
		return c.cfg.Hooks.NowUs()
	}
	return uint64(time.Now().UnixMicro())
}

// SetMirrorRace updates whether heat arm/disarm transitions mirror to the gate's race controller.
func (c *Client) SetMirrorRace(enabled bool) {
	c.mu.Lock()
	changed := c.mirrorRace != enabled
	c.mirrorRace = enabled
	snap := c.snapshotLocked()
	metaCb := c.cfg.Hooks.OnMeta
	c.mu.Unlock()
	if changed && metaCb != nil {
		metaCb(snap)
	}
}

// SetGain updates the desired C5 receiver gain (`0..89` on FPVGate v1.9.1+).
func (c *Client) SetGain(gain int) {
	c.mu.Lock()
	g := gain
	c.desiredGain = &g
	connected := c.connected
	c.mu.Unlock()
	if connected {
		c.wakeSyncWorker()
	}
}

// SyncNodesAndArm updates desired RF channels, 0..255 Enter/Exit levels, pilot metadata, and gate arming state.
func (c *Client) SyncNodesAndArm(nodes [domain.MaxPilotSlots]NodeConfig, armed bool) {
	c.mu.Lock()
	c.hasDesired = true
	c.desiredNodes = nodes
	c.desiredArmed = armed
	connected := c.connected
	c.mu.Unlock()
	if connected {
		c.wakeSyncWorker()
	}
}

func (c *Client) wakeSyncWorker() {
	select {
	case c.syncWakeCh <- struct{}{}:
	default:
	}
}

// Snapshot returns a thread-safe copy of the FPVGate connection state.
func (c *Client) Snapshot() StatusSnapshot {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.snapshotLocked()
}

func (c *Client) snapshotLocked() StatusSnapshot {
	var syncMs float64
	if len(c.clockSamples) > 0 {
		minRtt := c.clockSamples[0].rttUs
		for _, s := range c.clockSamples[1:] {
			if s.rttUs < minRtt {
				minRtt = s.rttUs
			}
		}
		// Worst-case symmetric clock uncertainty is half the minimum RTT (`rtt_ms / 2`).
		syncMs = math.Round(float64(minRtt)/200.0) / 10.0
	}
	var lastScanCopy *domain.RHScanPass
	if c.lastScan != nil {
		cp := *c.lastScan
		if cp.Values != nil {
			cp.Values = append([]float32(nil), cp.Values...)
		}
		lastScanCopy = &cp
	}
	identifying := !c.identifyingUntil.IsZero() && time.Now().Before(c.identifyingUntil)
	var capsCopy []string
	if len(c.capabilities) > 0 {
		capsCopy = append([]string(nil), c.capabilities...)
	}
	return StatusSnapshot{
		Connected:       c.connected,
		WSConnected:     c.wsConnected,
		SchemaVersion:   c.schemaVersion,
		GateID:          c.gateID,
		UID:             c.uid,
		GateName:        c.gateName,
		BootID:          int64(c.bootID),
		SampleHz:        c.sampleHz,
		Gain:            c.gain,
		Capabilities:    capsCopy,
		Identifying:     identifying,
		FirmwareVersion: c.firmwareVersion,
		Board:           c.board,
		Radio:           c.radio,
		APILevel:        c.apiLevel,
		NodeCount:       c.nodeCount,
		MinMHz:          c.minMHz,
		MaxMHz:          c.maxMHz,
		RawMax:          c.rawMax,
		GateArmed:       c.desiredArmed && c.connected,
		MirrorRace:      c.mirrorRace,
		ClockSynced:     c.clockSynced,
		ClockSyncMs:     syncMs,
		HeartbeatsRx:    c.heartbeatsRx,
		PassesRx:        c.passesRx,
		SlotRSSI:        c.slotRSSI,
		CrossingFlag:    c.crossingFlags,
		NodeEnterLevels: c.reportedEnter,
		NodeExitLevels:  c.reportedExit,
		NodeFreqsMHz:    c.reportedFreqs,
		FreqErrors:      c.freqErrors,
		ScanLive:        c.scanLive,
		LastScan:        lastScanCopy,
	}
}

// TriggerTestPass invokes `POST /api/v1/passes/test` (v1.9.1+) or `POST /api/rh/testPass?node=n` (v1.9.0)
// on the connected gate (0-based slot/node index).
func (c *Client) TriggerTestPass(ctx context.Context, nodeIdx int) error {
	if c.baseURL == "" {
		return errors.New("missing FPVGate address")
	}
	c.mu.Lock()
	nc := c.nodeCount
	protoVer := c.protocolVersion
	enter := c.reportedEnter[0]
	if nodeIdx >= 0 && nodeIdx < domain.MaxPilotSlots {
		enter = c.reportedEnter[nodeIdx]
		if c.hasDesired && c.desiredNodes[nodeIdx].EnterAtLevel > 0 {
			enter = c.desiredNodes[nodeIdx].EnterAtLevel
		}
	}
	c.mu.Unlock()
	if nodeIdx < 0 || nodeIdx >= nc {
		return fmt.Errorf("invalid FPVGate node %d (timer has %d node(s))", nodeIdx+1, nc)
	}

	if protoVer >= 1 {
		peak := int(enter) + 32
		if peak < 120 {
			peak = 180
		}
		if peak > 250 {
			peak = 250
		}
		raw, _ := json.Marshal(map[string]any{
			"slot": nodeIdx,
			"peak": peak,
		})
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+"/api/v1/passes/test", bytes.NewReader(raw))
		if err != nil {
			return err
		}
		req.Header.Set("Content-Type", "application/json")
		resp, err := c.httpClient.Do(req)
		if err != nil {
			return err
		}
		defer resp.Body.Close()
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1024))
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return fmt.Errorf("FPVGate /api/v1/passes/test returned HTTP %d", resp.StatusCode)
		}
		return nil
	}

	u := fmt.Sprintf("%s/api/rh/testPass?node=%d", c.baseURL, nodeIdx)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, u, nil)
	if err != nil {
		return err
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1024))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("FPVGate testPass returned HTTP %d", resp.StatusCode)
	}
	return nil
}

// Run maintains the FPVGate v1.9.1+ (`/api/v1/ws` WebSocket or `/api/v1/events` SSE) or v1.9.0 (`/api/rh/*` SSE)
// connection lifecycle until `ctx` is cancelled.
// If `firstReady` is non-nil, it is invoked at most once when the initial stream connects or fails.
func (c *Client) Run(ctx context.Context, firstReady func(error)) error {
	var once sync.Once
	report := func(err error) {
		if firstReady != nil {
			once.Do(func() { firstReady(err) })
		}
	}
	if c.baseURL == "" {
		err := errors.New("empty FPVGate URL")
		report(err)
		return err
	}

	syncCtx, syncCancel := context.WithCancel(ctx)
	defer syncCancel()

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		c.runClockLoop(syncCtx)
	}()
	go func() {
		defer wg.Done()
		c.runPushLoop(syncCtx)
	}()

	for {
		err := c.connectAndStreamOnce(ctx, report)
		c.setConnected(false)
		if ctx.Err() != nil {
			wg.Wait()
			report(ctx.Err())
			return ctx.Err()
		}
		report(err)
		select {
		case <-ctx.Done():
			wg.Wait()
			return ctx.Err()
		case <-time.After(c.cfg.ReconnectDelay):
		}
	}
}

func (c *Client) setConnected(connected bool) {
	c.mu.Lock()
	changed := c.connected != connected
	c.connected = connected
	if !connected {
		c.wsConnected = false
		c.scanLive = false
		c.identifyingUntil = time.Time{}
		c.slotRSSI = [domain.MaxPilotSlots]float32{}
		c.crossingFlags = [domain.MaxPilotSlots]bool{}
		c.resetAppliedLocked()
	}
	snap := c.snapshotLocked()
	metaCb := c.cfg.Hooks.OnMeta
	c.mu.Unlock()
	if changed && metaCb != nil {
		metaCb(snap)
	}
}

func (c *Client) fetchInfo(ctx context.Context) (InfoResponse, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL+"/api/rh/info", nil)
	if err != nil {
		return InfoResponse{}, err
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return InfoResponse{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return InfoResponse{}, fmt.Errorf("GET /api/rh/info returned HTTP %d", resp.StatusCode)
	}
	var info InfoResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, 16384)).Decode(&info); err != nil {
		return InfoResponse{}, err
	}
	return info, nil
}

func (c *Client) applyInfo(info InfoResponse) {
	c.mu.Lock()
	c.protocolVersion = 0
	c.schemaVersion = 0
	c.wsConnected = false
	c.sampleHz = 20
	nc := len(info.Nodes)
	if nc <= 0 {
		if info.Radio == FPVGateRadioC5 {
			nc = domain.MaxPilotSlots
		} else {
			nc = 1
		}
	}
	if nc > domain.MaxPilotSlots {
		nc = domain.MaxPilotSlots
	}
	c.nodeCount = nc
	c.firmwareVersion = strings.TrimSpace(info.Version)
	c.board = strings.TrimSpace(info.Board)
	c.radio = info.Radio
	c.apiLevel = info.API
	if c.apiLevel <= 0 {
		c.apiLevel = 1
	}
	c.rawMax = info.RawMax
	if info.MinMHz > 0 {
		c.minMHz = info.MinMHz
	} else if info.Radio == FPVGateRadioC5 {
		c.minMHz = DefaultC5MinMHz
	} else {
		c.minMHz = DefaultRX5808MinMHz
	}
	if info.MaxMHz > 0 {
		c.maxMHz = info.MaxMHz
	} else if info.Radio == FPVGateRadioC5 {
		c.maxMHz = DefaultC5MaxMHz
	} else {
		c.maxMHz = DefaultRX5808MaxMHz
	}
	for i := 0; i < domain.MaxPilotSlots; i++ {
		if i < len(info.Nodes) {
			c.reportedFreqs[i] = info.Nodes[i].Frequency
			c.reportedEnter[i] = info.Nodes[i].Enter
			c.reportedExit[i] = info.Nodes[i].Exit
		} else {
			c.reportedFreqs[i] = 0
			c.reportedEnter[i] = 0
			c.reportedExit[i] = 0
		}
	}
	c.everConnected = true
	snap := c.snapshotLocked()
	metaCb := c.cfg.Hooks.OnMeta
	c.mu.Unlock()
	if metaCb != nil {
		metaCb(snap)
	}
}

func (c *Client) resyncClock(ctx context.Context) error {
	c.clockMu.Lock()
	defer c.clockMu.Unlock()
	c.mu.Lock()
	c.clockSamples = c.clockSamples[:0]
	c.clockSynced = false
	c.hasLastClock = false
	c.hasLastPass = [domain.MaxPilotSlots]bool{}
	c.mu.Unlock()
	return c.sampleClockLocked(ctx)
}

func (c *Client) sampleClock(ctx context.Context) error {
	c.clockMu.Lock()
	defer c.clockMu.Unlock()
	return c.sampleClockLocked(ctx)
}

func (c *Client) sampleClockLocked(ctx context.Context) error {
	c.mu.Lock()
	protoVer := c.protocolVersion
	c.mu.Unlock()

	if protoVer >= 1 {
		c.wsMu.Lock()
		wsConn := c.wsConn
		c.wsMu.Unlock()
		if wsConn != nil {
			if err := c.sampleV1ClockWS(ctx, wsConn); err == nil {
				return nil
			}
		}
		return c.sampleV1ClockHTTP(ctx)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL+"/api/rh/clock", nil)
	if err != nil {
		return err
	}
	t0 := c.nowUs()
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return err
	}
	var clk rhClockResponse
	decErr := json.NewDecoder(io.LimitReader(resp.Body, 1024)).Decode(&clk)
	_ = resp.Body.Close()
	t1 := c.nowUs()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("GET /api/rh/clock returned HTTP %d", resp.StatusCode)
	}
	if decErr != nil {
		return decErr
	}
	c.recordClockMeasurement(t0, t1, clk.Us, 0)
	return nil
}

func (c *Client) mapGateTimeUsLocked(gateUs int64) uint64 {
	if !c.clockSynced {
		return c.nowUs()
	}
	mapped := gateUs + c.clockOffsetUs
	if mapped <= 0 {
		return c.nowUs()
	}
	return uint64(mapped)
}

func (c *Client) runClockLoop(ctx context.Context) {
	for {
		c.mu.Lock()
		conn := c.connected
		sampleCount := len(c.clockSamples)
		c.mu.Unlock()

		wait := c.cfg.ClockPollInterval
		if conn {
			_ = c.sampleClock(ctx)
			if sampleCount < ClockStartupBurst {
				wait = c.cfg.ClockStartupInterval
			}
		} else {
			wait = 250 * time.Millisecond
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}

func (c *Client) runPushLoop(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-c.syncWakeCh:
			c.pushPendingChanges(ctx)
		}
	}
}

func (c *Client) pushPendingChanges(ctx context.Context) {
	c.pushMu.Lock()
	defer c.pushMu.Unlock()

	c.mu.Lock()
	if !c.connected || !c.hasDesired || c.scanLive {
		c.mu.Unlock()
		return
	}
	if c.protocolVersion >= 1 {
		c.mu.Unlock()
		c.pushPendingChangesV1(ctx)
		return
	}
	nc := c.nodeCount
	minMHz := c.minMHz
	maxMHz := c.maxMHz
	desired := c.desiredNodes
	desiredArmed := c.desiredArmed
	appliedArmed := c.appliedArmed
	mirror := c.mirrorRace
	appliedFreqs := c.appliedFreqs
	appliedEnter := c.appliedEnter
	appliedExit := c.appliedExit
	c.mu.Unlock()

	metaChanged := false
	for i := 0; i < nc; i++ {
		if ctx.Err() != nil {
			return
		}
		want := desired[i]
		var targetFreq uint16
		if want.Enabled && want.FrequencyMHz > 0 {
			if want.FrequencyMHz >= minMHz && want.FrequencyMHz <= maxMHz {
				targetFreq = want.FrequencyMHz
			} else {
				c.mu.Lock()
				errMsg := fmt.Sprintf("Node %d: %d MHz outside timer range (%d-%d MHz)", i+1, want.FrequencyMHz, minMHz, maxMHz)
				if c.freqErrors[i] != errMsg {
					c.freqErrors[i] = errMsg
					metaChanged = true
				}
				c.mu.Unlock()
			}
		} else {
			c.mu.Lock()
			if c.freqErrors[i] != "" {
				c.freqErrors[i] = ""
				metaChanged = true
			}
			c.mu.Unlock()
		}

		// Single-node RX5808 gates ignore frequency=0 (`!obj["frequency"].isNull() && freq > 0`),
		// so omit frequency writes when disabled on a 1-node RX5808 gate.
		needFreq := appliedFreqs[i] != int(targetFreq) && (nc > 1 || targetFreq > 0)
		needEnter := want.EnterAtLevel > 0 && appliedEnter[i] != int(want.EnterAtLevel)
		needExit := want.ExitAtLevel > 0 && appliedExit[i] != int(want.ExitAtLevel)
		if !needFreq && !needEnter && !needExit {
			continue
		}

		var reqBody rhNodeRequest
		reqBody.Node = i
		if needFreq {
			f := targetFreq
			reqBody.Frequency = &f
		}
		if needEnter {
			en := want.EnterAtLevel
			reqBody.Enter = &en
		}
		if needExit {
			ex := want.ExitAtLevel
			reqBody.Exit = &ex
		}

		stored, err := c.postNodeLocked(ctx, reqBody)
		if err != nil {
			continue
		}
		c.mu.Lock()
		if needFreq {
			c.appliedFreqs[i] = int(targetFreq)
			c.reportedFreqs[i] = stored.Frequency
			if targetFreq > 0 && stored.Frequency != targetFreq {
				c.freqErrors[i] = fmt.Sprintf("Node %d: requested %d MHz, timer stored %d MHz", i+1, targetFreq, stored.Frequency)
			} else if targetFreq > 0 {
				c.freqErrors[i] = ""
			}
			metaChanged = true
		}
		if needEnter {
			c.appliedEnter[i] = int(want.EnterAtLevel)
			c.reportedEnter[i] = stored.Enter
			metaChanged = true
		}
		if needExit {
			c.appliedExit[i] = int(want.ExitAtLevel)
			c.reportedExit[i] = stored.Exit
			metaChanged = true
		}
		c.mu.Unlock()
	}

	wantArmInt := 0
	if desiredArmed {
		wantArmInt = 1
	}
	if appliedArmed != wantArmInt {
		if mirror {
			if desiredArmed {
				_ = c.postTimerActionLocked(ctx, "/timer/clearLaps")
				_ = c.postTimerActionLocked(ctx, "/timer/start")
			} else if appliedArmed == 1 {
				_ = c.postTimerActionLocked(ctx, "/timer/stop")
			}
		}
		c.mu.Lock()
		c.appliedArmed = wantArmInt
		metaChanged = true
		c.mu.Unlock()
	}

	if metaChanged {
		c.mu.Lock()
		snap := c.snapshotLocked()
		metaCb := c.cfg.Hooks.OnMeta
		c.mu.Unlock()
		if metaCb != nil {
			metaCb(snap)
		}
	}
}

func (c *Client) postNodeLocked(ctx context.Context, payload rhNodeRequest) (rhNodeResponse, error) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return rhNodeResponse{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+"/api/rh/node", bytes.NewReader(raw))
	if err != nil {
		return rhNodeResponse{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return rhNodeResponse{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return rhNodeResponse{}, fmt.Errorf("POST /api/rh/node returned HTTP %d", resp.StatusCode)
	}
	var out rhNodeResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, 2048)).Decode(&out); err != nil {
		return rhNodeResponse{}, err
	}
	return out, nil
}

func (c *Client) postTimerActionLocked(ctx context.Context, path string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+path, nil)
	if err != nil {
		return err
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return err
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 512))
	_ = resp.Body.Close()
	return nil
}

func (c *Client) connectAndStreamOnce(ctx context.Context, reportFirst func(error)) error {
	// 1. Auto-negotiate FPVGate v1.9.1+ Timing API v1 (`GET /api/v1/info`) when feature-flagged on.
	if c.isV1Allowed() {
		if v1Info, ok, v1Err := c.fetchV1Info(ctx); ok {
			sameBoot := c.applyV1Info(v1Info)
			return c.connectAndStreamV1(ctx, v1Info, sameBoot, reportFirst)
		} else if v1Err != nil && ctx.Err() != nil {
			return v1Err
		}
	}

	// 2. FPVGate v1.9.0 `/api/rh/*` HTTP + SSE.
	info, err := c.fetchInfo(ctx)
	if err != nil {
		return err
	}
	c.applyInfo(info)
	if err := c.resyncClock(ctx); err != nil {
		return err
	}

	eventsPath := "/api/rh/events"
	if info.API > 0 && info.API < 2 {
		eventsPath = "/events"
	}

	streamCtx, streamCancel := context.WithCancel(ctx)
	defer streamCancel()

	req, err := http.NewRequestWithContext(streamCtx, http.MethodGet, c.baseURL+eventsPath, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "text/event-stream")
	req.Header.Set("Cache-Control", "no-cache")

	resp, err := c.sseClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("GET %s returned HTTP %d", eventsPath, resp.StatusCode)
	}

	c.setConnected(true)
	c.wakeSyncWorker()
	reportFirst(nil)

	return c.readSSEStream(streamCtx, streamCancel, resp.Body, c.handleSSEEvent)
}

func (c *Client) readSSEStream(
	streamCtx context.Context,
	streamCancel context.CancelFunc,
	body io.Reader,
	onEvent func(event, rawData string),
) error {
	// Watchdog: FPVGate emits RSSI 10-30x/sec; if silent > StreamReadTimeout, reconnect.
	lastActivityCh := make(chan struct{}, 1)
	touch := func() {
		select {
		case lastActivityCh <- struct{}{}:
		default:
		}
	}
	go func() {
		timer := time.NewTimer(StreamReadTimeout)
		defer timer.Stop()
		for {
			select {
			case <-streamCtx.Done():
				return
			case <-lastActivityCh:
				if !timer.Stop() {
					select {
					case <-timer.C:
					default:
					}
				}
				timer.Reset(StreamReadTimeout)
			case <-timer.C:
				streamCancel()
				return
			}
		}
	}()

	reader := bufio.NewReaderSize(body, 4096)
	var curEvent string
	var curData []string

	for {
		line, readErr := reader.ReadString('\n')
		if len(line) > 0 {
			touch()
			trimmed := strings.TrimRight(line, "\r\n")
			if trimmed == "" {
				if curEvent != "" && len(curData) > 0 {
					onEvent(curEvent, strings.Join(curData, "\n"))
				}
				curEvent = ""
				curData = curData[:0]
			} else if strings.HasPrefix(trimmed, "event:") {
				curEvent = strings.TrimSpace(trimmed[len("event:"):])
			} else if strings.HasPrefix(trimmed, "data:") {
				curData = append(curData, strings.TrimLeft(trimmed[len("data:"):], " "))
			}
		}
		if readErr != nil {
			if len(curData) > 0 && curEvent != "" {
				onEvent(curEvent, strings.Join(curData, "\n"))
			}
			return readErr
		}
	}
}

func (c *Client) handleSSEEvent(event, rawData string) {
	switch event {
	case "rhPass":
		var msg rhPassMessage
		if json.Unmarshal([]byte(rawData), &msg) == nil {
			c.handlePass(msg)
		}
	case "rhRssi":
		var msg rhRssiMessage
		if json.Unmarshal([]byte(rawData), &msg) == nil {
			c.handleRssi(msg)
		}
	default:
		// Allow `FeedSSEEvent` to dispatch v1 event frames (`rssiBatch`, `pass`, `enter`, `exit`, `rssi`, `slot`) too.
		c.handleV1TypedFrame(event, []byte(rawData))
	}
}

func (c *Client) handlePass(msg rhPassMessage) {
	var out *PassEvent

	c.mu.Lock()
	if msg.Node < 0 || msg.Node >= c.nodeCount || !c.clockSynced {
		c.mu.Unlock()
		return
	}
	if c.hasLastPass[msg.Node] {
		deltaUs := msg.Us - c.lastPassGateUs[msg.Node]
		if deltaUs >= 0 && deltaUs < PassFragmentWindowUs {
			c.mu.Unlock()
			return
		}
	}
	c.lastPassGateUs[msg.Node] = msg.Us
	c.hasLastPass[msg.Node] = true

	hostUs := c.mapGateTimeUsLocked(msg.Us)
	var peak float32
	if c.rawMax == 1023 && msg.RawPeak > 0 {
		peak = float32(msg.RawPeak) / 4.0
	} else {
		peak = float32(msg.Peak)
	}
	enterAt := c.reportedEnter[msg.Node]
	if c.hasDesired && c.desiredNodes[msg.Node].EnterAtLevel > 0 {
		enterAt = c.desiredNodes[msg.Node].EnterAtLevel
	}
	if peak <= 0 {
		peak = c.slotRSSI[msg.Node]
	}
	if peak < float32(enterAt) {
		peak = float32(enterAt) + 12
	}
	if peak > 255.75 {
		peak = 255.75
	}

	freq := c.reportedFreqs[msg.Node]
	if c.hasDesired && c.desiredNodes[msg.Node].FrequencyMHz > 0 {
		freq = c.desiredNodes[msg.Node].FrequencyMHz
	}

	c.passesRx++
	c.passingCounter++
	out = &PassEvent{
		SlotIndex:     msg.Node + 1,
		FrequencyMHz:  freq,
		HostTimeUs:    hostUs,
		PeakRSSI:      peak,
		RawPeak:       msg.RawPeak,
		PassingNumber: c.passingCounter,
	}
	passCb := c.cfg.Hooks.OnPass
	c.mu.Unlock()

	if passCb != nil && out != nil {
		passCb(*out)
	}
}

func (c *Client) handleRssi(msg rhRssiMessage) {
	var ev HeartbeatEvent

	c.mu.Lock()
	nc := c.nodeCount
	msgHostUs := c.nowUs()
	var msgGateUs int64
	hasGateUs := msg.Us != nil
	if hasGateUs {
		msgGateUs = *msg.Us
		msgHostUs = c.mapGateTimeUsLocked(msgGateUs)
	}

	useRaw := c.rawMax == 1023 && len(msg.Raw) > 0
	limit := len(msg.RSSI)
	if useRaw && len(msg.Raw) < limit {
		limit = len(msg.Raw)
	}
	if limit > nc {
		limit = nc
	}

	for i := 0; i < limit; i++ {
		var val float32
		if useRaw {
			val = float32(msg.Raw[i]) / 4.0
		} else {
			val = float32(msg.RSSI[i])
		}
		c.slotRSSI[i] = val
		c.crossingFlags[i] = ((msg.In >> i) & 1) != 0

		sampleHostUs := msgHostUs
		if hasGateUs && useRaw && len(msg.PeakAge) >= 2*(i+1) {
			avgAgeUs := (int64(msg.PeakAge[2*i]) + int64(msg.PeakAge[2*i+1])) / 2
			if avgAgeUs >= 0 && avgAgeUs <= 5_000_000 {
				sampleHostUs = c.mapGateTimeUsLocked(msgGateUs - avgAgeUs)
			}
		}
		ev.SampleTimeUs[i] = sampleHostUs
	}
	for i := limit; i < domain.MaxPilotSlots; i++ {
		c.slotRSSI[i] = 0
		c.crossingFlags[i] = false
	}

	c.heartbeatsRx++
	ev.NodeCount = nc
	ev.HostTimeUs = msgHostUs
	ev.SlotRSSI = c.slotRSSI
	ev.CrossingFlag = c.crossingFlags
	ev.FrequencyMHz = c.reportedFreqs
	hbCb := c.cfg.Hooks.OnHeartbeat
	c.mu.Unlock()

	if hbCb != nil {
		hbCb(ev)
	}
}

// ConnectDirect performs synchronous `/api/v1/info` (or `/api/rh/info` fallback) discovery and clock synchronization
// against `Transport` (used by deterministic in-memory simulation / WASM stepping without background goroutines).
func (c *Client) ConnectDirect(ctx context.Context) error {
	if c.isV1Allowed() {
		if v1Info, ok, _ := c.fetchV1Info(ctx); ok {
			c.applyV1Info(v1Info)
			c.mu.Lock()
			if c.radio == FPVGateRadioC5 {
				c.sampleHz = DefaultV1SampleHz
			} else {
				c.sampleHz = 30
			}
			c.mu.Unlock()
			if err := c.resyncClock(ctx); err != nil {
				c.setConnected(false)
				return err
			}
			c.setConnected(true)
			c.pushPendingChanges(ctx)
			return nil
		}
	}

	info, err := c.fetchInfo(ctx)
	if err != nil {
		c.setConnected(false)
		return err
	}
	c.applyInfo(info)
	if err := c.resyncClock(ctx); err != nil {
		c.setConnected(false)
		return err
	}
	c.setConnected(true)
	c.pushPendingChanges(ctx)
	return nil
}

// DisconnectDirect marks a direct-stepped client session disconnected.
func (c *Client) DisconnectDirect() {
	c.setConnected(false)
}

// PollClockDirect runs one synchronous clock sample (`/api/v1/clock` or `/api/rh/clock`).
func (c *Client) PollClockDirect(ctx context.Context) error {
	return c.sampleClock(ctx)
}

// SyncDirect synchronously flushes any pending `SyncNodesAndArm` changes.
func (c *Client) SyncDirect(ctx context.Context) {
	c.pushPendingChanges(ctx)
}

// FeedSSEEvent feeds one raw Server-Sent Event (`"rhPass"`, `"rhRssi"`, or v1 event type) into the client parser.
func (c *Client) FeedSSEEvent(event, rawData string) {
	c.handleSSEEvent(event, rawData)
}

// ParseHostPort splits an address (`"192.168.7.1"`, `"192.168.4.1:8080"`) into host and port.
func ParseHostPort(addr string, defaultPort int) (string, int) {
	s := strings.TrimSpace(addr)
	s = strings.TrimPrefix(s, "http://")
	s = strings.TrimPrefix(s, "https://")
	if slash := strings.IndexByte(s, '/'); slash >= 0 {
		s = s[:slash]
	}
	if defaultPort <= 0 {
		defaultPort = DefaultPort
	}
	if h, pStr, err := net.SplitHostPort(s); err == nil {
		if p, pErr := strconv.Atoi(pStr); pErr == nil && p > 0 && p <= 65535 {
			return h, p
		}
		return h, defaultPort
	}
	return s, defaultPort
}
