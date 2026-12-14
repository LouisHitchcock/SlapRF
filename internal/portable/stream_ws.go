package portable

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"

	"slaprf/internal/api"
	"slaprf/internal/applog"
	"slaprf/internal/domain"
	"slaprf/internal/gatecam"
	"slaprf/internal/mcp"
	"slaprf/internal/tracker"
)

var errNoOpenUITab = errors.New("no SlapRF browser tab is open; open SlapRF in your browser (for example http://127.0.0.1:8090) so the UI can execute this action")

type wsStreamMsg struct {
	msgType websocket.MessageType
	data    []byte
}

type wsStreamClient struct {
	ch  chan wsStreamMsg
	seq uint64
}

type uiRPCRequestPayload struct {
	RequestID string `json:"requestId"`
	Method    string `json:"method"`
	Params    any    `json:"params,omitempty"`
}

type uiRPCResponsePayload struct {
	RequestID string `json:"requestId"`
	OK        bool   `json:"ok"`
	Result    any    `json:"result,omitempty"`
	Error     string `json:"error,omitempty"`
}

type pendingUIRPC struct {
	owner *wsStreamClient
	ch    chan uiRPCResponsePayload
}

type engineStreamForwarder struct {
	hub         *streamHub
	engine      *tracker.Engine
	appLog      *applog.Logger
	isSimEngine bool
	allow       func() bool

	mu      sync.Mutex
	stateMu sync.Mutex
	pending []domain.TimerTelemetryFrame
	encBuf  []byte
}

func newEngineStreamForwarder(hub *streamHub, engine *tracker.Engine, appLog *applog.Logger, isSimEngine bool, allow func() bool) *engineStreamForwarder {
	f := &engineStreamForwarder{
		hub:         hub,
		engine:      engine,
		appLog:      appLog,
		isSimEngine: isSimEngine,
		allow:       allow,
	}
	engine.Subscribe(f)
	return f
}

func (f *engineStreamForwarder) logPrefix() string {
	if f.isSimEngine {
		return "[SIM]"
	}
	return ""
}

func (f *engineStreamForwarder) flushTelemetry() {
	if !f.hub.hasClients() {
		f.mu.Lock()
		f.pending = f.pending[:0]
		f.mu.Unlock()
		return
	}
	f.mu.Lock()
	if len(f.pending) == 0 {
		f.mu.Unlock()
		return
	}
	rssiCount := domain.MaxPilotSlots
	if f.engine != nil {
		if pc := f.engine.PilotCount(); pc > rssiCount {
			rssiCount = pc
		}
	}
	if rssiCount > domain.MaxPilotPoolSize {
		rssiCount = domain.MaxPilotPoolSize
	}
	f.encBuf = api.EncodeTelemetryBatch(f.encBuf[:0], f.pending, rssiCount)
	payload := append([]byte(nil), f.encBuf...)
	f.pending = f.pending[:0]
	f.mu.Unlock()

	f.hub.broadcast(wsStreamMsg{
		msgType: websocket.MessageBinary,
		data:    payload,
	})
}

func (f *engineStreamForwarder) sendJSON(eventType string, payload any) {
	if f.allow != nil && !f.allow() {
		return
	}
	f.flushTelemetry()
	if !f.hub.hasClients() {
		return
	}
	b, err := json.Marshal(api.StreamEnvelope{
		Type:    eventType,
		Payload: payload,
	})
	if err != nil {
		return
	}
	f.hub.broadcast(wsStreamMsg{
		msgType: websocket.MessageText,
		data:    b,
	})
}

func (f *engineStreamForwarder) OnTelemetryFrame(frame domain.TimerTelemetryFrame) {
	if f.hub.mcpEvents != nil {
		f.hub.mcpEvents.PublishTelemetryFrame(f.isSimEngine, frame)
	}
	if f.allow != nil && !f.allow() {
		return
	}
	if f.hub.gatecam != nil {
		f.hub.gatecam.IngestTelemetryDirect(frame)
	}
	if !f.hub.hasClients() {
		return
	}
	f.mu.Lock()
	f.pending = append(f.pending, frame)
	count := len(f.pending)
	f.mu.Unlock()
	if count >= 4 {
		f.flushTelemetry()
	}
}

func (f *engineStreamForwarder) isAllowed() bool {
	return f.allow == nil || f.allow()
}

func (f *engineStreamForwarder) OnGateCrossing(ev domain.GateCrossingEvent) {
	if f.isAllowed() {
		pfx := f.logPrefix()
		if ev.StartedLap {
			f.appLog.Infof("%s[Crossing] %s (slot=%d) started lap at gate #%d %q (peak=%.1f dBm, eventId=%d)",
				pfx, ev.Callsign, ev.SlotIndex, ev.GateID, ev.GateName, ev.PeakRSSIDbm, ev.EventID)
		} else {
			f.appLog.Debugf("%s[Crossing] %s (slot=%d) crossed gate #%d %q (peak=%.1f dBm, hold=%.0f ms, eventId=%d)",
				pfx, ev.Callsign, ev.SlotIndex, ev.GateID, ev.GateName, ev.PeakRSSIDbm, ev.HoldMs, ev.EventID)
		}
		if f.hub.gatecam != nil {
			f.hub.gatecam.IngestCrossingDirect(ev)
		}
		if f.hub.mcpEvents != nil {
			f.hub.mcpEvents.PublishEngineEvent(f.isSimEngine, "crossing",
				fmt.Sprintf("%s crossed gate #%d %q (peak %.1f dBm)", ev.Callsign, ev.GateID, ev.GateName, ev.PeakRSSIDbm), ev)
		}
	}
	f.sendJSON("crossing", ev)
}

func (f *engineStreamForwarder) OnDetectionFiltered(det domain.FilteredDetection) {
	if f.isAllowed() {
		f.appLog.Debugf("%s[Filter] Rejected detection for %s (slot=%d) at gate #%d: reason=%s peak=%.1f dBm (%s)",
			f.logPrefix(), det.Callsign, det.SlotIndex, det.GateID, det.Reason, det.PeakRSSIDbm, det.Detail)
		if f.hub.mcpEvents != nil {
			f.hub.mcpEvents.PublishEngineEvent(f.isSimEngine, "filtered",
				fmt.Sprintf("filtered %s at gate #%d: %s", det.Callsign, det.GateID, det.Reason), det)
		}
	}
	f.sendJSON("filtered", det)
}

func (f *engineStreamForwarder) OnLapCompleted(lap domain.LapRecord, summaries []domain.PilotTrackSummary) {
	payload := map[string]any{
		"lap":       lap,
		"summaries": summaries,
	}
	if f.isAllowed() {
		f.appLog.Infof("%s[Lap] %s (slot=%d) completed lap #%d in %.3fs (lapId=%d, best=%v)",
			f.logPrefix(), lap.Callsign, lap.SlotIndex, lap.LapNumber, lap.LapTimeSec, lap.LapID, lap.IsBestLap)
		if f.hub.mcpEvents != nil {
			f.hub.mcpEvents.PublishEngineEvent(f.isSimEngine, "lap",
				fmt.Sprintf("%s lap #%d in %.3fs", lap.Callsign, lap.LapNumber, lap.LapTimeSec), payload)
		}
	}
	f.sendJSON("lap", payload)
}

func (f *engineStreamForwarder) OnConfigUpdated(pilots []domain.PilotSlot, gates []domain.TrackGate) {
	f.stateMu.Lock()
	defer f.stateMu.Unlock()
	var timers []domain.DetectedTimer
	if f.engine != nil {
		pilots, gates, _, _, _ = f.engine.StateSnapshot()
		timers = f.engine.DetectedTimersSnapshot()
	}
	payload := map[string]any{
		"pilots": pilots,
		"gates":  gates,
		"timers": timers,
	}
	if f.isAllowed() && f.hub.mcpEvents != nil {
		f.hub.mcpEvents.PublishEngineEvent(f.isSimEngine, "config", "pilots/gates/timers config updated", map[string]any{
			"pilotCount": len(pilots),
			"gateCount":  len(gates),
			"timerCount": len(timers),
		})
	}
	f.sendJSON("config", payload)
}

func (f *engineStreamForwarder) OnRaceUpdated(state domain.RaceTournamentState, eventState domain.EventManagerState, announcement *domain.RaceAnnouncement) {
	f.stateMu.Lock()
	defer f.stateMu.Unlock()
	var serverTsUs uint64
	if f.engine != nil {
		state, eventState, serverTsUs = f.engine.LiveRaceStreamSnapshot()
	}
	if f.isAllowed() {
		if announcement != nil && announcement.Kind != "countdown_prompt" {
			f.appLog.Infof("%s[RaceEvent] kind=%s race=%q (id=%s, heat=%q, pilot=%q) %s",
				f.logPrefix(), announcement.Kind, state.Config.EventName, state.RaceID, announcement.HeatID, announcement.Callsign, announcement.Text)
			if f.hub.mcpEvents != nil {
				f.hub.mcpEvents.PublishEngineEvent(f.isSimEngine, "race", announcement.Text, map[string]any{
					"raceId":       state.RaceID,
					"activeHeatId": state.ActiveHeatID,
					"lifecycle":    state.Lifecycle,
					"announcement": announcement,
				})
			}
		} else if f.hub.mcpEvents != nil {
			f.hub.mcpEvents.NotifyLiveRace()
		}
	}
	f.sendJSON("race", map[string]any{
		"serverTimestampUs": serverTsUs,
		"raceState":         state,
		"eventState":        eventState,
		"announcement":      announcement,
	})
}

func (f *engineStreamForwarder) OnPracticeUpdated(state domain.PracticeManagerState) {
	f.stateMu.Lock()
	defer f.stateMu.Unlock()
	if f.engine != nil {
		state = f.engine.LivePracticeStreamSnapshot()
	}
	if f.isAllowed() && f.hub.mcpEvents != nil {
		f.hub.mcpEvents.PublishEngineEvent(f.isSimEngine, "practice", "practice state updated", map[string]any{
			"activeSessionId":   state.ActiveSessionID,
			"selectedSessionId": state.SelectedSessionID,
			"sessionCount":      len(state.Sessions),
		})
	}
	f.sendJSON("practice", state)
}

func (f *engineStreamForwarder) OnMLUpdated(status domain.MLStatus) {
	f.sendJSON("ml_status", status)
}

type streamHub struct {
	mu            sync.RWMutex
	clients       map[*wsStreamClient]struct{}
	nextClientSeq uint64
	rpcMu         sync.Mutex
	nextRPCSeq    uint64
	pendingRPCs   map[string]pendingUIRPC
	simFwd        *engineStreamForwarder
	realFwd       *engineStreamForwarder
	gatecam       *gatecam.Server
	mcpEvents     *mcp.EventBroker
	stopCh        chan struct{}
	stopOnce      sync.Once
}

func newStreamHub(simEngine, realEngine *tracker.Engine, isSim func() bool, appLog *applog.Logger, gc *gatecam.Server) *streamHub {
	h := &streamHub{
		clients:     make(map[*wsStreamClient]struct{}),
		pendingRPCs: make(map[string]pendingUIRPC),
		gatecam:     gc,
		stopCh:      make(chan struct{}),
	}
	h.simFwd = newEngineStreamForwarder(h, simEngine, appLog, true, isSim)
	h.realFwd = newEngineStreamForwarder(h, realEngine, appLog, false, func() bool { return !isSim() })

	// Flush pending telemetry batches every 12 ms (~83 Hz) so UI graphs and crossing markers
	// update in real time with minimal WebSocket frame overhead.
	go func() {
		ticker := time.NewTicker(12 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-h.stopCh:
				return
			case <-ticker.C:
				if isSim() {
					h.simFwd.flushTelemetry()
				} else {
					h.realFwd.flushTelemetry()
				}
			}
		}
	}()
	return h
}

func (h *streamHub) close() {
	h.stopOnce.Do(func() {
		close(h.stopCh)
	})
}

func (h *streamHub) hasClients() bool {
	return h.clientCount() > 0
}

func (h *streamHub) clientCount() int {
	h.mu.RLock()
	n := len(h.clients)
	h.mu.RUnlock()
	return n
}

func (h *streamHub) broadcastStateSync(method, path string) {
	if path == "/v1/ui/command" || path == "/v1/ai/chat" || path == "/v1/ai/tts" || strings.HasPrefix(path, "/v1/logs") {
		return
	}
	h.broadcastEnvelope("state_sync", map[string]string{
		"method": method,
		"path":   path,
	})
}

func (h *streamHub) pickPrimaryClient() *wsStreamClient {
	h.mu.RLock()
	defer h.mu.RUnlock()
	var best *wsStreamClient
	for cl := range h.clients {
		if best == nil || cl.seq > best.seq {
			best = cl
		}
	}
	return best
}

func enqueueClientMsg(cl *wsStreamClient, msg wsStreamMsg) {
	select {
	case cl.ch <- msg:
	default:
		// If a slow client's buffer is full and this is binary telemetry, drop the batch
		// rather than stalling the timing engine or other race displays.
		if msg.msgType == websocket.MessageText {
			// Make room by dropping oldest queued item if possible so state transitions arrive.
			select {
			case <-cl.ch:
			default:
			}
			select {
			case cl.ch <- msg:
			default:
			}
		}
	}
}

func (h *streamHub) requestUIRPC(ctx context.Context, method string, params any, timeout time.Duration) (any, error) {
	target := h.pickPrimaryClient()
	if target == nil {
		return nil, errNoOpenUITab
	}
	if timeout <= 0 {
		timeout = 120 * time.Second
	}

	h.rpcMu.Lock()
	h.nextRPCSeq++
	reqID := fmt.Sprintf("uirpc-%d", h.nextRPCSeq)
	respCh := make(chan uiRPCResponsePayload, 1)
	h.pendingRPCs[reqID] = pendingUIRPC{owner: target, ch: respCh}
	h.rpcMu.Unlock()

	defer func() {
		h.rpcMu.Lock()
		delete(h.pendingRPCs, reqID)
		h.rpcMu.Unlock()
	}()

	raw, err := json.Marshal(api.StreamEnvelope{
		Type: "ui_rpc_request",
		Payload: uiRPCRequestPayload{
			RequestID: reqID,
			Method:    method,
			Params:    params,
		},
	})
	if err != nil {
		return nil, err
	}
	enqueueClientMsg(target, wsStreamMsg{
		msgType: websocket.MessageText,
		data:    raw,
	})

	timer := time.NewTimer(timeout)
	defer timer.Stop()

	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-h.stopCh:
		return nil, errors.New("server shutting down")
	case <-timer.C:
		return nil, fmt.Errorf("timed out waiting %s for open SlapRF browser tab to finish %s", timeout, method)
	case reply := <-respCh:
		if !reply.OK {
			msg := strings.TrimSpace(reply.Error)
			if msg == "" {
				msg = fmt.Sprintf("UI action %s failed", method)
			}
			return nil, errors.New(msg)
		}
		return reply.Result, nil
	}
}

func (h *streamHub) resolveUIRPC(resp uiRPCResponsePayload) {
	if resp.RequestID == "" {
		return
	}
	h.rpcMu.Lock()
	entry, ok := h.pendingRPCs[resp.RequestID]
	if ok {
		delete(h.pendingRPCs, resp.RequestID)
	}
	h.rpcMu.Unlock()
	if ok {
		select {
		case entry.ch <- resp:
		default:
		}
	}
}

func (h *streamHub) failClientRPCs(cl *wsStreamClient) {
	h.rpcMu.Lock()
	var doomed []pendingUIRPC
	for id, entry := range h.pendingRPCs {
		if entry.owner == cl {
			delete(h.pendingRPCs, id)
			doomed = append(doomed, entry)
		}
	}
	h.rpcMu.Unlock()
	for _, entry := range doomed {
		select {
		case entry.ch <- uiRPCResponsePayload{
			OK:    false,
			Error: "open SlapRF browser tab disconnected before completing the operation",
		}:
		default:
		}
	}
}

func (h *streamHub) broadcastEnvelope(eventType string, payload any) int {
	n := h.clientCount()
	if n == 0 {
		return 0
	}
	b, err := json.Marshal(api.StreamEnvelope{
		Type:    eventType,
		Payload: payload,
	})
	if err != nil {
		return 0
	}
	h.broadcast(wsStreamMsg{
		msgType: websocket.MessageText,
		data:    b,
	})
	return n
}

func (h *streamHub) broadcast(msg wsStreamMsg) {
	h.mu.RLock()
	for cl := range h.clients {
		enqueueClientMsg(cl, msg)
	}
	h.mu.RUnlock()
}

func (s *Server) handleStreamWS(w http.ResponseWriter, r *http.Request) {
	if !s.isAllowedOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	ws.SetReadLimit(256 << 10)
	defer func() { _ = ws.CloseNow() }()

	s.stream.mu.Lock()
	s.stream.nextClientSeq++
	cl := &wsStreamClient{
		ch:  make(chan wsStreamMsg, 256),
		seq: s.stream.nextClientSeq,
	}
	s.stream.clients[cl] = struct{}{}
	s.stream.mu.Unlock()
	defer func() {
		s.stream.mu.Lock()
		delete(s.stream.clients, cl)
		s.stream.mu.Unlock()
		s.stream.failClientRPCs(cl)
	}()

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()

	// Read incoming client control frames (`ui_rpc_response`) and close notifications in background.
	go func() {
		defer cancel()
		for {
			msgType, raw, rErr := ws.Read(ctx)
			if rErr != nil {
				return
			}
			if msgType == websocket.MessageText && len(raw) > 0 {
				var env struct {
					Type    string          `json:"type"`
					Payload json.RawMessage `json:"payload"`
				}
				if json.Unmarshal(raw, &env) == nil {
					switch env.Type {
					case "ui_rpc_response":
						var resp uiRPCResponsePayload
						if json.Unmarshal(env.Payload, &resp) == nil {
							s.stream.resolveUIRPC(resp)
						}
					case "ui_context":
						var uiCtx api.UIViewContext
						if json.Unmarshal(env.Payload, &uiCtx) == nil && s.apiSrv != nil {
							s.apiSrv.SetUIViewContext(uiCtx)
						}
					}
				}
			}
		}
	}()

	pingTicker := time.NewTicker(wsPingInterval)
	defer pingTicker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case msg := <-cl.ch:
			wCtx, wCancel := context.WithTimeout(ctx, wsWriteTimeout)
			wErr := ws.Write(wCtx, msg.msgType, msg.data)
			wCancel()
			if wErr != nil {
				return
			}
		case <-pingTicker.C:
			pCtx, pCancel := context.WithTimeout(ctx, wsWriteTimeout)
			pErr := ws.Ping(pCtx)
			pCancel()
			if pErr != nil {
				return
			}
		}
	}
}
