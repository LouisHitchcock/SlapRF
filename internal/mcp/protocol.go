// Package mcp implements a zero-dependency Model Context Protocol (MCP) server for SlapRF
// supporting Streamable HTTP (`POST`/`GET`/`DELETE /mcp`), newline-delimited `stdio`,
// live `:8090` server bridging, 100% REST API parity (`/v1/*`), and AsyncAPI real-time
// stream subscriptions and bounded event/telemetry tools.
package mcp

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"sync"
	"time"

	"slaprf/internal/applog"
	"slaprf/internal/specs"
)

const (
	LatestProtocolVersion = "2025-06-18"
	FallbackProtocolVer   = "2025-03-26"
	LegacyProtocolVer     = "2024-11-05"

	jsonrpcVersion = "2.0"

	errCodeParseError     = -32700
	errCodeInvalidRequest = -32600
	errCodeMethodNotFound = -32601
	errCodeInvalidParams  = -32602
	errCodeInternal       = -32603
)

var supportedProtocolVersions = map[string]bool{
	LatestProtocolVersion: true,
	FallbackProtocolVer:   true,
	LegacyProtocolVer:     true,
}

// JSON-RPC 2.0 wire envelopes.
type rpcMessage struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type rpcResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result,omitempty"`
	Error   *rpcError       `json:"error,omitempty"`
}

type rpcNotification struct {
	JSONRPC string `json:"jsonrpc"`
	Method  string `json:"method"`
	Params  any    `json:"params,omitempty"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
	Data    any    `json:"data,omitempty"`
}

// ToolAnnotations provides MCP 2025+ behavioral hints to AI clients.
type ToolAnnotations struct {
	Title           string `json:"title,omitempty"`
	ReadOnlyHint    *bool  `json:"readOnlyHint,omitempty"`
	DestructiveHint *bool  `json:"destructiveHint,omitempty"`
	IdempotentHint  *bool  `json:"idempotentHint,omitempty"`
	OpenWorldHint   *bool  `json:"openWorldHint,omitempty"`
}

// Tool describes an executable MCP tool.
type Tool struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	InputSchema map[string]any  `json:"inputSchema"`
	Annotations *ToolAnnotations `json:"annotations,omitempty"`
	Handler     ToolHandler     `json:"-"`
}

// ToolHandler executes a tool call and returns structured JSON-serializable data (or text).
type ToolHandler func(ctx context.Context, args map[string]any) (any, error)

// ContentBlock represents an item in an MCP `CallToolResult` or `PromptMessage`.
type ContentBlock struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

// CallToolResult is the standard MCP `tools/call` response payload.
type CallToolResult struct {
	Content           []ContentBlock `json:"content"`
	StructuredContent any            `json:"structuredContent,omitempty"`
	IsError           bool           `json:"isError,omitempty"`
}

// Resource describes an inspectable (and optionally subscribable) MCP resource.
type Resource struct {
	URI          string          `json:"uri"`
	Name         string          `json:"name"`
	Description  string          `json:"description,omitempty"`
	MimeType     string          `json:"mimeType,omitempty"`
	Subscribable bool            `json:"-"`
	Reader       ResourceReader  `json:"-"`
}

// ResourceContent is returned inside `resources/read`.
type ResourceContent struct {
	URI      string `json:"uri"`
	MimeType string `json:"mimeType,omitempty"`
	Text     string `json:"text"`
}

// ResourceReader produces the text representation of a resource URI.
type ResourceReader func(ctx context.Context) (mimeType string, text string, err error)

// PromptArgument describes an argument accepted by an MCP prompt template.
type PromptArgument struct {
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	Required    bool   `json:"required,omitempty"`
}

// PromptMessage represents a message in a rendered prompt.
type PromptMessage struct {
	Role    string       `json:"role"`
	Content ContentBlock `json:"content"`
}

// Prompt describes a reusable workflow prompt exposed via `prompts/list` and `prompts/get`.
type Prompt struct {
	Name        string           `json:"name"`
	Description string           `json:"description,omitempty"`
	Arguments   []PromptArgument `json:"arguments,omitempty"`
	Render      func(args map[string]string) ([]PromptMessage, string, error) `json:"-"`
}

// Config configures a SlapRF `mcp.Server`.
type Config struct {
	Version        string
	AppLog         *applog.Logger
	APIMux         http.Handler
	IsSimRunning   func() bool
	OnMutatingCall func(method, path string)
}

// session tracks a connected Streamable HTTP or `stdio` client's subscriptions and notification sink.
type session struct {
	id          string
	createdAt   time.Time
	lastSeenAt  time.Time
	mu          sync.Mutex
	subs        map[string]bool
	logLevel    applog.Level
	logEnabled  bool
	notifyChans map[int]chan []byte
	nextChanID  int
}

func newSession(id string) *session {
	now := time.Now()
	return &session{
		id:          id,
		createdAt:   now,
		lastSeenAt:  now,
		subs:        make(map[string]bool),
		logLevel:    applog.LevelWarn,
		notifyChans: make(map[int]chan []byte),
	}
}

func (s *session) touch() {
	s.mu.Lock()
	s.lastSeenAt = time.Now()
	s.mu.Unlock()
}

func (s *session) addSink() (chan []byte, func()) {
	ch := make(chan []byte, 64)
	s.mu.Lock()
	s.nextChanID++
	id := s.nextChanID
	s.notifyChans[id] = ch
	s.mu.Unlock()
	return ch, func() {
		s.mu.Lock()
		if existing, ok := s.notifyChans[id]; ok {
			delete(s.notifyChans, id)
			close(existing)
		}
		s.mu.Unlock()
	}
}

func (s *session) push(notif rpcNotification) {
	raw, err := json.Marshal(notif)
	if err != nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, ch := range s.notifyChans {
		select {
		case ch <- raw:
		default:
			// Drop oldest queued notification if slow consumer falls behind.
			select {
			case <-ch:
			default:
			}
			select {
			case ch <- raw:
			default:
			}
		}
	}
}

func (s *session) closeAll() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for id, ch := range s.notifyChans {
		delete(s.notifyChans, id)
		close(ch)
	}
}

// Server hosts SlapRF's MCP tools, resources, prompts, AsyncAPI event buffer, and active client sessions.
type Server struct {
	cfg       Config
	tools     []Tool
	toolByName map[string]Tool
	resources []Resource
	resByURI  map[string]Resource
	prompts   []Prompt
	promptMap map[string]Prompt

	events *EventBroker

	sessMu   sync.RWMutex
	sessions map[string]*session

	debounceMu   sync.Mutex
	lastResPush  map[string]time.Time

	stopCh   chan struct{}
	stopOnce sync.Once
}

// NewServer constructs and populates a ready-to-serve SlapRF MCP server.
func NewServer(cfg Config) *Server {
	if cfg.Version == "" {
		cfg.Version = "dev"
	}
	srv := &Server{
		cfg:         cfg,
		toolByName:  make(map[string]Tool),
		resByURI:    make(map[string]Resource),
		promptMap:   make(map[string]Prompt),
		sessions:    make(map[string]*session),
		lastResPush: make(map[string]time.Time),
		stopCh:      make(chan struct{}),
	}
	srv.events = newEventBroker(srv.notifyResourceUpdated)
	srv.registerAllTools()
	srv.registerAllResources()
	srv.registerAllPrompts()

	go srv.reapIdleSessionsLoop()
	return srv
}

// Close stops background session/event workers and closes open SSE streams.
func (s *Server) Close() {
	s.stopOnce.Do(func() {
		close(s.stopCh)
		s.events.close()
		s.sessMu.Lock()
		for id, sess := range s.sessions {
			delete(s.sessions, id)
			sess.closeAll()
		}
		s.sessMu.Unlock()
	})
}

// Events returns the AsyncAPI event broker fed by the live engines and hardware managers.
func (s *Server) Events() *EventBroker {
	return s.events
}

// ToolCount returns the total number of registered MCP tools.
func (s *Server) ToolCount() int {
	return len(s.tools)
}

// DropAllSessions closes any active Streamable HTTP / SSE client sessions when the server is stopped in Settings.
func (s *Server) DropAllSessions() {
	s.sessMu.Lock()
	for id, sess := range s.sessions {
		delete(s.sessions, id)
		sess.closeAll()
	}
	s.sessMu.Unlock()
}

func (s *Server) registerTool(t Tool) {
	if t.InputSchema == nil {
		t.InputSchema = objSchema(nil)
	}
	s.tools = append(s.tools, t)
	s.toolByName[t.Name] = t
}

func (s *Server) registerResource(r Resource) {
	if r.MimeType == "" {
		r.MimeType = "application/json"
	}
	s.resources = append(s.resources, r)
	s.resByURI[r.URI] = r
}

func (s *Server) registerPrompt(p Prompt) {
	s.prompts = append(s.prompts, p)
	s.promptMap[p.Name] = p
}

func (s *Server) isSim() bool {
	return s.cfg.IsSimRunning != nil && s.cfg.IsSimRunning()
}

func (s *Server) logMCP(format string, args ...any) {
	msg := fmt.Sprintf(format, args...)
	if s.isSim() {
		s.cfg.AppLog.Infof("[SIM][MCP] %s", msg)
		return
	}
	s.cfg.AppLog.Infof("[MCP] %s", msg)
}

// callAPI invokes SlapRF's `/v1/*` HTTP mux directly in-process without network overhead.
func (s *Server) callAPI(ctx context.Context, method, pathWithQuery string, body any) (int, []byte, http.Header, error) {
	if s.cfg.APIMux == nil {
		return 0, nil, nil, errors.New("API mux is not configured")
	}
	if !strings.HasPrefix(pathWithQuery, "/") {
		pathWithQuery = "/" + pathWithQuery
	}
	var bodyReader io.Reader
	if body != nil {
		switch v := body.(type) {
		case []byte:
			bodyReader = bytes.NewReader(v)
		case string:
			bodyReader = strings.NewReader(v)
		default:
			enc, err := json.Marshal(body)
			if err != nil {
				return 0, nil, nil, fmt.Errorf("encode request body: %w", err)
			}
			bodyReader = bytes.NewReader(enc)
		}
	}
	req := httptest.NewRequest(method, "http://127.0.0.1:8090"+pathWithQuery, bodyReader)
	req = req.WithContext(ctx)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Accept", "application/json")

	rec := httptest.NewRecorder()
	s.cfg.APIMux.ServeHTTP(rec, req)
	resBytes := rec.Body.Bytes()
	code := rec.Code
	if code == 0 {
		code = http.StatusOK
	}
	if method != http.MethodGet && method != http.MethodHead && code >= 200 && code < 300 && s.cfg.OnMutatingCall != nil {
		cleanPath := pathWithQuery
		if qIdx := strings.IndexByte(cleanPath, '?'); qIdx >= 0 {
			cleanPath = cleanPath[:qIdx]
		}
		s.cfg.OnMutatingCall(method, cleanPath)
	}
	return code, resBytes, rec.Header(), nil
}

// followUI broadcasts a live UI navigation command to any open SlapRF browser tabs so the user
// sees the AI agent's action happen on screen immediately (unless `navigateUi: false` is passed).
func (s *Server) followUI(ctx context.Context, args map[string]any, view, tab, sessionID string, onlyIfNotIn ...string) {
	if args != nil {
		if nav, ok := argBool(args, "navigateUi"); ok && !nav {
			return
		}
	}
	cmd := map[string]any{
		"action": "navigate",
		"view":   view,
	}
	if tab != "" {
		cmd["tab"] = tab
	}
	if sessionID != "" {
		cmd["sessionId"] = sessionID
	}
	if len(onlyIfNotIn) > 0 {
		cmd["onlyIfNotIn"] = onlyIfNotIn
	}
	_, _, _, _ = s.callAPI(ctx, http.MethodPost, "/v1/ui/command", cmd)
}

func (s *Server) callAPIJSON(ctx context.Context, method, pathWithQuery string, body any) (map[string]any, any, error) {
	code, raw, _, err := s.callAPI(ctx, method, pathWithQuery, body)
	if err != nil {
		return nil, nil, err
	}
	trimmed := bytes.TrimSpace(raw)
	if code >= 400 {
		errMsg := extractAPIError(trimmed, code)
		return nil, nil, errors.New(errMsg)
	}
	if len(trimmed) == 0 {
		return map[string]any{"ok": true}, map[string]any{"ok": true}, nil
	}
	var generic any
	if uErr := json.Unmarshal(trimmed, &generic); uErr != nil {
		text := string(trimmed)
		return map[string]any{"text": text}, text, nil
	}
	if m, ok := generic.(map[string]any); ok {
		return m, m, nil
	}
	return nil, generic, nil
}

func extractAPIError(raw []byte, status int) string {
	if len(raw) > 0 {
		var errObj struct {
			Error             string `json:"error"`
			StatusDescription string `json:"statusDescription"`
		}
		if json.Unmarshal(raw, &errObj) == nil {
			if strings.TrimSpace(errObj.Error) != "" {
				return strings.TrimSpace(errObj.Error)
			}
			if strings.TrimSpace(errObj.StatusDescription) != "" {
				return strings.TrimSpace(errObj.StatusDescription)
			}
		}
		return fmt.Sprintf("HTTP %d: %s", status, strings.TrimSpace(string(raw)))
	}
	return fmt.Sprintf("HTTP %d", status)
}

func generateSessionID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

func (s *Server) getOrCreateSession(id string) *session {
	if id == "" {
		id = generateSessionID()
	}
	s.sessMu.Lock()
	defer s.sessMu.Unlock()
	if existing, ok := s.sessions[id]; ok {
		existing.touch()
		return existing
	}
	created := newSession(id)
	s.sessions[id] = created
	return created
}

func (s *Server) lookupSession(id string) *session {
	if id == "" {
		return nil
	}
	s.sessMu.RLock()
	sess := s.sessions[id]
	s.sessMu.RUnlock()
	if sess != nil {
		sess.touch()
	}
	return sess
}

func (s *Server) deleteSession(id string) bool {
	if id == "" {
		return false
	}
	s.sessMu.Lock()
	sess, ok := s.sessions[id]
	if ok {
		delete(s.sessions, id)
	}
	s.sessMu.Unlock()
	if ok && sess != nil {
		sess.closeAll()
	}
	return ok
}

func (s *Server) reapIdleSessionsLoop() {
	ticker := time.NewTicker(2 * time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-s.stopCh:
			return
		case <-ticker.C:
			cutoff := time.Now().Add(-30 * time.Minute)
			var stale []string
			s.sessMu.RLock()
			for id, sess := range s.sessions {
				sess.mu.Lock()
				idle := len(sess.notifyChans) == 0 && sess.lastSeenAt.Before(cutoff)
				sess.mu.Unlock()
				if idle {
					stale = append(stale, id)
				}
			}
			s.sessMu.RUnlock()
			for _, id := range stale {
				s.deleteSession(id)
			}
		}
	}
}

// notifyResourceUpdated pushes debounced `notifications/resources/updated` (~5 Hz max per URI)
// to every session subscribed to `uri`.
func (s *Server) notifyResourceUpdated(uri string) {
	now := time.Now()
	s.debounceMu.Lock()
	if last, ok := s.lastResPush[uri]; ok && now.Sub(last) < 180*time.Millisecond {
		s.debounceMu.Unlock()
		return
	}
	s.lastResPush[uri] = now
	s.debounceMu.Unlock()

	notif := rpcNotification{
		JSONRPC: jsonrpcVersion,
		Method:  "notifications/resources/updated",
		Params:  map[string]any{"uri": uri},
	}

	s.sessMu.RLock()
	var targets []*session
	for _, sess := range s.sessions {
		sess.mu.Lock()
		subscribed := sess.subs[uri] && len(sess.notifyChans) > 0
		sess.mu.Unlock()
		if subscribed {
			targets = append(targets, sess)
		}
	}
	s.sessMu.RUnlock()

	for _, sess := range targets {
		sess.push(notif)
	}
}

// handleMessage executes a single JSON-RPC 2.0 request or notification.
// Returns `nil` when `msg` is a notification (no `id`).
func (s *Server) handleMessage(ctx context.Context, sess *session, msg rpcMessage) *rpcResponse {
	isNotification := len(bytes.TrimSpace(msg.ID)) == 0
	if msg.JSONRPC != jsonrpcVersion || strings.TrimSpace(msg.Method) == "" {
		if isNotification {
			return nil
		}
		id := msg.ID
		if len(id) == 0 {
			id = json.RawMessage("null")
		}
		return &rpcResponse{
			JSONRPC: jsonrpcVersion,
			ID:      id,
			Error:   &rpcError{Code: errCodeInvalidRequest, Message: "invalid JSON-RPC 2.0 message"},
		}
	}

	if isNotification {
		// Handle client notifications (`notifications/initialized`, `notifications/cancelled`, etc.)
		return nil
	}

	res, rpcErr := s.dispatchRequest(ctx, sess, msg.Method, msg.Params)
	if rpcErr != nil {
		return &rpcResponse{
			JSONRPC: jsonrpcVersion,
			ID:      msg.ID,
			Error:   rpcErr,
		}
	}
	return &rpcResponse{
		JSONRPC: jsonrpcVersion,
		ID:      msg.ID,
		Result:  res,
	}
}

func (s *Server) dispatchRequest(ctx context.Context, sess *session, method string, rawParams json.RawMessage) (any, *rpcError) {
	switch method {
	case "initialize":
		var p struct {
			ProtocolVersion string `json:"protocolVersion"`
			ClientInfo      struct {
				Name    string `json:"name"`
				Version string `json:"version"`
			} `json:"clientInfo"`
		}
		_ = json.Unmarshal(rawParams, &p)
		protoVer := LatestProtocolVersion
		if supportedProtocolVersions[p.ProtocolVersion] {
			protoVer = p.ProtocolVersion
		}
		s.logMCP("Client initialized: client=%q version=%q protocol=%s session=%s",
			p.ClientInfo.Name, p.ClientInfo.Version, protoVer, sessionIDOf(sess))
		return map[string]any{
			"protocolVersion": protoVer,
			"capabilities": map[string]any{
				"tools":     map[string]any{"listChanged": false},
				"resources": map[string]any{"subscribe": true, "listChanged": false},
				"prompts":   map[string]any{"listChanged": false},
				"logging":   map[string]any{},
			},
			"serverInfo": map[string]any{
				"name":    "slaprf",
				"version": s.cfg.Version,
			},
			"instructions": "SlapRF FPV Drone Gate Timer & Tournament Race Control MCP Server. " +
				"Use curated domain tools (system_*, pilots_*, practice_*, track_*, race_*, slaprf_hardware_*, sim_*, events_*, telemetry_*, ui_control, firmware_manage) " +
				"for full UI & timing control, or use slaprf_api_search (supports spec='openapi'|'asyncapi'|'both', includeSchema=true, and schemaName=...) + slaprf_api_call " +
				"to inspect exact OpenAPI 3.1 REST & AsyncAPI 3.0 WebSocket schemas and invoke any /v1/* endpoint directly. " +
				"Full raw YAML specs are also available at MCP resources slaprf://specs/openapi & slaprf://specs/asyncapi and HTTP GET /v1/specs/openapi.yaml & GET /v1/specs/asyncapi.yaml.",
		}, nil

	case "ping":
		return map[string]any{}, nil

	case "tools/list":
		out := make([]Tool, len(s.tools))
		copy(out, s.tools)
		return map[string]any{"tools": out}, nil

	case "tools/call":
		var p struct {
			Name      string         `json:"name"`
			Arguments map[string]any `json:"arguments"`
		}
		if err := json.Unmarshal(rawParams, &p); err != nil {
			return nil, &rpcError{Code: errCodeInvalidParams, Message: "invalid tools/call params: " + err.Error()}
		}
		tool, ok := s.toolByName[strings.TrimSpace(p.Name)]
		if !ok {
			return nil, &rpcError{Code: errCodeInvalidParams, Message: fmt.Sprintf("unknown tool %q", p.Name)}
		}
		if p.Arguments == nil {
			p.Arguments = map[string]any{}
		}
		s.logMCP("Tool call: %s (session=%s)", tool.Name, sessionIDOf(sess))
		val, err := tool.Handler(ctx, p.Arguments)
		if err != nil {
			return CallToolResult{
				Content: []ContentBlock{{Type: "text", Text: "Error: " + err.Error()}},
				IsError: true,
			}, nil
		}
		if prebuilt, ok := val.(CallToolResult); ok {
			return prebuilt, nil
		}
		if strVal, ok := val.(string); ok {
			return CallToolResult{
				Content: []ContentBlock{{Type: "text", Text: strVal}},
			}, nil
		}
		pretty, mErr := json.MarshalIndent(val, "", "  ")
		if mErr != nil {
			pretty = []byte(fmt.Sprintf("%v", val))
		}
		var structured any
		if _, isMap := val.(map[string]any); isMap {
			structured = val
		}
		return CallToolResult{
			Content:           []ContentBlock{{Type: "text", Text: string(pretty)}},
			StructuredContent: structured,
		}, nil

	case "resources/list":
		return map[string]any{"resources": s.resources}, nil

	case "resources/templates/list":
		return map[string]any{"resourceTemplates": []any{}}, nil

	case "resources/read":
		var p struct {
			URI string `json:"uri"`
		}
		if err := json.Unmarshal(rawParams, &p); err != nil || strings.TrimSpace(p.URI) == "" {
			return nil, &rpcError{Code: errCodeInvalidParams, Message: "missing resource uri"}
		}
		res, ok := s.resByURI[strings.TrimSpace(p.URI)]
		if !ok {
			return nil, &rpcError{Code: errCodeInvalidParams, Message: fmt.Sprintf("unknown resource %q", p.URI)}
		}
		mime, text, err := res.Reader(ctx)
		if err != nil {
			return nil, &rpcError{Code: errCodeInternal, Message: err.Error()}
		}
		if mime == "" {
			mime = res.MimeType
		}
		return map[string]any{
			"contents": []ResourceContent{{
				URI:      res.URI,
				MimeType: mime,
				Text:     text,
			}},
		}, nil

	case "resources/subscribe":
		var p struct {
			URI string `json:"uri"`
		}
		if err := json.Unmarshal(rawParams, &p); err != nil || strings.TrimSpace(p.URI) == "" {
			return nil, &rpcError{Code: errCodeInvalidParams, Message: "missing resource uri"}
		}
		res, ok := s.resByURI[strings.TrimSpace(p.URI)]
		if !ok {
			return nil, &rpcError{Code: errCodeInvalidParams, Message: fmt.Sprintf("unknown resource %q", p.URI)}
		}
		if !res.Subscribable {
			return nil, &rpcError{Code: errCodeInvalidParams, Message: fmt.Sprintf("resource %q does not support subscriptions", p.URI)}
		}
		if sess != nil {
			sess.mu.Lock()
			sess.subs[res.URI] = true
			sess.mu.Unlock()
		}
		return map[string]any{}, nil

	case "resources/unsubscribe":
		var p struct {
			URI string `json:"uri"`
		}
		if err := json.Unmarshal(rawParams, &p); err != nil || strings.TrimSpace(p.URI) == "" {
			return nil, &rpcError{Code: errCodeInvalidParams, Message: "missing resource uri"}
		}
		if sess != nil {
			sess.mu.Lock()
			delete(sess.subs, strings.TrimSpace(p.URI))
			sess.mu.Unlock()
		}
		return map[string]any{}, nil

	case "prompts/list":
		return map[string]any{"prompts": s.prompts}, nil

	case "prompts/get":
		var p struct {
			Name      string            `json:"name"`
			Arguments map[string]string `json:"arguments"`
		}
		if err := json.Unmarshal(rawParams, &p); err != nil || strings.TrimSpace(p.Name) == "" {
			return nil, &rpcError{Code: errCodeInvalidParams, Message: "missing prompt name"}
		}
		pr, ok := s.promptMap[strings.TrimSpace(p.Name)]
		if !ok {
			return nil, &rpcError{Code: errCodeInvalidParams, Message: fmt.Sprintf("unknown prompt %q", p.Name)}
		}
		if p.Arguments == nil {
			p.Arguments = map[string]string{}
		}
		msgs, desc, err := pr.Render(p.Arguments)
		if err != nil {
			return nil, &rpcError{Code: errCodeInvalidParams, Message: err.Error()}
		}
		return map[string]any{
			"description": desc,
			"messages":    msgs,
		}, nil

	case "logging/setLevel":
		var p struct {
			Level string `json:"level"`
		}
		_ = json.Unmarshal(rawParams, &p)
		if sess != nil {
			sess.mu.Lock()
			sess.logEnabled = true
			if parsed, ok := parseMCPLogLevel(p.Level); ok {
				sess.logLevel = parsed
			}
			sess.mu.Unlock()
		}
		return map[string]any{}, nil

	default:
		return nil, &rpcError{Code: errCodeMethodNotFound, Message: fmt.Sprintf("method %q not found", method)}
	}
}

func sessionIDOf(sess *session) string {
	if sess == nil || sess.id == "" {
		return "stateless"
	}
	if len(sess.id) > 8 {
		return sess.id[:8]
	}
	return sess.id
}

func parseMCPLogLevel(raw string) (applog.Level, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "debug":
		return applog.LevelDebug, true
	case "info", "notice":
		return applog.LevelInfo, true
	case "warning", "warn":
		return applog.LevelWarn, true
	case "error", "critical", "alert", "emergency":
		return applog.LevelError, true
	default:
		return applog.ParseLevel(raw)
	}
}

// --- JSON Schema Helpers ---

func boolPtr(v bool) *bool { return &v }

func roAnnotations(title string) *ToolAnnotations {
	return &ToolAnnotations{Title: title, ReadOnlyHint: boolPtr(true), OpenWorldHint: boolPtr(false)}
}

func mutAnnotations(title string, destructive bool) *ToolAnnotations {
	return &ToolAnnotations{
		Title:           title,
		ReadOnlyHint:    boolPtr(false),
		DestructiveHint: boolPtr(destructive),
		OpenWorldHint:   boolPtr(false),
	}
}

func objSchema(props map[string]any, required ...string) map[string]any {
	if props == nil {
		props = map[string]any{}
	}
	out := map[string]any{
		"type":       "object",
		"properties": props,
	}
	if len(required) > 0 {
		sort.Strings(required)
		out["required"] = required
	}
	return out
}

func propString(desc string) map[string]any {
	return map[string]any{"type": "string", "description": desc}
}

func propEnum(desc string, values ...string) map[string]any {
	return map[string]any{"type": "string", "enum": values, "description": desc}
}

func propInt(desc string) map[string]any {
	return map[string]any{"type": "integer", "description": desc}
}

func propNumber(desc string) map[string]any {
	return map[string]any{"type": "number", "description": desc}
}

func propBool(desc string) map[string]any {
	return map[string]any{"type": "boolean", "description": desc}
}

func propArray(desc string, itemSchema map[string]any) map[string]any {
	return map[string]any{"type": "array", "items": itemSchema, "description": desc}
}

// RegisterSpecRoutes mounts `GET /v1/specs/openapi.yaml` and `GET /v1/specs/asyncapi.yaml`
// so AI agents and HTTP clients can fetch the complete OpenAPI 3.1 and AsyncAPI 3.0 YAML specifications.
func RegisterSpecRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /v1/specs/openapi.yaml", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/yaml; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, embeddedOpenAPISpec)
	})
	mux.HandleFunc("GET /v1/specs/asyncapi.yaml", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/yaml; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, embeddedAsyncAPISpec)
	})
	mux.HandleFunc("GET /v1/specs/SKILL.md", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/markdown; charset=utf-8")
		w.Header().Set("Content-Disposition", `inline; filename="SKILL.md"`)
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, specs.SkillMarkdown)
	})
}

func propObject(desc string) map[string]any {
	return map[string]any{"type": "object", "additionalProperties": true, "description": desc}
}

func propTypedObject(desc string, props map[string]any, required ...string) map[string]any {
	out := map[string]any{
		"type":                 "object",
		"description":          desc,
		"properties":           props,
		"additionalProperties": true,
	}
	if len(required) > 0 {
		out["required"] = required
	}
	return out
}

// Argument extraction helpers
func argStr(args map[string]any, key string) string {
	v, ok := args[key]
	if !ok || v == nil {
		return ""
	}
	switch s := v.(type) {
	case string:
		return strings.TrimSpace(s)
	default:
		return strings.TrimSpace(fmt.Sprintf("%v", s))
	}
}

func argInt(args map[string]any, key string, def int) int {
	v, ok := args[key]
	if !ok || v == nil {
		return def
	}
	switch n := v.(type) {
	case float64:
		return int(n)
	case int:
		return n
	case int64:
		return int(n)
	case json.Number:
		if i, err := n.Int64(); err == nil {
			return int(i)
		}
	}
	return def
}

func argFloat(args map[string]any, key string) (float64, bool) {
	v, ok := args[key]
	if !ok || v == nil {
		return 0, false
	}
	switch n := v.(type) {
	case float64:
		return n, true
	case int:
		return float64(n), true
	case json.Number:
		if f, err := n.Float64(); err == nil {
			return f, true
		}
	}
	return 0, false
}

func argBool(args map[string]any, key string) (bool, bool) {
	v, ok := args[key]
	if !ok || v == nil {
		return false, false
	}
	b, ok := v.(bool)
	return b, ok
}

func argStringSlice(args map[string]any, key string) ([]string, bool) {
	v, ok := args[key]
	if !ok || v == nil {
		return nil, false
	}
	switch arr := v.(type) {
	case []string:
		return arr, true
	case []any:
		out := make([]string, 0, len(arr))
		for _, item := range arr {
			if s, isStr := item.(string); isStr {
				out = append(out, s)
			}
		}
		return out, true
	}
	return nil, false
}
