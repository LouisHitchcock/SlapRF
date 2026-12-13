package gatecam

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/csv"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"

	"slaprf/internal/applog"
	"slaprf/internal/domain"
)

const maxRetainedFullBurstPasses = 40

// Config configures a GateCam HTTP + WebSocket verification server.
type Config struct {
	Version          string
	DataDir          string
	StaticFS         fs.FS
	DefaultLink      string // Defaults to "http://127.0.0.1:18090"
	EmbeddedMode     bool   // True when hosted inside SlapRF's main server (defaults enabled=false, in-process clock/events)
	Camera           CameraProvider
	AppLog           *applog.Logger
	OnLanChanged     func(expose bool) ([]string, error)
	OnEnabledChanged func(enabled bool)
	SyncEngineNow    func()
}

type persistedSettings struct {
	Enabled *bool        `json:"enabled,omitempty"`
	Gate    GateLine     `json:"gate"`
	Camera  CameraConfig `json:"camera"`
	Link    LinkConfig   `json:"link"`
}

type wsSubscriber struct {
	ch chan []byte
}

// Server coordinates the CameraProvider, SlapRF stream subscriber, lookback crossing solver,
// session store, and `:18095` HTTP/WS UI & export routes.
type Server struct {
	cfg      Config
	appLog   *applog.Logger
	cam      CameraProvider
	client   *slaprfClient
	savePath string

	mu          sync.RWMutex
	enabled     bool
	gate        GateLine
	camCfg      CameraConfig
	linkCfg     LinkConfig
	lanURLs     []string
	passes      []*PassRecord
	passByID    map[int]*PassRecord
	nextPassID  int
	stats       SessionStats

	wsMu      sync.RWMutex
	wsClients map[*wsSubscriber]struct{}
	extractMu sync.Mutex

	stopCh   chan struct{}
	stopOnce sync.Once
}

// NewServer creates and starts a GateCam verification backend.
func NewServer(cfg Config) *Server {
	if cfg.Version == "" {
		cfg.Version = "dev"
	}
	if cfg.Camera == nil {
		cfg.Camera = NewSimCameraProvider()
	}
	appLogger := cfg.AppLog
	if appLogger == nil {
		logPath := ""
		if cfg.DataDir != "" {
			_ = os.MkdirAll(cfg.DataDir, 0o755)
			logPath = filepath.Join(cfg.DataDir, "gatecam.log")
		}
		appLogger = applog.New(applog.Options{FilePath: logPath, Level: applog.LevelInfo, HasLevel: true})
	}
	defLink := strings.TrimSpace(cfg.DefaultLink)
	if defLink == "" {
		if cfg.EmbeddedMode {
			defLink = "in-process"
		} else {
			defLink = "http://127.0.0.1:18090"
		}
	}

	s := &Server{
		cfg:       cfg,
		appLog:    appLogger,
		cam:       cfg.Camera,
		enabled:   !cfg.EmbeddedMode,
		gate:      DefaultGateLine(),
		camCfg:    DefaultCameraConfig(),
		linkCfg:   LinkConfig{SlapRFURL: defLink, ExposeLAN: false},
		passByID:  make(map[int]*PassRecord),
		wsClients: make(map[*wsSubscriber]struct{}),
		stopCh:    make(chan struct{}),
	}
	if cfg.DataDir != "" {
		_ = os.MkdirAll(cfg.DataDir, 0o755)
		s.savePath = filepath.Join(cfg.DataDir, "gatecam-settings.json")
		s.loadSettings()
	}
	if lc, ok := s.cam.(interface{ SetStreaming(bool) }); ok {
		lc.SetStreaming(s.enabled)
	}
	if s.enabled {
		_, _ = s.cam.Configure(s.camCfg)
	}
	if cfg.OnEnabledChanged != nil {
		cfg.OnEnabledChanged(s.enabled)
	}
	s.stats = RecomputeLapsAndStats(nil)

	s.client = newSlapRFClient(s.cam, s.linkCfg, appLogger, s.handleSlapRFCrossing, func() {
		s.broadcastWS("status", s.buildStateSnapshot())
	}, cfg.EmbeddedMode)

	// Push live 4 Hz HUD status/RSSI updates to connected WebView / remote laptop browsers
	go func() {
		ticker := time.NewTicker(250 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-s.stopCh:
				return
			case <-ticker.C:
				if s.hasWSClients() {
					if s.cfg.SyncEngineNow != nil && s.IsEnabled() {
						s.cfg.SyncEngineNow()
					}
					s.broadcastWS("hud", map[string]any{
						"camera": s.cam.Status(),
						"sync":   s.syncStatusWithLAN(),
					})
				}
			}
		}
	}()

	return s
}

func (s *Server) Close() {
	s.stopOnce.Do(func() {
		close(s.stopCh)
		if s.client != nil {
			s.client.Close()
		}
		if cl, ok := s.cam.(interface{ Close() }); ok {
			cl.Close()
		}
	})
}

func (s *Server) AppLog() *applog.Logger {
	return s.appLog
}

func (s *Server) SetLanURLs(urls []string) {
	s.mu.Lock()
	s.lanURLs = append([]string(nil), urls...)
	s.mu.Unlock()
}

func (s *Server) ExposeLAN() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.linkCfg.ExposeLAN
}

func (s *Server) loadSettings() {
	if s.savePath == "" {
		return
	}
	b, err := os.ReadFile(s.savePath)
	if err != nil {
		return
	}
	var saved persistedSettings
	if json.Unmarshal(b, &saved) != nil {
		return
	}
	if saved.Enabled != nil {
		s.enabled = *saved.Enabled
	}
	if saved.Gate.BandHalfWidthNorm > 0 {
		s.gate = saved.Gate
	}
	if saved.Camera.TargetFPS > 0 {
		defCam := DefaultCameraConfig()
		if saved.Camera.FocusMode == "" {
			saved.Camera.FocusMode = defCam.FocusMode
			saved.Camera.FocusLocked = true
		}
		if saved.Camera.ZoomRatio <= 0 {
			saved.Camera.ZoomRatio = 1.0
		}
		if saved.Camera.LookbackHalfMs < 150 {
			saved.Camera.LookbackHalfMs = defCam.LookbackHalfMs
		}
		if saved.Camera.MotionModel == "" {
			saved.Camera.MotionModel = defCam.MotionModel
		}
		if saved.Camera.Sensitivity <= 0 {
			saved.Camera.Sensitivity = defCam.Sensitivity
		}
		s.camCfg = saved.Camera
	}
	if strings.TrimSpace(saved.Link.SlapRFURL) != "" {
		saved.Link.ExposeLAN = false
		s.linkCfg = saved.Link
	}
}

func (s *Server) saveSettingsLocked() {
	if s.savePath == "" {
		return
	}
	en := s.enabled
	b, err := json.MarshalIndent(persistedSettings{
		Enabled: &en,
		Gate:    s.gate,
		Camera:  s.camCfg,
		Link:    s.linkCfg,
	}, "", "  ")
	if err == nil {
		_ = os.WriteFile(s.savePath, b, 0o644)
	}
}

// IsEnabled reports whether GateCam optical verification is currently enabled.
func (s *Server) IsEnabled() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.enabled
}

// SetEnabled enables or disables GateCam optical verification and persists the preference.
func (s *Server) SetEnabled(enabled bool) {
	s.mu.Lock()
	changed := s.enabled != enabled
	s.enabled = enabled
	camCfg := s.camCfg
	s.saveSettingsLocked()
	s.mu.Unlock()

	if lc, ok := s.cam.(interface{ SetStreaming(bool) }); ok {
		lc.SetStreaming(enabled)
	}
	if enabled {
		if s.cfg.SyncEngineNow != nil {
			s.cfg.SyncEngineNow()
		}
		_, _ = s.cam.Configure(camCfg)
	}
	if s.cfg.OnEnabledChanged != nil {
		s.cfg.OnEnabledChanged(enabled)
	}
	if changed {
		s.broadcastWS("status", s.buildStateSnapshot())
	}
}

// SyncEngineDirect updates in-process engine state, clock offset, pilots, and gates.
func (s *Server) SyncEngineDirect(
	engNowUs uint64,
	hwMode string,
	simRunning bool,
	releaseTag string,
	rules domain.TimingRules,
	pilots []domain.PilotSlot,
	gates []domain.TrackGate,
) {
	if s.client != nil {
		s.client.SyncFromEngineDirect(engNowUs, hwMode, simRunning, releaseTag, rules, pilots, gates)
	}
}

// IngestTelemetryDirect feeds a live telemetry frame from SlapRF's in-process engine when GateCam is enabled.
func (s *Server) IngestTelemetryDirect(frame domain.TimerTelemetryFrame) {
	if !s.IsEnabled() || s.client == nil {
		return
	}
	s.client.IngestFrameDirect(frame)
}

// IngestCrossingDirect triggers a lookback pass capture from SlapRF's in-process engine when GateCam is enabled.
func (s *Server) IngestCrossingDirect(ev domain.GateCrossingEvent) {
	if !s.IsEnabled() {
		return
	}
	if s.cfg.SyncEngineNow != nil {
		s.cfg.SyncEngineNow()
	}
	s.handleSlapRFCrossing(ev)
}

func isStartGateCrossing(ev domain.GateCrossingEvent, gates []GateInfo, explicitFilter int) bool {
	if explicitFilter > 0 {
		return int(ev.GateID) == explicitFilter
	}
	var startGateID uint8
	for _, g := range gates {
		if g.Role == string(domain.GateRoleStartFinish) {
			startGateID = g.GateID
			break
		}
	}
	if startGateID > 0 {
		return ev.GateID == startGateID
	}
	for _, g := range gates {
		if g.GateID == ev.GateID && g.Role != "" && g.Role != string(domain.GateRoleStartFinish) {
			return false
		}
	}
	return ev.GateID <= 1
}

func (s *Server) handleSlapRFCrossing(ev domain.GateCrossingEvent) {
	s.mu.RLock()
	enabled := s.enabled
	gateFilter := s.linkCfg.GateFilter
	pilotFilter := s.linkCfg.PilotFilter
	halfMs := s.camCfg.LookbackHalfMs
	gate := s.gate
	camCfg := s.camCfg
	s.mu.RUnlock()
	if !enabled {
		return
	}

	syncSt := s.client.Status()
	if !isStartGateCrossing(ev, syncSt.Gates, gateFilter) {
		return
	}
	if pilotFilter > 0 && ev.SlotIndex != pilotFilter {
		return
	}
	if halfMs < 150 {
		halfMs = 450
	}

	clockOffsetUs := syncSt.ClockOffsetUs
	if !syncSt.ClockLocked {
		// Estimate offset directly from current sensor clock if crossing arrived before sync finished
		clockOffsetUs = int64(ev.TimestampUs) - s.cam.CurrentSensorClockNs()/1000
	}

	go s.processCrossingLookback(ev, gate, camCfg, halfMs, clockOffsetUs)
}

const rssiTraceHalfUs = 2_500_000 // Capture ±2.5 s (5.0 s total) of 50 Hz RSSI around crossing

func (s *Server) slicePassRSSI(gateID uint8, slotIndex int, rfTsUs uint64) []RSSISample {
	startUs := uint64(0)
	if rfTsUs > rssiTraceHalfUs {
		startUs = rfTsUs - rssiTraceHalfUs
	}
	endUs := rfTsUs + rssiTraceHalfUs
	return s.client.SliceRSSITrace(gateID, slotIndex, rfTsUs, startUs, endUs)
}

func mergeRSSITraces(existing, fresh []RSSISample) []RSSISample {
	if len(existing) == 0 {
		return fresh
	}
	if len(fresh) == 0 {
		return existing
	}
	byTs := make(map[uint64]RSSISample, len(existing)+len(fresh))
	for _, s := range existing {
		byTs[s.TimestampUs] = s
	}
	for _, s := range fresh {
		byTs[s.TimestampUs] = s
	}
	out := make([]RSSISample, 0, len(byTs))
	for _, s := range byTs {
		out = append(out, s)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].TimestampUs < out[j].TimestampUs })
	return out
}

func (s *Server) refreshPassRSSITrace(passID int) bool {
	s.mu.RLock()
	p := s.passByID[passID]
	if p == nil {
		s.mu.RUnlock()
		return false
	}
	gateID := p.GateID
	slotIdx := p.SlotIndex
	rfTsUs := p.RFTimestampUs
	prev := append([]RSSISample(nil), p.RSSITrace...)
	s.mu.RUnlock()

	fresh := s.slicePassRSSI(gateID, slotIdx, rfTsUs)
	if len(fresh) == 0 {
		return false
	}
	merged := mergeRSSITraces(prev, fresh)
	if len(merged) <= len(prev) {
		return false
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if cur := s.passByID[passID]; cur != nil {
		curMerged := mergeRSSITraces(cur.RSSITrace, fresh)
		if len(curMerged) > len(cur.RSSITrace) {
			cur.RSSITrace = curMerged
			return true
		}
	}
	return false
}

func (s *Server) newestBufferedSensorNs() int64 {
	st := s.cam.Status()
	if st.NewestSensorNs > 0 {
		return st.NewestSensorNs
	}
	return s.cam.CurrentSensorClockNs()
}

func (s *Server) processCrossingLookback(ev domain.GateCrossingEvent, gate GateLine, camCfg CameraConfig, halfMs int, clockOffsetUs int64) {
	targetSensorNs := (int64(ev.TimestampUs) - clockOffsetUs) * 1000

	simulated := s.cam.Status().Simulated
	preMs := halfMs
	postMs := halfMs
	if !simulated {
		// Capture a focused window around t_RF (-580 ms .. +480 ms, extendable up to +950 ms max
		// if RF triggered early while RSSI is still cresting) so the full drone entry-to-exit flight
		// decodes in < 1 s and easily keeps pace with rapid 5-7 s indoor laps.
		if preMs < 580 {
			preMs = 580
		}
		if postMs < 480 {
			postMs = 480
		}
	}
	startSensorNs := targetSensorNs - int64(preMs)*1_000_000
	endSensorNs := targetSensorNs + int64(postMs)*1_000_000
	maxEndSensorNs := targetSensorNs + 950_000_000 // Hard +0.95 s max post-RF bound

	if !simulated {
		nowSensorNs := s.cam.CurrentSensorClockNs()
		bufLagNs := nowSensorNs - s.newestBufferedSensorNs()
		crossingAgeNs := nowSensorNs - targetSensorNs
		// Skip the post-RF live wait if the camera stream was paused/backgrounded (> 800 ms behind sensor clock)
		// or if the crossing arrived stale (> 3.0 s old after an OS background freeze) so we slice the ring immediately.
		if bufLagNs <= 800_000_000 && crossingAgeNs <= 3_000_000_000 {
			enterDbm := s.client.Status().Provenance.EnterThresholdDbm
			highestDbm := ev.PeakRSSIDbm
			deadline := time.Now().Add(750 * time.Millisecond)

			for time.Now().Before(deadline) {
				curDbm := s.client.LatestSlotRSSI(ev.SlotIndex)
				nowBufNs := s.newestBufferedSensorNs()
				if curDbm > highestDbm {
					highestDbm = curDbm
					// RF triggered early before the true gate crest: extend video capture +380 ms past new crest (up to hard max)
					wantEnd := nowBufNs + 380_000_000
					if wantEnd > maxEndSensorNs {
						wantEnd = maxEndSensorNs
					}
					if wantEnd > endSensorNs {
						endSensorNs = wantEnd
					}
				}
				rfCleared := curDbm <= -115 ||
					curDbm <= highestDbm-3.5 ||
					(enterDbm < 0 && curDbm <= enterDbm-1.0)
				if nowBufNs >= endSensorNs && rfCleared {
					break
				}
				select {
				case <-s.stopCh:
					return
				case <-time.After(25 * time.Millisecond):
				}
			}
		}
	}

	// Snapshot the pre-pass + crest RSSI curve BEFORE queuing hardware decoder extraction
	earlyRSSITrace := s.slicePassRSSI(ev.GateID, ev.SlotIndex, ev.TimestampUs)

	// Serialize hardware MediaCodec H.264 burst decoding + OpenCV analysis so two rapid crossings
	// never open concurrent hardware AVC decoders or starve the 240 FPS Camera2 ISP; the 25.6 s
	// compressed ring buffer preserves earlier passes intact while queued.
	s.extractMu.Lock()
	frames, err := s.cam.ExtractAndAnalyzeBurst(LookbackRequest{
		StartSensorNs: startSensorNs,
		EndSensorNs:   endSensorNs,
		RFSensorNs:    targetSensorNs,
		Gate:          gate,
		MotionModel:   camCfg.MotionModel,
		Sensitivity:   camCfg.Sensitivity,
	})
	s.extractMu.Unlock()
	if err != nil {
		s.appLog.Warnf("[GateCam] Lookback extraction failed for crossing #%d: %v", ev.EventID, err)
	}

	rssiTrace := mergeRSSITraces(earlyRSSITrace, s.slicePassRSSI(ev.GateID, ev.SlotIndex, ev.TimestampUs))
	if len(rssiTrace) == 0 && simulated {
		rssiTrace = synthWalkthroughRSSI(ev.TimestampUs, ev.PeakRSSIDbm, ev.HoldMs, 2500)
	}

	rec := &PassRecord{
		CreatedAt:         time.Now().Format("15:04:05.000"),
		EventID:           ev.EventID,
		GateID:            ev.GateID,
		GateName:          ev.GateName,
		SlotIndex:         ev.SlotIndex,
		Callsign:          ev.Callsign,
		FrequencyMHz:      ev.FrequencyMHz,
		PeakRSSIDbm:       ev.PeakRSSIDbm,
		HoldMs:            ev.HoldMs,
		EstimatedSpeedMph: ev.EstimatedSpeedMph,
		RFTimestampUs:     ev.TimestampUs,
		MotionModel:       camCfg.MotionModel,
		RSSITrace:         rssiTrace,
	}
	SolveLookback(rec, frames, gate, clockOffsetUs, camCfg.RollingShutterComp)

	s.mu.Lock()
	s.nextPassID++
	rec.PassID = s.nextPassID
	passID := rec.PassID
	s.passes = append(s.passes, rec)
	s.passByID[rec.PassID] = rec
	s.persistPassKeyframes(rec)
	// Evict heavy JPEG slices on older passes beyond maxRetainedFullBurstPasses while keeping ThumbJPEG & disk keyframes
	if len(s.passes) > maxRetainedFullBurstPasses {
		old := s.passes[len(s.passes)-maxRetainedFullBurstPasses-1]
		if !old.FramesPurged {
			s.persistPassKeyframes(old)
			for i := range old.Frames {
				old.Frames[i].JPEG = nil
				old.Frames[i].MaskJPEG = nil
			}
			old.FramesPurged = true
		}
	}
	s.stats = RecomputeLapsAndStats(s.passes)
	summary := SummaryOf(rec)
	statsSnap := s.stats
	s.mu.Unlock()

	if !simulated {
		// Backfill the trailing +600..+2500 ms departure skirt once 50 Hz telemetry settles in the 12 s ring
		go func(id int) {
			select {
			case <-s.stopCh:
				return
			case <-time.After(2100 * time.Millisecond):
				s.refreshPassRSSITrace(id)
			}
		}(passID)
	}

	biasTxt := "needs-manual"
	if rec.GateBiasMs != nil {
		biasTxt = fmt.Sprintf("%+.2f ms", *rec.GateBiasMs)
	}
	s.appLog.Infof("[GateCam] Pass #%d %s (slot=%d, gate=#%d): status=%s bias=%s frames=%d",
		rec.PassID, rec.Callsign, rec.SlotIndex, rec.GateID, rec.Status, biasTxt, rec.FrameCount)

	s.broadcastWS("pass_added", map[string]any{
		"pass":  summary,
		"stats": statsSnap,
	})
}

func (s *Server) syncStatusWithLAN() SyncStatus {
	st := s.client.Status()
	s.mu.RLock()
	st.LanURLs = append([]string(nil), s.lanURLs...)
	s.mu.RUnlock()
	return st
}

func (s *Server) buildStateSnapshot() map[string]any {
	if s.cfg.SyncEngineNow != nil && s.IsEnabled() {
		s.cfg.SyncEngineNow()
	}
	s.mu.RLock()
	summaries := make([]PassSummary, 0, len(s.passes))
	for i := len(s.passes) - 1; i >= 0; i-- {
		summaries = append(summaries, SummaryOf(s.passes[i]))
	}
	out := map[string]any{
		"version":  s.cfg.Version,
		"enabled":  s.enabled,
		"embedded": s.cfg.EmbeddedMode,
		"gate":     s.gate,
		"camera":   s.camCfg,
		"link":     s.linkCfg,
		"camInfo":  s.cam.Status(),
		"sync":     s.syncStatusWithLAN(),
		"stats":    s.stats,
		"passes":   summaries,
	}
	s.mu.RUnlock()
	return out
}

// Handler returns the complete `:18095` HTTP + WebSocket handler.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	s.RegisterAPIRoutes(mux)

	if s.cfg.StaticFS == nil {
		return withCORS(mux)
	}

	fileServer := http.FileServer(http.FS(s.cfg.StaticFS))
	combined := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/v1/") {
			mux.ServeHTTP(w, r)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		clean := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
		if clean == "" {
			clean = "index.html"
		}
		if _, err := fs.Stat(s.cfg.StaticFS, clean); err != nil && !strings.Contains(path.Base(clean), ".") {
			if idx, rErr := fs.ReadFile(s.cfg.StaticFS, "index.html"); rErr == nil {
				w.Header().Set("Content-Type", "text/html; charset=utf-8")
				_, _ = w.Write(idx)
				return
			}
		}
		fileServer.ServeHTTP(w, r)
	})
	return withCORS(combined)
}

// RegisterAPIRoutes mounts `/v1/gatecam/*` onto `mux`.
func (s *Server) RegisterAPIRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /v1/gatecam/state", s.handleGetState)
	mux.HandleFunc("GET /v1/gatecam/enabled", s.handleGetEnabled)
	mux.HandleFunc("PUT /v1/gatecam/enabled", s.handlePutEnabled)
	mux.HandleFunc("PUT /v1/gatecam/gate", s.handlePutGate)
	mux.HandleFunc("PUT /v1/gatecam/camera", s.handlePutCamera)
	mux.HandleFunc("POST /v1/gatecam/camera:focus", s.handlePostFocus)
	mux.HandleFunc("PUT /v1/gatecam/link", s.handlePutLink)
	mux.HandleFunc("POST /v1/gatecam/link:discover", s.handleDiscoverLink)
	mux.HandleFunc("GET /v1/gatecam/bridges", s.handleDiscoverCamBridges)
	mux.HandleFunc("GET /v1/gatecam/preview.jpg", s.handlePreviewJPEG)

	mux.HandleFunc("GET /v1/gatecam/passes", s.handleListPasses)
	mux.HandleFunc("POST /v1/gatecam/passes:clear", s.handleClearPasses)
	mux.HandleFunc("GET /v1/gatecam/passes/{passId}", s.handleGetPassOrCustom)
	mux.HandleFunc("DELETE /v1/gatecam/passes/{passId}", s.handleDeletePass)
	mux.HandleFunc("POST /v1/gatecam/passes/{passId}", s.handlePassAction)
	mux.HandleFunc("GET /v1/gatecam/passes/{passId}/thumb.jpg", s.handlePassThumb)
	mux.HandleFunc("GET /v1/gatecam/passes/{passId}/frames/{frameFile}", s.handlePassFrameJPEG)

	mux.HandleFunc("POST /v1/gatecam/dev:simulatePass", s.handleDevSimulatePass)

	mux.HandleFunc("GET /v1/gatecam/report.json", s.handleReportJSON)
	mux.HandleFunc("GET /v1/gatecam/report.csv", s.handleReportCSV)
	mux.HandleFunc("GET /v1/gatecam/export.zip", s.handleExportZIP)
	mux.HandleFunc("GET /v1/gatecam/ws", s.handleWS)
}

func (s *Server) handleGetState(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, s.buildStateSnapshot())
}

func (s *Server) handleDiscoverCamBridges(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 600*time.Millisecond)
	defer cancel()
	bridges := DiscoverCamBridges(ctx, DefaultCamBridgePort)
	if bridges == nil {
		bridges = []CamBridgeDevice{}
	}
	usbDevs := DiscoverV4L2Devices()
	if usbDevs == nil {
		usbDevs = []V4L2DeviceInfo{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"bridges":    bridges,
		"usbDevices": usbDevs,
	})
}

func (s *Server) handleGetEnabled(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"enabled":  s.IsEnabled(),
		"embedded": s.cfg.EmbeddedMode,
	})
}

func (s *Server) handlePutEnabled(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Enabled bool `json:"enabled"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	s.SetEnabled(body.Enabled)
	writeJSON(w, http.StatusOK, s.buildStateSnapshot())
}

func (s *Server) handlePutGate(w http.ResponseWriter, r *http.Request) {
	var next GateLine
	if err := json.NewDecoder(io.LimitReader(r.Body, 16384)).Decode(&next); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	next.P1X = clamp01(next.P1X)
	next.P1Y = clamp01(next.P1Y)
	next.P2X = clamp01(next.P2X)
	next.P2Y = clamp01(next.P2Y)
	if next.DirSign >= 0 {
		next.DirSign = 1
	} else {
		next.DirSign = -1
	}
	if next.BandHalfWidthNorm <= 0.04 || next.BandHalfWidthNorm > 0.45 {
		next.BandHalfWidthNorm = 0.18
	}
	s.mu.Lock()
	s.gate = next
	s.saveSettingsLocked()
	s.mu.Unlock()
	snap := s.buildStateSnapshot()
	s.broadcastWS("status", snap)
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handlePutCamera(w http.ResponseWriter, r *http.Request) {
	s.mu.RLock()
	next := s.camCfg
	s.mu.RUnlock()
	if err := json.NewDecoder(io.LimitReader(r.Body, 16384)).Decode(&next); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if next.LookbackHalfMs < 150 {
		next.LookbackHalfMs = 450
	}
	if next.MotionModel == "" {
		next.MotionModel = "mog2"
	}
	if next.Sensitivity <= 0 {
		next.Sensitivity = 16
	}
	st, err := s.cam.Configure(next)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	s.mu.Lock()
	s.camCfg = next
	s.camCfg.FocusLocked = st.FocusLocked
	if st.FocusMode != "" {
		s.camCfg.FocusMode = st.FocusMode
	}
	if st.ZoomRatio > 0 {
		s.camCfg.ZoomRatio = st.ZoomRatio
	}
	s.saveSettingsLocked()
	s.mu.Unlock()
	snap := s.buildStateSnapshot()
	s.broadcastWS("status", snap)
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handlePostFocus(w http.ResponseWriter, r *http.Request) {
	var body struct {
		X float64 `json:"x"`
		Y float64 `json:"y"`
	}
	_ = json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
	if body.X == 0 && body.Y == 0 {
		s.mu.RLock()
		body.X = (s.gate.P1X + s.gate.P2X) * 0.5
		body.Y = (s.gate.P1Y + s.gate.P2Y) * 0.5
		s.mu.RUnlock()
	}
	if err := s.cam.TriggerFocusLock(clamp01(body.X), clamp01(body.Y)); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	st := s.cam.Status()
	s.mu.Lock()
	s.camCfg.FocusLocked = st.FocusLocked
	if st.FocusMode != "" {
		s.camCfg.FocusMode = st.FocusMode
	}
	s.saveSettingsLocked()
	s.mu.Unlock()
	snap := s.buildStateSnapshot()
	s.broadcastWS("status", snap)
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handlePutLink(w http.ResponseWriter, r *http.Request) {
	var next LinkConfig
	if err := json.NewDecoder(io.LimitReader(r.Body, 16384)).Decode(&next); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if strings.TrimSpace(next.SlapRFURL) == "" {
		next.SlapRFURL = "http://127.0.0.1:18090"
	}
	s.mu.Lock()
	lanChanged := s.linkCfg.ExposeLAN != next.ExposeLAN
	s.linkCfg = next
	s.saveSettingsLocked()
	s.mu.Unlock()

	if lanChanged && s.cfg.OnLanChanged != nil {
		if urls, err := s.cfg.OnLanChanged(next.ExposeLAN); err == nil {
			s.SetLanURLs(urls)
		}
	}
	s.client.UpdateConfig(next)
	snap := s.buildStateSnapshot()
	s.broadcastWS("status", snap)
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleDiscoverLink(w http.ResponseWriter, r *http.Request) {
	var body struct {
		HintURL   string `json:"hintUrl"`
		BasicAuth string `json:"basicAuth"`
	}
	_ = json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)

	s.mu.RLock()
	auth := body.BasicAuth
	if auth == "" {
		auth = s.linkCfg.BasicAuth
	}
	s.mu.RUnlock()

	var candidates []string
	seen := make(map[string]bool)
	addCand := func(raw string) {
		c := strings.TrimRight(strings.TrimSpace(raw), "/")
		if c != "" && !seen[c] {
			seen[c] = true
			candidates = append(candidates, c)
		}
	}

	addCand("http://127.0.0.1:18090")
	addCand("http://127.0.0.1:8090")
	if strings.TrimSpace(s.cfg.DefaultLink) != "" {
		addCand(s.cfg.DefaultLink)
	}
	if rawHint := strings.TrimSpace(body.HintURL); rawHint != "" {
		if !strings.Contains(rawHint, "://") {
			rawHint = "http://" + rawHint
		}
		if u, err := url.Parse(rawHint); err == nil && u.Hostname() != "" {
			scheme := u.Scheme
			if scheme == "" {
				scheme = "http"
			}
			host := u.Hostname()
			addCand(fmt.Sprintf("%s://%s:18090", scheme, host))
			addCand(fmt.Sprintf("%s://%s:8090", scheme, host))
			if p := u.Port(); p != "" && p != "18090" && p != "8090" {
				addCand(fmt.Sprintf("%s://%s:%s", scheme, host, p))
			}
		}
	}

	okVec := make([]bool, len(candidates))
	hc := &http.Client{Timeout: 750 * time.Millisecond}
	var wg sync.WaitGroup
	for idx, cand := range candidates {
		wg.Add(1)
		go func(i int, base string) {
			defer wg.Done()
			req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, base+"/v1/status?lite=1", nil)
			if err != nil {
				return
			}
			if strings.TrimSpace(auth) != "" {
				req.Header.Set("Authorization", basicAuthHeaderVal(auth))
			}
			resp, err := hc.Do(req)
			if err != nil {
				return
			}
			b, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				return
			}
			var st struct {
				ServerTimestampUs uint64 `json:"serverTimestampUs"`
			}
			if json.Unmarshal(b, &st) == nil && st.ServerTimestampUs > 0 {
				okVec[i] = true
			}
		}(idx, cand)
	}
	wg.Wait()

	foundURL := ""
	for i, ok := range okVec {
		if ok {
			foundURL = candidates[i]
			break
		}
	}

	if foundURL != "" {
		s.mu.Lock()
		s.linkCfg.SlapRFURL = foundURL
		if body.BasicAuth != "" {
			s.linkCfg.BasicAuth = body.BasicAuth
		}
		nextLink := s.linkCfg
		s.saveSettingsLocked()
		s.mu.Unlock()
		s.client.UpdateConfig(nextLink)
	}

	snap := s.buildStateSnapshot()
	if foundURL != "" {
		s.broadcastWS("status", snap)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"found":     foundURL != "",
		"slaprfUrl": foundURL,
		"state":     snap,
	})
}

func (s *Server) handlePreviewJPEG(w http.ResponseWriter, _ *http.Request) {
	jpg, _, err := s.cam.LatestPreviewJPEG()
	if err != nil || len(jpg) == 0 {
		http.NotFound(w, nil)
		return
	}
	w.Header().Set("Content-Type", "image/jpeg")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(jpg)
}

func (s *Server) handleListPasses(w http.ResponseWriter, _ *http.Request) {
	s.mu.RLock()
	summaries := make([]PassSummary, 0, len(s.passes))
	for i := len(s.passes) - 1; i >= 0; i-- {
		summaries = append(summaries, SummaryOf(s.passes[i]))
	}
	st := s.stats
	s.mu.RUnlock()
	writeJSON(w, http.StatusOK, map[string]any{"passes": summaries, "stats": st})
}

func (s *Server) handleClearPasses(w http.ResponseWriter, _ *http.Request) {
	s.mu.Lock()
	s.passes = nil
	s.passByID = make(map[int]*PassRecord)
	s.nextPassID = 0
	s.stats = RecomputeLapsAndStats(nil)
	if dir := s.burstsDir(); dir != "" {
		_ = os.RemoveAll(dir)
	}
	s.mu.Unlock()
	snap := s.buildStateSnapshot()
	s.broadcastWS("status", snap)
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) deletePassByID(id int) (map[string]any, bool) {
	s.mu.Lock()
	if s.passByID[id] == nil {
		s.mu.Unlock()
		return nil, false
	}
	delete(s.passByID, id)
	filtered := s.passes[:0]
	for _, item := range s.passes {
		if item.PassID != id {
			filtered = append(filtered, item)
		}
	}
	s.passes = filtered
	if dir := s.burstsDir(); dir != "" {
		if matches, err := filepath.Glob(filepath.Join(dir, fmt.Sprintf("pass_%03d_*.jpg", id))); err == nil {
			for _, m := range matches {
				_ = os.Remove(m)
			}
		}
	}
	s.stats = RecomputeLapsAndStats(s.passes)
	s.mu.Unlock()

	snap := s.buildStateSnapshot()
	s.broadcastWS("status", snap)
	return snap, true
}

func (s *Server) handleDeletePass(w http.ResponseWriter, r *http.Request) {
	raw := strings.TrimSpace(r.PathValue("passId"))
	id, err := strconv.Atoi(raw)
	if err != nil || id <= 0 {
		writeErr(w, http.StatusBadRequest, "invalid passId")
		return
	}
	snap, ok := s.deletePassByID(id)
	if !ok {
		writeErr(w, http.StatusNotFound, "pass not found")
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleGetPassOrCustom(w http.ResponseWriter, r *http.Request) {
	raw := strings.TrimSpace(r.PathValue("passId"))
	id, err := strconv.Atoi(raw)
	if err != nil || id <= 0 {
		writeErr(w, http.StatusBadRequest, "invalid passId")
		return
	}
	s.refreshPassRSSITrace(id)
	s.mu.RLock()
	p := s.passByID[id]
	s.mu.RUnlock()
	if p == nil {
		writeErr(w, http.StatusNotFound, "pass not found")
		return
	}
	writeJSON(w, http.StatusOK, p)
}

func (s *Server) handlePassAction(w http.ResponseWriter, r *http.Request) {
	raw := strings.TrimSpace(r.PathValue("passId"))
	idStr, verb, ok := strings.Cut(raw, ":")
	if !ok {
		writeErr(w, http.StatusMethodNotAllowed, "POST requires :pin, :restoreAuto, :exclude, or :delete")
		return
	}
	id, err := strconv.Atoi(idStr)
	if err != nil || id <= 0 {
		writeErr(w, http.StatusBadRequest, "invalid passId")
		return
	}
	if verb == "delete" {
		snap, deleted := s.deletePassByID(id)
		if !deleted {
			writeErr(w, http.StatusNotFound, "pass not found")
			return
		}
		writeJSON(w, http.StatusOK, snap)
		return
	}

	s.mu.Lock()
	p := s.passByID[id]
	if p == nil {
		s.mu.Unlock()
		writeErr(w, http.StatusNotFound, "pass not found")
		return
	}

	switch verb {
	case "pin":
		var body struct {
			FrameIdx int      `json:"frameIdx"`
			X        *float64 `json:"x,omitempty"`
			Y        *float64 `json:"y,omitempty"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err != nil {
			s.mu.Unlock()
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		if body.FrameIdx < 0 || body.FrameIdx >= len(p.Frames) {
			s.mu.Unlock()
			writeErr(w, http.StatusBadRequest, "frameIdx out of range")
			return
		}
		idx := body.FrameIdx
		jpegs := make([][]byte, len(p.Frames))
		for k := range p.Frames {
			jpegs[k] = s.readPassFrameJPEG(p, k, false)
		}
		RetrackFromManualPin(p, jpegs, idx, body.X, body.Y, 0, s.camCfg.RollingShutterComp)
		if len(jpegs[idx]) > 0 {
			p.ThumbJPEG = jpegs[idx]
		}
		s.persistPassKeyframes(p)

	case "restoreAuto", "auto":
		p.ManualFrameIdx = nil
		if p.AutoStatus != PassStatusAuto {
			// Attempt retroactive auto-solve across stored frame JPEGs using updated YCbCr + multi-track solver
			jpegs := make([][]byte, len(p.Frames))
			avail := 0
			for k := range p.Frames {
				jpegs[k] = s.readPassFrameJPEG(p, k, false)
				if len(jpegs[k]) > 0 {
					avail++
				}
			}
			if avail >= 5 {
				extra := ExtractMotionCandidatesFromJPEGs(jpegs, 10.0)
				for k := range p.Frames {
					if k < len(extra) && len(extra[k]) > 0 {
						p.Frames[k].Candidates = extra[k]
						p.Frames[k].HasBlob = true
						p.Frames[k].BlobCX = extra[k][0].CX
						p.Frames[k].BlobCY = extra[k][0].CY
						p.Frames[k].BlobBoxX = extra[k][0].BoxX
						p.Frames[k].BlobBoxY = extra[k][0].BoxY
						p.Frames[k].BlobBoxW = extra[k][0].BoxW
						p.Frames[k].BlobBoxH = extra[k][0].BoxH
						p.Frames[k].BlobAreaPx = extra[k][0].AreaPx
					}
				}
				var offUs int64
				for _, f := range p.Frames {
					if f.FrameTimestampUs > 0 && f.SensorTimestampNs > 0 {
						offUs = int64(f.FrameTimestampUs) - (f.SensorTimestampNs+f.ExposureTimeNs/2)/1000
						break
					}
				}
				gate := p.GateSnapshot
				if gate.P1X == 0 && gate.P2X == 0 {
					gate = s.gate
				}
				SolveLookback(p, p.Frames, gate, offUs, s.camCfg.RollingShutterComp)
			}
		}
		p.Status = p.AutoStatus
		p.CamTimestampUs = p.AutoCamTimestampUs
		p.CrossingFrameIdx = p.AutoCrossingFrameIdx
		if p.CrossingFrameIdx >= 0 && p.CrossingFrameIdx < len(p.Frames) {
			if jpg := s.readPassFrameJPEG(p, p.CrossingFrameIdx, false); len(jpg) > 0 {
				p.ThumbJPEG = jpg
			}
		}
		populatePassBias(p, estimateFramePeriodMs(p.Frames))
		s.persistPassKeyframes(p)

	case "exclude":
		var body struct {
			Excluded bool `json:"excluded"`
		}
		_ = json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
		if body.Excluded {
			p.Status = PassStatusExcluded
		} else if p.ManualFrameIdx != nil {
			p.Status = PassStatusManual
		} else {
			p.Status = p.AutoStatus
		}
		populatePassBias(p, estimateFramePeriodMs(p.Frames))

	default:
		s.mu.Unlock()
		writeErr(w, http.StatusNotFound, "unknown pass action "+verb)
		return
	}

	s.stats = RecomputeLapsAndStats(s.passes)
	passCopy := *p
	statsSnap := s.stats
	summary := SummaryOf(p)
	s.mu.Unlock()

	s.broadcastWS("pass_updated", map[string]any{
		"pass":  summary,
		"stats": statsSnap,
	})
	writeJSON(w, http.StatusOK, map[string]any{
		"pass":  passCopy,
		"stats": statsSnap,
	})
}

func (s *Server) handlePassThumb(w http.ResponseWriter, r *http.Request) {
	id, _ := strconv.Atoi(r.PathValue("passId"))
	s.mu.RLock()
	p := s.passByID[id]
	var jpg []byte
	if p != nil {
		jpg = s.readPassThumbJPEG(p)
	}
	s.mu.RUnlock()
	if len(jpg) == 0 {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "image/jpeg")
	w.Header().Set("Cache-Control", "public, max-age=3600")
	_, _ = w.Write(jpg)
}

func (s *Server) handlePassFrameJPEG(w http.ResponseWriter, r *http.Request) {
	id, _ := strconv.Atoi(r.PathValue("passId"))
	frameFile := strings.TrimSuffix(r.PathValue("frameFile"), ".jpg")
	idx, err := strconv.Atoi(frameFile)
	if err != nil || idx < 0 {
		http.NotFound(w, r)
		return
	}
	wantMask := r.URL.Query().Get("mask") == "1"

	s.mu.RLock()
	p := s.passByID[id]
	var jpg []byte
	if p != nil && idx < len(p.Frames) {
		jpg = s.readPassFrameJPEG(p, idx, wantMask)
	}
	s.mu.RUnlock()
	if len(jpg) == 0 {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "image/jpeg")
	w.Header().Set("Cache-Control", "public, max-age=3600")
	_, _ = w.Write(jpg)
}

func (s *Server) handleDevSimulatePass(w http.ResponseWriter, _ *http.Request) {
	nowUs := uint64(s.cam.CurrentSensorClockNs() / 1000)
	s.mu.RLock()
	seq := s.nextPassID + 1
	gate := s.gate
	camCfg := s.camCfg
	s.mu.RUnlock()

	ev := domain.GateCrossingEvent{
		EventID:           uint64(1000 + seq),
		GateID:            1,
		GateName:          "Start / Finish",
		IsStartFinish:     true,
		SlotIndex:         1,
		Callsign:          "VORTEX",
		FrequencyMHz:      5658,
		TimestampUs:       nowUs,
		PeakRSSIDbm:       -44.5,
		HoldMs:            185,
		EstimatedSpeedMph: 48.5,
	}
	s.processCrossingLookback(ev, gate, camCfg, camCfg.LookbackHalfMs, 0)
	writeJSON(w, http.StatusOK, s.buildStateSnapshot())
}

func (s *Server) handleReportJSON(w http.ResponseWriter, _ *http.Request) {
	rep, _ := s.buildVerificationReport(time.Now().UTC().Format(time.RFC3339))
	w.Header().Set("Content-Disposition", `attachment; filename="gatecam-report.json"`)
	writeJSON(w, http.StatusOK, rep)
}

func (s *Server) handleReportCSV(w http.ResponseWriter, _ *http.Request) {
	csvBytes := s.encodePassesCSV()
	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Header().Set("Content-Disposition", `attachment; filename="gatecam-passes.csv"`)
	_, _ = w.Write(csvBytes)
}

func (s *Server) handleExportZIP(w http.ResponseWriter, r *http.Request) {
	zipBytes, err := s.BuildVerificationZIP()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", `attachment; filename="gatecam-verification.zip"`)
	_, _ = w.Write(zipBytes)
}

func (s *Server) burstsDir() string {
	if s.cfg.DataDir == "" {
		return ""
	}
	return filepath.Join(s.cfg.DataDir, "bursts")
}

func retainedKeyframeIndices(p *PassRecord) []int {
	if p == nil || len(p.Frames) == 0 {
		return nil
	}
	seen := make(map[int]bool)
	addSpan := func(center, half int) {
		for d := -half; d <= half; d++ {
			k := center + d
			if k >= 0 && k < len(p.Frames) {
				seen[k] = true
			}
		}
	}
	// Retain the entire solved entry-to-exit drone trajectory (+8 frame lead-in/lead-out) so exports
	// and disk-backed bursts preserve the complete flight across the frame.
	firstTrack := -1
	lastTrack := -1
	for i, f := range p.Frames {
		if f.OnTrack {
			if firstTrack < 0 {
				firstTrack = i
			}
			lastTrack = i
		}
	}
	if firstTrack >= 0 && lastTrack >= firstTrack {
		s := firstTrack - 8
		if s < 0 {
			s = 0
		}
		e := lastTrack + 8
		if e >= len(p.Frames) {
			e = len(p.Frames) - 1
		}
		for k := s; k <= e; k++ {
			seen[k] = true
		}
	}
	addSpan(p.CrossingFrameIdx, 24)
	if p.AutoStatus == PassStatusAuto {
		addSpan(p.AutoCrossingFrameIdx, 24)
	}
	addSpan(p.RFNearestFrameIdx, 8)
	if p.ManualFrameIdx != nil {
		addSpan(*p.ManualFrameIdx, 24)
	}
	if len(seen) == 0 {
		return nil
	}
	minK, maxK := len(p.Frames), -1
	for k := range seen {
		if k < minK {
			minK = k
		}
		if k > maxK {
			maxK = k
		}
	}
	// Fill any interior gap between RF/Auto/Manual spans so exported DVR clips play back contiguously without jumps.
	if maxK > minK && maxK-minK <= 180 {
		for k := minK; k <= maxK; k++ {
			seen[k] = true
		}
	}
	out := make([]int, 0, len(seen))
	for k := range seen {
		out = append(out, k)
	}
	sort.Ints(out)
	return out
}

func (s *Server) persistPassKeyframes(p *PassRecord) {
	dir := s.burstsDir()
	if dir == "" || p == nil || p.PassID <= 0 {
		return
	}
	_ = os.MkdirAll(dir, 0o755)
	if len(p.ThumbJPEG) > 0 {
		thumbPath := filepath.Join(dir, fmt.Sprintf("pass_%03d_thumb.jpg", p.PassID))
		_ = os.WriteFile(thumbPath, p.ThumbJPEG, 0o644)
	}
	for _, k := range retainedKeyframeIndices(p) {
		if len(p.Frames[k].JPEG) == 0 {
			continue
		}
		framePath := filepath.Join(dir, fmt.Sprintf("pass_%03d_frame_%03d.jpg", p.PassID, k))
		if _, err := os.Stat(framePath); err != nil {
			_ = os.WriteFile(framePath, p.Frames[k].JPEG, 0o644)
		}
	}
}

func (s *Server) readPassThumbJPEG(p *PassRecord) []byte {
	if p == nil {
		return nil
	}
	if len(p.ThumbJPEG) > 0 {
		return p.ThumbJPEG
	}
	if dir := s.burstsDir(); dir != "" && p.PassID > 0 {
		if b, err := os.ReadFile(filepath.Join(dir, fmt.Sprintf("pass_%03d_thumb.jpg", p.PassID))); err == nil && len(b) > 0 {
			return b
		}
	}
	return nil
}

func (s *Server) readPassFrameJPEG(p *PassRecord, idx int, wantMask bool) []byte {
	if p == nil || idx < 0 || idx >= len(p.Frames) {
		return nil
	}
	if wantMask {
		return p.Frames[idx].MaskJPEG
	}
	if len(p.Frames[idx].JPEG) > 0 {
		return p.Frames[idx].JPEG
	}
	if dir := s.burstsDir(); dir != "" && p.PassID > 0 {
		if b, err := os.ReadFile(filepath.Join(dir, fmt.Sprintf("pass_%03d_frame_%03d.jpg", p.PassID, idx))); err == nil && len(b) > 0 {
			return b
		}
	}
	return nil
}

func sanitizeFileToken(raw string) string {
	var b strings.Builder
	for _, r := range raw {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		}
	}
	if b.Len() == 0 {
		return "PILOT"
	}
	return b.String()
}

type zipAsset struct {
	name string
	data []byte
}

func (s *Server) buildVerificationReport(generatedAtUtc string) (map[string]any, []zipAsset) {
	if s.client != nil {
		s.mu.RLock()
		ids := make([]int, 0, len(s.passes))
		for _, p := range s.passes {
			ids = append(ids, p.PassID)
		}
		s.mu.RUnlock()
		for _, id := range ids {
			s.refreshPassRSSITrace(id)
		}
	}
	snap := s.buildStateSnapshot()
	syncSt := s.syncStatusWithLAN()

	s.mu.RLock()
	evidence := make([]EvidencePass, 0, len(s.passes))
	var assets []zipAsset

	for _, p := range s.passes {
		ep := EvidencePass{
			PassSummary:          SummaryOf(p),
			EventID:              p.EventID,
			AutoStatus:           p.AutoStatus,
			MotionModel:          p.MotionModel,
			GateSnapshot:         p.GateSnapshot,
			AutoCamTimestampUs:   p.AutoCamTimestampUs,
			AutoCrossingFrameIdx: p.AutoCrossingFrameIdx,
			AutoFractionalFrame:  p.AutoFractionalFrame,
			RFNearestFrameIdx:    p.RFNearestFrameIdx,
			FlowSpeedPxPerFr:     p.FlowSpeedPxPerFr,
			BlobAreaPx:           p.BlobAreaPx,
		}
		if p.ManualFrameIdx != nil {
			mv := *p.ManualFrameIdx
			ep.ManualFrameIdx = &mv
		}
		if len(p.RSSITrace) > 0 {
			ep.RSSITrace = append([]RSSISample(nil), p.RSSITrace...)
		}

		if thumb := s.readPassThumbJPEG(p); len(thumb) > 0 {
			thumbName := fmt.Sprintf("passes/pass_%03d_%s_crossing.jpg", p.PassID, sanitizeFileToken(p.Callsign))
			ep.CrossingThumbFile = thumbName
			assets = append(assets, zipAsset{name: thumbName, data: thumb})
		}

		indices := retainedKeyframeIndices(p)
		for _, k := range indices {
			jpg := s.readPassFrameJPEG(p, k, false)
			frameFile := ""
			if len(jpg) > 0 {
				frameFile = fmt.Sprintf("passes/pass_%03d_frame_%03d.jpg", p.PassID, k)
				assets = append(assets, zipAsset{name: frameFile, data: jpg})
			}
			obs := p.Frames[k]
			obs.JPEG = nil
			obs.MaskJPEG = nil
			ep.Frames = append(ep.Frames, EvidenceFrame{
				FrameObservation: obs,
				FrameFile:        frameFile,
			})
		}
		evidence = append(evidence, ep)
	}
	s.mu.RUnlock()

	snap["schemaVersion"] = 1
	snap["generatedAtUtc"] = generatedAtUtc
	snap["provenance"] = syncSt.Provenance
	snap["evidencePasses"] = evidence
	return snap, assets
}

// BuildVerificationZIP packages `gatecam-report.json`, `gatecam-passes.csv`, all retained pass
// crossing & bracketing frame JPEGs, and a sorted `SHA256SUMS` digest manifest into an export `.zip`.
func (s *Server) BuildVerificationZIP() ([]byte, error) {
	return s.buildVerificationZIPAt(time.Now().UTC().Format(time.RFC3339))
}

func (s *Server) buildVerificationZIPAt(generatedAtUtc string) ([]byte, error) {
	rep, assets := s.buildVerificationReport(generatedAtUtc)
	repBytes, err := json.MarshalIndent(rep, "", "  ")
	if err != nil {
		return nil, err
	}
	csvBytes := s.encodePassesCSV()

	allFiles := make([]zipAsset, 0, 2+len(assets))
	allFiles = append(allFiles,
		zipAsset{name: "gatecam-report.json", data: repBytes},
		zipAsset{name: "gatecam-passes.csv", data: csvBytes},
	)
	allFiles = append(allFiles, assets...)

	modTime := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	if t, pErr := time.Parse(time.RFC3339, generatedAtUtc); pErr == nil {
		modTime = t.UTC()
	}

	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)

	type sumEntry struct {
		name string
		hex  string
	}
	sums := make([]sumEntry, 0, len(allFiles))

	for _, item := range allFiles {
		hdr := &zip.FileHeader{
			Name:     item.name,
			Method:   zip.Deflate,
			Modified: modTime,
		}
		if strings.HasSuffix(item.name, ".jpg") {
			// JPEGs are already compressed; Store avoids CPU overhead and allows zero-copy browser slicing
			hdr.Method = zip.Store
		}
		w, cErr := zw.CreateHeader(hdr)
		if cErr != nil {
			_ = zw.Close()
			return nil, cErr
		}
		if _, wErr := w.Write(item.data); wErr != nil {
			_ = zw.Close()
			return nil, wErr
		}
		digest := sha256.Sum256(item.data)
		sums = append(sums, sumEntry{
			name: item.name,
			hex:  hex.EncodeToString(digest[:]),
		})
	}

	sort.Slice(sums, func(i, j int) bool { return sums[i].name < sums[j].name })
	var sumBuf strings.Builder
	for _, se := range sums {
		sumBuf.WriteString(se.hex)
		sumBuf.WriteString("  ")
		sumBuf.WriteString(se.name)
		sumBuf.WriteByte('\n')
	}
	sumHdr := &zip.FileHeader{
		Name:     "SHA256SUMS",
		Method:   zip.Deflate,
		Modified: modTime,
	}
	sw, cErr := zw.CreateHeader(sumHdr)
	if cErr != nil {
		_ = zw.Close()
		return nil, cErr
	}
	if _, wErr := sw.Write([]byte(sumBuf.String())); wErr != nil {
		_ = zw.Close()
		return nil, wErr
	}

	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func (s *Server) encodePassesCSV() []byte {
	var buf bytes.Buffer
	cw := csv.NewWriter(&buf)
	_ = cw.Write([]string{
		"passId", "createdAt", "callsign", "slotIndex", "gateId", "status", "confidence",
		"peakRssiDbm", "holdMs", "estimatedSpeedMph", "rfTimestampUs", "camTimestampUs",
		"gateBiasMs", "gateBiasFrames", "spatialBiasCm", "lapNumber", "lapRfSec", "lapCamSec", "lapDeltaMs",
	})
	s.mu.RLock()
	for _, p := range s.passes {
		_ = cw.Write([]string{
			strconv.Itoa(p.PassID),
			p.CreatedAt,
			p.Callsign,
			strconv.Itoa(p.SlotIndex),
			strconv.Itoa(int(p.GateID)),
			string(p.Status),
			fmt.Sprintf("%.2f", p.Confidence),
			fmt.Sprintf("%.1f", p.PeakRSSIDbm),
			fmt.Sprintf("%.1f", p.HoldMs),
			fmt.Sprintf("%.1f", p.EstimatedSpeedMph),
			strconv.FormatUint(p.RFTimestampUs, 10),
			strconv.FormatUint(p.CamTimestampUs, 10),
			optFloatStr(p.GateBiasMs, "%.2f"),
			optFloatStr(p.GateBiasFrames, "%.2f"),
			optFloatStr(p.SpatialBiasCm, "%.1f"),
			strconv.Itoa(p.LapNumber),
			optFloatStr(p.LapRFSec, "%.4f"),
			optFloatStr(p.LapCamSec, "%.4f"),
			optFloatStr(p.LapDeltaMs, "%.2f"),
		})
	}
	s.mu.RUnlock()
	cw.Flush()
	return buf.Bytes()
}

func (s *Server) hasWSClients() bool {
	s.wsMu.RLock()
	n := len(s.wsClients)
	s.wsMu.RUnlock()
	return n > 0
}

func (s *Server) broadcastWS(evType string, payload any) {
	if !s.hasWSClients() {
		return
	}
	b, err := json.Marshal(map[string]any{"type": evType, "payload": payload})
	if err != nil {
		return
	}
	s.wsMu.RLock()
	for cl := range s.wsClients {
		select {
		case cl.ch <- b:
		default:
			select {
			case <-cl.ch:
			default:
			}
			select {
			case cl.ch <- b:
			default:
			}
		}
	}
	s.wsMu.RUnlock()
}

func (s *Server) handleWS(w http.ResponseWriter, r *http.Request) {
	ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	defer func() { _ = ws.CloseNow() }()

	sub := &wsSubscriber{ch: make(chan []byte, 64)}
	s.wsMu.Lock()
	s.wsClients[sub] = struct{}{}
	s.wsMu.Unlock()
	defer func() {
		s.wsMu.Lock()
		delete(s.wsClients, sub)
		s.wsMu.Unlock()
	}()

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	go func() {
		defer cancel()
		for {
			if _, _, rErr := ws.Read(ctx); rErr != nil {
				return
			}
		}
	}()

	if initBytes, mErr := json.Marshal(map[string]any{"type": "status", "payload": s.buildStateSnapshot()}); mErr == nil {
		wCtx, wCancel := context.WithTimeout(ctx, 3*time.Second)
		_ = ws.Write(wCtx, websocket.MessageText, initBytes)
		wCancel()
	}

	ping := time.NewTicker(20 * time.Second)
	defer ping.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case msg := <-sub.ch:
			wCtx, wCancel := context.WithTimeout(ctx, 3*time.Second)
			err := ws.Write(wCtx, websocket.MessageText, msg)
			wCancel()
			if err != nil {
				return
			}
		case <-ping.C:
			pCtx, pCancel := context.WithTimeout(ctx, 3*time.Second)
			err := ws.Ping(pCtx)
			pCancel()
			if err != nil {
				return
			}
		}
	}
}

// LocalIPv4URLs returns `http://<lan-ip>:<port>` strings for active private IPv4 interfaces,
// falling back to a connectionless UDP route lookup on Android 11+ where SELinux restricts netlink.
func LocalIPv4URLs(port int) []string {
	if port <= 0 {
		return nil
	}
	pStr := strconv.Itoa(port)
	var out []string
	if ifaces, err := net.Interfaces(); err == nil {
		for _, iface := range ifaces {
			if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
				continue
			}
			addrs, _ := iface.Addrs()
			for _, a := range addrs {
				if ipNet, ok := a.(*net.IPNet); ok {
					ip4 := ipNet.IP.To4()
					if ip4 != nil && ip4.IsPrivate() {
						out = append(out, "http://"+net.JoinHostPort(ip4.String(), pStr))
					}
				}
			}
		}
	}
	if len(out) == 0 {
		if c, err := net.Dial("udp4", "192.0.2.1:80"); err == nil {
			if ua, ok := c.LocalAddr().(*net.UDPAddr); ok && ua.IP != nil && !ua.IP.IsLoopback() {
				if v4 := ua.IP.To4(); v4 != nil {
					out = append(out, "http://"+net.JoinHostPort(v4.String(), pStr))
				}
			}
			_ = c.Close()
		}
	}
	return out
}

func withCORS(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if origin := r.Header.Get("Origin"); origin != "" {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization")
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, code int, msg string) {
	writeJSON(w, code, map[string]string{"error": msg})
}

func optFloatStr(p *float64, format string) string {
	if p == nil {
		return ""
	}
	return fmt.Sprintf(format, *p)
}
