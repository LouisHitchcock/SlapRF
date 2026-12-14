package mcp_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"slaprf/internal/mcp"
	"slaprf/internal/portable"

	"github.com/coder/websocket"
)

type rpcReq struct {
	JSONRPC string `json:"jsonrpc"`
	ID      int    `json:"id,omitempty"`
	Method  string `json:"method"`
	Params  any    `json:"params,omitempty"`
}

type rpcResp struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      int             `json:"id"`
	Result  json.RawMessage `json:"result"`
	Error   *struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

func newTestPortableServer(t *testing.T) (*portable.Server, *httptest.Server) {
	t.Helper()
	dir := t.TempDir()
	pSrv := portable.NewServer(portable.Config{
		Version:  "0.0.16-test",
		DBPath:   filepath.Join(dir, "slaprf.db"),
		LogPath:  filepath.Join(dir, "slaprf.log"),
		LogLevel: "debug",
	})
	ts := httptest.NewServer(pSrv.Handler())
	t.Cleanup(func() {
		pSrv.Close()
		ts.CloseClientConnections()
		ts.Close()
	})
	return pSrv, ts
}

func postMCP(t *testing.T, baseURL string, sessionID string, auth string, id int, method string, params any) (rpcResp, string, int) {
	t.Helper()
	raw, err := json.Marshal(rpcReq{
		JSONRPC: "2.0",
		ID:      id,
		Method:  method,
		Params:  params,
	})
	if err != nil {
		t.Fatalf("marshal rpcReq: %v", err)
	}
	req, err := http.NewRequest(http.MethodPost, baseURL+"/mcp", bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	if sessionID != "" {
		req.Header.Set(mcp.SessionHeader, sessionID)
	}
	if auth != "" {
		req.Header.Set("Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte(auth)))
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /mcp (%s): %v", method, err)
	}
	defer resp.Body.Close()
	bodyBytes, _ := io.ReadAll(resp.Body)
	gotSID := resp.Header.Get(mcp.SessionHeader)
	var out rpcResp
	if resp.StatusCode == http.StatusOK && len(bytes.TrimSpace(bodyBytes)) > 0 {
		if err := json.Unmarshal(bodyBytes, &out); err != nil {
			t.Fatalf("unmarshal rpcResp (%s, status=%d, body=%s): %v", method, resp.StatusCode, string(bodyBytes), err)
		}
	}
	return out, gotSID, resp.StatusCode
}

func callTool(t *testing.T, baseURL string, sessionID string, id int, name string, args map[string]any) (map[string]any, bool, string) {
	t.Helper()
	resp, _, code := postMCP(t, baseURL, sessionID, "", id, "tools/call", map[string]any{
		"name":      name,
		"arguments": args,
	})
	if code != http.StatusOK {
		t.Fatalf("tools/call %s HTTP status=%d", name, code)
	}
	if resp.Error != nil {
		t.Fatalf("tools/call %s RPC error: %+v", name, resp.Error)
	}
	var res mcp.CallToolResult
	if err := json.Unmarshal(resp.Result, &res); err != nil {
		t.Fatalf("unmarshal CallToolResult (%s): %v", name, err)
	}
	txt := ""
	if len(res.Content) > 0 {
		txt = res.Content[0].Text
	}
	var parsed map[string]any
	if !res.IsError && txt != "" {
		_ = json.Unmarshal([]byte(txt), &parsed)
	}
	return parsed, res.IsError, txt
}

func TestOpenAPIIndexMatchesSpec(t *testing.T) {
	_, ts := newTestPortableServer(t)
	_, sid, code := postMCP(t, ts.URL, "", "", 1, "initialize", map[string]any{
		"protocolVersion": mcp.LatestProtocolVersion,
		"clientInfo":      map[string]any{"name": "test", "version": "1.0"},
	})
	if code != http.StatusOK || sid == "" {
		t.Fatalf("initialize failed: status=%d sid=%q", code, sid)
	}

	rawSpec, err := os.ReadFile(filepath.Join("..", "specs", "openapi.yaml"))
	if err != nil {
		t.Fatalf("read openapi.yaml: %v", err)
	}
	if strings.Contains(string(rawSpec), "bracket:edit") || strings.Contains(string(rawSpec), "BracketEditPayload") {
		t.Fatalf("expected monolithic bracket:edit / BracketEditPayload to be removed from internal/specs/openapi.yaml")
	}
	// Count HTTP methods under paths: in openapi.yaml
	lines := strings.Split(string(rawSpec), "\n")
	inPaths := false
	specOps := 0
	for _, line := range lines {
		clean := strings.TrimRight(line, "\r")
		if clean == "paths:" {
			inPaths = true
			continue
		}
		if inPaths && len(clean) > 0 && clean[0] != ' ' && clean[0] != '#' {
			break
		}
		if !inPaths {
			continue
		}
		if strings.HasPrefix(clean, "    ") && !strings.HasPrefix(clean, "      ") && strings.HasSuffix(strings.TrimSpace(clean), ":") {
			switch strings.TrimSuffix(strings.TrimSpace(clean), ":") {
			case "get", "post", "put", "patch", "delete":
				specOps++
			}
		}
	}

	searchRes, isErr, _ := callTool(t, ts.URL, sid, 2, "slaprf_api_search", map[string]any{"limit": 250})
	if isErr {
		t.Fatalf("slaprf_api_search failed")
	}
	gotTotal := int(searchRes["totalCatalogOperations"].(float64))
	if gotTotal != specOps {
		t.Fatalf("embedded OpenAPI index has %d operations, but internal/specs/openapi.yaml has %d", gotTotal, specOps)
	}
}

func TestMCPInitializeCatalogAndDomainWorkflows(t *testing.T) {
	_, ts := newTestPortableServer(t)

	initResp, sid, code := postMCP(t, ts.URL, "", "", 1, "initialize", map[string]any{
		"protocolVersion": mcp.LatestProtocolVersion,
		"clientInfo":      map[string]any{"name": "agy-test", "version": "2.0"},
	})
	if code != http.StatusOK || initResp.Error != nil || sid == "" {
		t.Fatalf("initialize failed: code=%d sid=%q err=%v", code, sid, initResp.Error)
	}

	toolsResp, _, _ := postMCP(t, ts.URL, sid, "", 2, "tools/list", map[string]any{})
	var tl struct {
		Tools []mcp.Tool `json:"tools"`
	}
	if err := json.Unmarshal(toolsResp.Result, &tl); err != nil {
		t.Fatalf("unmarshal tools/list: %v", err)
	}
	if len(tl.Tools) < 30 {
		t.Fatalf("expected >= 30 tools, got %d", len(tl.Tools))
	}
	for _, tool := range tl.Tools {
		if tool.Name == "" || tool.Description == "" || tool.InputSchema["type"] != "object" {
			t.Fatalf("invalid tool metadata: %+v", tool)
		}
	}

	resListResp, _, _ := postMCP(t, ts.URL, sid, "", 3, "resources/list", map[string]any{})
	var rl struct {
		Resources []mcp.Resource `json:"resources"`
	}
	if err := json.Unmarshal(resListResp.Result, &rl); err != nil || len(rl.Resources) != 9 {
		t.Fatalf("expected 9 MCP resources, got %d (err=%v)", len(rl.Resources), err)
	}

	promptResp, _, _ := postMCP(t, ts.URL, sid, "", 4, "prompts/get", map[string]any{
		"name":      "race-director",
		"arguments": map[string]string{"eventName": "Friday Night Whoops"},
	})
	if promptResp.Error != nil || !strings.Contains(string(promptResp.Result), "Friday Night Whoops") {
		t.Fatalf("unexpected prompts/get response: %s", string(promptResp.Result))
	}

	// 1. Overview
	ov, isErr, _ := callTool(t, ts.URL, sid, 5, "system_get_overview", nil)
	if isErr || ov["version"] != "0.0.16-test" {
		t.Fatalf("system_get_overview unexpected: %+v", ov)
	}

	// 2. Create & channel-assign pilot using F4 shorthand (5800 MHz)
	upRes, isErr, txt := callTool(t, ts.URL, sid, 6, "pilots_upsert", map[string]any{
		"callsign":    "NOVA",
		"channelCode": "F4",
	})
	if isErr {
		t.Fatalf("pilots_upsert failed: %s", txt)
	}
	foundNova := false
	for _, item := range upRes["pilots"].([]any) {
		pm := item.(map[string]any)
		if pm["callsign"] == "NOVA" && int(pm["frequencyMhz"].(float64)) == 5800 {
			foundNova = true
		}
	}
	if !foundNova {
		t.Fatalf("expected NOVA on F4 (5800 MHz), got: %s", txt)
	}

	// 3. Create & start a practice session
	_, isErr, txt = callTool(t, ts.URL, sid, 7, "practice_manage_session", map[string]any{
		"action": "create",
		"name":   "MCP Warmup",
		"tags":   []string{"mcp", "warmup"},
	})
	if isErr {
		t.Fatalf("practice create failed: %s", txt)
	}
	ctrlRes, isErr, txt := callTool(t, ts.URL, sid, 8, "practice_control_session", map[string]any{
		"action": "start",
	})
	if isErr || ctrlRes["raceArmed"] != true {
		t.Fatalf("practice start did not arm timing: %s", txt)
	}

	// 4.Destructive guard check on storage_manage reset
	_, isErr, errTxt := callTool(t, ts.URL, sid, 9, "storage_manage", map[string]any{
		"action": "reset",
	})
	if !isErr || !strings.Contains(errTxt, "confirm: true") {
		t.Fatalf("expected confirm guard error on storage_manage reset, got isErr=%v txt=%q", isErr, errTxt)
	}

	// 5. Verbatim REST escape hatch (GET /v1/version works; /v1/ws/stream is blocked with guidance)
	apiRes, isErr, txt := callTool(t, ts.URL, sid, 10, "slaprf_api_call", map[string]any{
		"method": "GET",
		"path":   "/v1/version",
	})
	if isErr || int(apiRes["status"].(float64)) != 200 {
		t.Fatalf("slaprf_api_call GET /v1/version failed: %s", txt)
	}
	_, isErr, wsErrTxt := callTool(t, ts.URL, sid, 11, "slaprf_api_call", map[string]any{
		"method": "GET",
		"path":   "/v1/ws/stream",
	})
	if !isErr || !strings.Contains(wsErrTxt, "events_wait") {
		t.Fatalf("expected helpful WebSocket guidance error, got isErr=%v txt=%q", isErr, wsErrTxt)
	}

	// 6. Switch to SIM workspace and verify [MCP] and [SIM][MCP] audit lines in slaprf.log
	_, isErr, txt = callTool(t, ts.URL, sid, 12, "sim_control", map[string]any{
		"action":  "configure",
		"running": true,
	})
	if isErr {
		t.Fatalf("sim_control enable failed: %s", txt)
	}
	_, isErr, _ = callTool(t, ts.URL, sid, 13, "system_get_overview", nil)
	if isErr {
		t.Fatalf("sim overview failed")
	}

	logsRes, isErr, txt := callTool(t, ts.URL, sid, 14, "logs_manage", map[string]any{
		"action":   "read",
		"tail":     200,
		"contains": "[MCP]",
	})
	if isErr {
		t.Fatalf("logs_manage read failed: %s", txt)
	}
	joinedLogs := strings.Join(toStrings(logsRes["lines"]), "\n")
	if !strings.Contains(joinedLogs, "[MCP] Tool call: pilots_upsert") {
		t.Fatalf("missing real [MCP] audit log in slaprf.log:\n%s", joinedLogs)
	}
	if !strings.Contains(joinedLogs, "[SIM][MCP] Tool call: system_get_overview") {
		t.Fatalf("missing [SIM][MCP] audit log in slaprf.log:\n%s", joinedLogs)
	}
}

func TestMCPAsyncAPIEventsWaitPollAndRFSample(t *testing.T) {
	_, ts := newTestPortableServer(t)
	_, sid, _ := postMCP(t, ts.URL, "", "", 1, "initialize", map[string]any{
		"protocolVersion": mcp.LatestProtocolVersion,
	})

	// Enable simulator at 20x speed, plug in simulated Hub H1 USB cable, and start practice
	_, isErr, txt := callTool(t, ts.URL, sid, 2, "sim_control", map[string]any{
		"action":          "configure",
		"running":         true,
		"speedMultiplier": 20,
	})
	if isErr {
		t.Fatalf("sim_control failed: %s", txt)
	}
	_, isErr, txt = callTool(t, ts.URL, sid, 3, "sim_hardware_manage", map[string]any{
		"target":    "hub_usb",
		"action":    "set",
		"connected": true,
	})
	if isErr {
		t.Fatalf("sim_hardware_manage hub_usb failed: %s", txt)
	}
	_, isErr, txt = callTool(t, ts.URL, sid, 4, "practice_control_session", map[string]any{
		"action":         "start",
		"preemptOngoing": true,
	})
	if isErr {
		t.Fatalf("practice start failed: %s", txt)
	}

	// Sample 50 Hz RF telemetry for 250 ms
	rfRes, isErr, txt := callTool(t, ts.URL, sid, 5, "telemetry_sample_rf", map[string]any{
		"durationMs": 250,
	})
	if isErr {
		t.Fatalf("telemetry_sample_rf failed: %s", txt)
	}
	timersArr, _ := rfRes["timers"].([]any)
	if len(timersArr) == 0 {
		t.Fatalf("expected live simulated timer telemetry frames, got: %s", txt)
	}

	// Wait for at least 1 crossing or lap event via events_wait
	waitRes, isErr, txt := callTool(t, ts.URL, sid, 6, "events_wait", map[string]any{
		"timeoutMs":  8000,
		"stopCount":  1,
		"eventTypes": []string{"crossing", "lap"},
		"workspace":  "sim",
	})
	if isErr {
		t.Fatalf("events_wait failed: %s", txt)
	}
	if int(waitRes["matchedCount"].(float64)) < 1 {
		t.Fatalf("expected >= 1 crossing/lap event before timeout, got: %s", txt)
	}

	// Verify events_poll cursor returns buffered events
	pollRes, isErr, txt := callTool(t, ts.URL, sid, 7, "events_poll", map[string]any{
		"sinceSeq":  0,
		"workspace": "sim",
	})
	if isErr || int(pollRes["count"].(float64)) == 0 {
		t.Fatalf("expected buffered sim events in events_poll, got: %s", txt)
	}
}

func TestMCPSSEPushStdioBridgeAndBasicAuth(t *testing.T) {
	_, ts := newTestPortableServer(t)

	_, sid, _ := postMCP(t, ts.URL, "", "", 1, "initialize", map[string]any{
		"protocolVersion": mcp.LatestProtocolVersion,
	})
	_, _, subCode := postMCP(t, ts.URL, sid, "", 2, "resources/subscribe", map[string]any{
		"uri": mcp.ResLivePractice,
	})
	if subCode != http.StatusOK {
		t.Fatalf("resources/subscribe status=%d", subCode)
	}

	// Open GET /mcp SSE stream
	sseCtx, sseCancel := context.WithCancel(context.Background())
	defer sseCancel()
	sseReq, _ := http.NewRequestWithContext(sseCtx, http.MethodGet, ts.URL+"/mcp", nil)
	sseReq.Header.Set("Accept", "text/event-stream")
	sseReq.Header.Set(mcp.SessionHeader, sid)
	sseResp, err := http.DefaultClient.Do(sseReq)
	if err != nil {
		t.Fatalf("GET /mcp SSE failed: %v", err)
	}
	defer sseResp.Body.Close()
	if sseResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /mcp SSE status=%d", sseResp.StatusCode)
	}

	notifCh := make(chan string, 4)
	go func() {
		sc := bufio.NewScanner(sseResp.Body)
		for sc.Scan() {
			line := sc.Text()
			if strings.HasPrefix(line, "data:") {
				select {
				case notifCh <- strings.TrimSpace(strings.TrimPrefix(line, "data:")):
				default:
				}
			}
		}
	}()

	// Trigger a practice update and verify SSE pushes notifications/resources/updated
	_, isErr, txt := callTool(t, ts.URL, sid, 3, "practice_manage_session", map[string]any{
		"action": "create",
		"name":   "SSE Trigger Session",
	})
	if isErr {
		t.Fatalf("practice create failed: %s", txt)
	}

	select {
	case data := <-notifCh:
		if !strings.Contains(data, "notifications/resources/updated") || !strings.Contains(data, mcp.ResLivePractice) {
			t.Fatalf("unexpected SSE notification payload: %s", data)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for notifications/resources/updated on GET /mcp SSE stream")
	}
	sseCancel()

	// Verify ProbeLiveServer + BridgeStdioToHTTP against the live HTTP server
	if !mcp.ProbeLiveServer(context.Background(), ts.URL, "") {
		t.Fatalf("expected ProbeLiveServer(%s) == true", ts.URL)
	}
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	bridgeCtx, bridgeCancel := context.WithCancel(context.Background())
	defer bridgeCancel()
	go func() {
		_ = mcp.BridgeStdioToHTTP(bridgeCtx, ts.URL, "", inR, outW)
		_ = outW.Close()
	}()

	go func() {
		_, _ = inW.Write([]byte(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}` + "\n"))
		_, _ = inW.Write([]byte(`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"system_get_overview","arguments":{}}}` + "\n"))
		_ = inW.Close()
	}()

	outScanner := bufio.NewScanner(outR)
	var stdioLines []string
	for outScanner.Scan() {
		stdioLines = append(stdioLines, outScanner.Text())
		if len(stdioLines) >= 2 {
			break
		}
	}
	if len(stdioLines) < 2 || !strings.Contains(stdioLines[1], "0.0.16-test") {
		t.Fatalf("expected 2 JSON-RPC responses over stdio bridge, got: %v", stdioLines)
	}
	bridgeCancel()

	// Enable HTTP Basic Auth via PUT /v1/auth/config and verify /mcp enforces 401 without credentials
	authBody, _ := json.Marshal(map[string]any{
		"enabled":  true,
		"username": "director",
		"password": "secret-password",
	})
	authReq, _ := http.NewRequest(http.MethodPut, ts.URL+"/v1/auth/config", bytes.NewReader(authBody))
	authReq.Header.Set("Content-Type", "application/json")
	authHttpResp, err := http.DefaultClient.Do(authReq)
	if err != nil || authHttpResp.StatusCode != http.StatusOK {
		t.Fatalf("enable Basic Auth failed: err=%v resp=%v", err, authHttpResp)
	}
	_ = authHttpResp.Body.Close()

	_, _, unauthCode := postMCP(t, ts.URL, "", "", 99, "ping", map[string]any{})
	if unauthCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 Unauthorized on unauthenticated /mcp request, got %d", unauthCode)
	}
	authPingResp, _, authCode := postMCP(t, ts.URL, "", "director:secret-password", 100, "ping", map[string]any{})
	if authCode != http.StatusOK || authPingResp.Error != nil {
		t.Fatalf("expected 200 OK on authenticated /mcp request, got code=%d err=%v", authCode, authPingResp.Error)
	}
}

func TestMCPModernToolsUIFirmwareMLAndGateCam(t *testing.T) {
	_, ts := newTestPortableServer(t)
	_, sid, _ := postMCP(t, ts.URL, "", "", 1, "initialize", map[string]any{
		"protocolVersion": mcp.LatestProtocolVersion,
	})

	// Connect a mock browser WebSocket client to /v1/ws/stream to verify ui_control delivery
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/v1/ws/stream"
	wsCtx, wsCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer wsCancel()
	wsConn, _, err := websocket.Dial(wsCtx, wsURL, nil)
	if err != nil {
		t.Fatalf("Dial /v1/ws/stream failed: %v", err)
	}
	defer func() { _ = wsConn.CloseNow() }()

	uiCh := make(chan map[string]any, 16)
	syncCh := make(chan map[string]any, 16)
	go func() {
		for {
			msgType, raw, rErr := wsConn.Read(wsCtx)
			if rErr != nil {
				return
			}
			if msgType != websocket.MessageText {
				continue
			}
			var env map[string]any
			if json.Unmarshal(raw, &env) != nil {
				continue
			}
			switch env["type"] {
			case "ui_command":
				if p, ok := env["payload"].(map[string]any); ok {
					select {
					case uiCh <- p:
					default:
					}
				}
			case "state_sync":
				if p, ok := env["payload"].(map[string]any); ok {
					select {
					case syncCh <- p:
					default:
					}
				}
			case "ui_rpc_request":
				p, _ := env["payload"].(map[string]any)
				reqID, _ := p["requestId"].(string)
				method, _ := p["method"].(string)
				reply := map[string]any{
					"type": "ui_rpc_response",
					"payload": map[string]any{
						"requestId": reqID,
						"ok":        true,
						"result": map[string]any{
							"ok":        true,
							"handledBy": "open_browser_tab",
							"method":    method,
							"params":    p["params"],
						},
					},
				}
				if enc, err := json.Marshal(reply); err == nil {
					_ = wsConn.Write(wsCtx, websocket.MessageText, enc)
				}
			}
		}
	}()

	// 1. ui_control: navigate to settings#ai-mcp
	uiRes, isErr, txt := callTool(t, ts.URL, sid, 2, "ui_control", map[string]any{
		"action":  "navigate",
		"view":    "settings",
		"section": "ai-mcp",
	})
	if isErr {
		t.Fatalf("ui_control navigate failed: %s", txt)
	}
	if int(uiRes["deliveredClients"].(float64)) != 1 {
		t.Fatalf("expected deliveredClients=1, got %v", uiRes["deliveredClients"])
	}
	select {
	case cmd := <-uiCh:
		if cmd["action"] != "navigate" || cmd["view"] != "setup" || cmd["section"] != "ai-mcp" {
			t.Fatalf("unexpected ui_command payload: %+v", cmd)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for ui_command over /v1/ws/stream")
	}

	// 1a. Fine-grained live DOM ui_control: inspect, click, set_checked, open_dropdown, select_option, scroll_to
	inspRes, isErr, txt := callTool(t, ts.URL, sid, 201, "ui_control", map[string]any{
		"action": "inspect",
		"query":  "lap",
		"scope":  "all",
	})
	if isErr || inspRes["method"] != "ui.inspect" {
		t.Fatalf("expected ui_control inspect to execute ui.inspect RPC on open tab, got isErr=%v txt=%s", isErr, txt)
	}
	clickRes, isErr, txt := callTool(t, ts.URL, sid, 202, "ui_control", map[string]any{
		"action": "click",
		"target": "All",
	})
	if isErr || clickRes["method"] != "ui.interact" {
		t.Fatalf("expected ui_control click to execute ui.interact RPC on open tab, got isErr=%v txt=%s", isErr, txt)
	}
	clickParams, _ := clickRes["params"].(map[string]any)
	if clickParams["operation"] != "click" || clickParams["target"] != "All" {
		t.Fatalf("unexpected ui.interact click params: %+v", clickParams)
	}
	selOptRes, isErr, txt := callTool(t, ts.URL, sid, 203, "ui_control", map[string]any{
		"action": "select_option",
		"target": "Timing Hardware",
		"option": "RotorHazard",
	})
	if isErr || selOptRes["method"] != "ui.interact" {
		t.Fatalf("expected ui_control select_option to execute ui.interact RPC, got isErr=%v txt=%s", isErr, txt)
	}
	// Ensure /v1/ui:interact does NOT emit a redundant state_sync that would close open dropdowns/modals
	select {
	case unexpectedSync := <-syncCh:
		t.Fatalf("did not expect state_sync broadcast for /v1/ui:interact, got %+v", unexpectedSync)
	case <-time.After(60 * time.Millisecond):
	}

	// 1b. Live screen-follow + immediate 0 ms state_sync when Claude mutates practice
	_, isErr, txt = callTool(t, ts.URL, sid, 200, "practice_manage_session", map[string]any{
		"action": "create",
		"name":   "Live Follow Pack",
	})
	if isErr {
		t.Fatalf("practice_manage_session create failed: %s", txt)
	}
	select {
	case followCmd := <-uiCh:
		if followCmd["action"] != "navigate" || followCmd["view"] != "practice" {
			t.Fatalf("expected automatic live screen follow to practice, got %+v", followCmd)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for automatic live screen follow ui_command")
	}
	select {
	case syncEvt := <-syncCh:
		if syncEvt == nil {
			t.Fatalf("expected non-nil state_sync payload")
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for immediate 0 ms state_sync over /v1/ws/stream")
	}

	// 2. firmware_manage: open-tab UI RPC roundtrip + error when zero browser tabs are open
	fwList, isErr, txt := callTool(t, ts.URL, sid, 3, "firmware_manage", map[string]any{
		"action": "list_images",
	})
	if isErr {
		t.Fatalf("firmware_manage list_images failed: %s", txt)
	}
	imgs, _ := fwList["images"].([]any)
	if len(imgs) < 10 {
		t.Fatalf("expected >= 10 catalog firmware images, got %d", len(imgs))
	}
	if int(fwList["openUiTabs"].(float64)) != 1 {
		t.Fatalf("expected openUiTabs=1 while browser tab is connected, got %v", fwList["openUiTabs"])
	}

	// With the open browser tab connected, detect_board & flash_timer drive the tab over ui_rpc_request -> ui_rpc_response
	detRes, isErr, txt := callTool(t, ts.URL, sid, 301, "firmware_manage", map[string]any{
		"action": "detect_board",
	})
	if isErr || detRes["handledBy"] != "open_browser_tab" || detRes["method"] != "flasher.detect" {
		t.Fatalf("expected detect_board to execute via open browser tab UI RPC, got isErr=%v txt=%s", isErr, txt)
	}
	flashTabRes, isErr, txt := callTool(t, ts.URL, sid, 302, "firmware_manage", map[string]any{
		"action":     "flash_timer",
		"role":       "hub",
		"timerLabel": "H1",
		"confirm":    true,
	})
	if isErr || flashTabRes["handledBy"] != "open_browser_tab" || flashTabRes["method"] != "flasher.flash" {
		t.Fatalf("expected flash_timer to execute via open browser tab UI RPC, got isErr=%v txt=%s", isErr, txt)
	}

	_, isErr, errTxt := callTool(t, ts.URL, sid, 4, "firmware_manage", map[string]any{
		"action": "flash_timer",
		"role":   "hub",
	})
	if !isErr || !strings.Contains(errTxt, "confirm: true") {
		t.Fatalf("expected confirm: true guard on firmware_manage flash_timer, got isErr=%v txt=%q", isErr, errTxt)
	}

	// Close the browser tab WebSocket and verify real-hardware firmware_manage requires an open SlapRF UI tab
	_ = wsConn.Close(websocket.StatusNormalClosure, "tab closed")
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		chk, _, _ := callTool(t, ts.URL, sid, 303, "firmware_manage", map[string]any{"action": "list_images"})
		if int(chk["openUiTabs"].(float64)) == 0 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	_, isErr, noTabTxt := callTool(t, ts.URL, sid, 304, "firmware_manage", map[string]any{
		"action": "detect_board",
	})
	if !isErr || !strings.Contains(noTabTxt, "no SlapRF browser tab is open") {
		t.Fatalf("expected clear open-tab requirement error when tab is closed, got isErr=%v txt=%q", isErr, noTabTxt)
	}

	// Switch to simulation workspace and flash simulated board #1
	_, isErr, txt = callTool(t, ts.URL, sid, 5, "sim_control", map[string]any{
		"action":  "configure",
		"running": true,
	})
	if isErr {
		t.Fatalf("sim_control failed: %s", txt)
	}
	simFlash, isErr, txt := callTool(t, ts.URL, sid, 6, "firmware_manage", map[string]any{
		"action":     "flash_timer",
		"simTimerId": 1,
		"role":       "hub",
		"hubLink":    "ble",
		"timerLabel": "H1",
		"confirm":    true,
	})
	if isErr || simFlash["ok"] != true {
		t.Fatalf("simulated firmware_manage flash_timer failed: %s", txt)
	}

	// 3. ml_manage: status, configure ('ai'), & pack_loop_configure
	mlSt, isErr, txt := callTool(t, ts.URL, sid, 7, "ml_manage", map[string]any{
		"action": "status",
	})
	mlCfg, _ := mlSt["config"].(map[string]any)
	if isErr || mlCfg == nil || mlCfg["detectorMode"] == nil {
		t.Fatalf("ml_manage status failed: %s", txt)
	}
	mlUpd, isErr, txt := callTool(t, ts.URL, sid, 8, "ml_manage", map[string]any{
		"action":       "configure",
		"detectorMode": "ai",
	})
	mlUpdCfg, _ := mlUpd["config"].(map[string]any)
	if isErr || mlUpdCfg["detectorMode"] != "ai" {
		t.Fatalf("ml_manage configure failed: %s", txt)
	}
	_, isErr, txt = callTool(t, ts.URL, sid, 9, "ml_manage", map[string]any{
		"action": "pack_loop_configure",
		"payload": map[string]any{
			"enabled":      true,
			"quietSeconds": 15,
			"minLaps":      3,
		},
	})
	if isErr {
		t.Fatalf("ml_manage pack_loop_configure failed: %s", txt)
	}

	// 4. gatecam_manage: state & list_passes
	gcSt, isErr, txt := callTool(t, ts.URL, sid, 10, "gatecam_manage", map[string]any{
		"action": "state",
	})
	if isErr || gcSt == nil {
		t.Fatalf("gatecam_manage state failed: %s", txt)
	}

	// 5. slaprf_hardware_manage ('network') & external_hardware_manage ('fpvgate')
	_, isErr, txt = callTool(t, ts.URL, sid, 11, "slaprf_hardware_manage", map[string]any{
		"transport": "network",
		"action":    "status",
	})
	if isErr {
		t.Fatalf("slaprf_hardware_manage network status failed: %s", txt)
	}
	_, isErr, txt = callTool(t, ts.URL, sid, 12, "external_hardware_manage", map[string]any{
		"system": "fpvgate",
		"action": "status",
	})
	if isErr {
		t.Fatalf("external_hardware_manage fpvgate status failed: %s", txt)
	}
}

func TestMCPRaceConfigureAutoGeneratesBracketAndChecksInRoster(t *testing.T) {
	_, ts := newTestPortableServer(t)
	_, sid, _ := postMCP(t, ts.URL, "", "", 1, "initialize", map[string]any{
		"protocolVersion": mcp.LatestProtocolVersion,
	})

	// Exact sequence an LLM uses when asked:
	// "Create a new race with 6 pilots, double elimination with chase the ace finals"
	// (calling configure WITHOUT passing generate: true, then adding 2 extra pilots).
	_, isErr, txt := callTool(t, ts.URL, sid, 2, "race_manage_session", map[string]any{
		"action": "create",
		"name":   "6-Pilot Double Elim",
	})
	if isErr {
		t.Fatalf("race create failed: %s", txt)
	}
	cfgRes, isErr, txt := callTool(t, ts.URL, sid, 3, "race_manage_session", map[string]any{
		"action": "configure",
		"config": map[string]any{
			"mainFormat":   "double_elimination",
			"finalsFormat": "chase_the_ace",
		},
	})
	if isErr {
		t.Fatalf("race configure failed: %s", txt)
	}
	raceSum, _ := cfgRes["race"].(map[string]any)
	if raceSum == nil || raceSum["generated"] != true || raceSum["templateId"] != "double_elimination" {
		t.Fatalf("expected configure without explicit generate to auto-generate double_elimination bracket, got: %s", txt)
	}
	if int(raceSum["checkedInCount"].(float64)) != 8 {
		t.Fatalf("expected existing 8 directory pilots auto-checked-in when checkedInCount==0, got: %s", txt)
	}

	// Unchecking slots 7 & 8 leaves an exact 6-pilot Double Elimination + Chase the Ace bracket
	for _, sl := range []int{7, 8} {
		_, isErr, txt = callTool(t, ts.URL, sid, 30+sl, "race_manage_roster", map[string]any{
			"action":    "update_pilot",
			"slotIndex": sl,
			"checkedIn": false,
		})
		if isErr {
			t.Fatalf("uncheck slot %d failed: %s", sl, txt)
		}
	}
	p6Res, isErr, txt := callTool(t, ts.URL, sid, 5, "race_manage_session", map[string]any{
		"action": "configure",
		"config": map[string]any{
			"mainFormat":   "double_elimination",
			"finalsFormat": "chase_the_ace",
		},
	})
	if isErr {
		t.Fatalf("re-configure for 6 pilots failed: %s", txt)
	}
	finalRace, _ := p6Res["race"].(map[string]any)
	if int(finalRace["checkedInCount"].(float64)) != 6 || int(finalRace["heatCount"].(float64)) < 5 {
		t.Fatalf("expected 6 checked-in pilots and >= 5 generated double-elim heats, got: %s", txt)
	}
}

func TestMCPBracketEditorControlsAndFullSpecDiscovery(t *testing.T) {
	_, ts := newTestPortableServer(t)
	_, sid, _ := postMCP(t, ts.URL, "", "", 1, "initialize", map[string]any{
		"protocolVersion": mcp.LatestProtocolVersion,
	})

	// 1. Create a 6-pilot Double Elimination race
	_, isErr, txt := callTool(t, ts.URL, sid, 2, "race_manage_session", map[string]any{
		"action":     "create",
		"name":       "Editor Test Cup",
		"checkInAll": true,
		"templateId": "double_elimination",
	})
	if isErr {
		t.Fatalf("create race failed: %s", txt)
	}

	// 2. Inspect bracket lineups via race_manage_heats(action='list')
	bkt, isErr, txt := callTool(t, ts.URL, sid, 3, "race_manage_heats", map[string]any{
		"action": "list",
	})
	if isErr {
		t.Fatalf("race_manage_heats list failed: %s", txt)
	}
	heats, _ := bkt["heats"].([]any)
	if len(heats) < 2 {
		t.Fatalf("expected >= 2 heats, got %d (%s)", len(heats), txt)
	}
	h0 := heats[0].(map[string]any)
	h1 := heats[1].(map[string]any)
	h0ID := h0["id"].(string)
	h1ID := h1["id"].(string)
	round0ID := h0["roundId"].(string)
	pilotA := h0["seats"].([]any)[1].(map[string]any)["callsign"].(string)
	pilotB := h1["seats"].([]any)[1].(map[string]any)["callsign"].(string)
	if pilotA == "" || pilotB == "" || pilotA == pilotB {
		t.Fatalf("expected two distinct seated callsigns, got %q and %q", pilotA, pilotB)
	}

	// 3. Swap pilots across heats by callsign (`swap_seats` -> POST /seats:swap)
	swapRes, isErr, txt := callTool(t, ts.URL, sid, 4, "race_manage_heats", map[string]any{
		"action": "swap_seats",
		"pilotA": pilotA,
		"pilotB": pilotB,
	})
	if isErr {
		t.Fatalf("swap_seats by callsign failed: %s", txt)
	}
	afterHeats := swapRes["bracket"].(map[string]any)["heats"].([]any)
	gotH0Seat2 := afterHeats[0].(map[string]any)["seats"].([]any)[1].(map[string]any)["callsign"].(string)
	gotH1Seat2 := afterHeats[1].(map[string]any)["seats"].([]any)[1].(map[string]any)["callsign"].(string)
	if gotH0Seat2 != pilotB || gotH1Seat2 != pilotA {
		t.Fatalf("expected swapped seats (%q in %s, %q in %s), got (%q, %q)", pilotB, h0ID, pilotA, h1ID, gotH0Seat2, gotH1Seat2)
	}

	// 4. Change seat VTX channel via update_seat (`PATCH /heats/{heatId}/seats/{seatIndex}`), create a round, and append a heat to it
	chRes, isErr, txt := callTool(t, ts.URL, sid, 5, "race_manage_heats", map[string]any{
		"action":      "update_seat",
		"heatId":      h0ID,
		"seatIndex":   2,
		"channelCode": "F4",
	})
	if isErr {
		t.Fatalf("update_seat channelCode failed: %s", txt)
	}
	gotChanCode := chRes["bracket"].(map[string]any)["heats"].([]any)[0].(map[string]any)["seats"].([]any)[1].(map[string]any)["channelCode"].(string)
	if gotChanCode != "F4" {
		t.Fatalf("expected seat 2 channelCode F4, got %q", gotChanCode)
	}

	addRoundRes, isErr, txt := callTool(t, ts.URL, sid, 6, "race_manage_rounds", map[string]any{
		"action":    "create",
		"stageRef":  "1",
		"title":     "Exhibition Round",
		"heatCount": 1,
	})
	if isErr {
		t.Fatalf("race_manage_rounds create failed: %s", txt)
	}
	roundsList := addRoundRes["bracket"].(map[string]any)["rounds"].([]any)
	exhibitionRoundID := roundsList[len(roundsList)-1].(map[string]any)["id"].(string)

	addHeatRes, isErr, txt := callTool(t, ts.URL, sid, 7, "race_manage_heats", map[string]any{
		"action":  "add_heat",
		"roundId": exhibitionRoundID,
	})
	if isErr {
		t.Fatalf("add_heat failed: %s", txt)
	}
	afterExhibHeats := 0
	for _, item := range addHeatRes["bracket"].(map[string]any)["heats"].([]any) {
		if item.(map[string]any)["roundId"].(string) == exhibitionRoundID {
			afterExhibHeats++
		}
	}
	if afterExhibHeats != 2 {
		t.Fatalf("expected round %s heat count 1 -> 2 after add_heat, got %d", exhibitionRoundID, afterExhibHeats)
	}

	connRes, isErr, txt := callTool(t, ts.URL, sid, 71, "race_manage_rounds", map[string]any{
		"action":  "list_connections",
		"roundId": round0ID,
	})
	if isErr || connRes["connections"] == nil {
		t.Fatalf("race_manage_rounds list_connections failed: %s", txt)
	}

	// 5. Verify slaprf_api_search embeds RESTful seat/round/stage OpenAPI YAML + schemas AND AsyncAPI WebSocket schemas
	openSearch, isErr, txt := callTool(t, ts.URL, sid, 8, "slaprf_api_search", map[string]any{
		"query": "/seats/{seatIndex}",
	})
	if isErr {
		t.Fatalf("slaprf_api_search openapi failed: %s", txt)
	}
	schemasMap, _ := openSearch["schemas"].(map[string]any)
	seatSchema, _ := schemasMap["RaceHeatSeatUpdateRequest"].(string)
	if !strings.Contains(seatSchema, "pilotSlotIndex") || !strings.Contains(seatSchema, "channelCode") {
		t.Fatalf("expected resolved RaceHeatSeatUpdateRequest schema, got: %s", txt)
	}

	asyncSearch, isErr, txt := callTool(t, ts.URL, sid, 9, "slaprf_api_search", map[string]any{
		"spec":  "asyncapi",
		"query": "ui_rpc_request",
	})
	if isErr {
		t.Fatalf("slaprf_api_search asyncapi failed: %s", txt)
	}
	if int(asyncSearch["asyncApiChannelCount"].(float64)) < 1 {
		t.Fatalf("expected >= 1 matching AsyncAPI channel, got: %s", txt)
	}

	// 6. Verify HTTP GET /v1/specs/openapi.yaml and /v1/specs/asyncapi.yaml work via slaprf_api_call
	specCall, isErr, txt := callTool(t, ts.URL, sid, 10, "slaprf_api_call", map[string]any{
		"method": "GET",
		"path":   "/v1/specs/openapi.yaml",
	})
	bodyStr, _ := specCall["text"].(string)
	if isErr || !strings.Contains(bodyStr, "openapi: 3.1.0") {
		t.Fatalf("GET /v1/specs/openapi.yaml failed: %s", txt)
	}

	// 7. Verify sim_hardware_manage role/label top-level fields and hub_usb connect
	_, isErr, txt = callTool(t, ts.URL, sid, 11, "sim_control", map[string]any{
		"action":  "configure",
		"running": true,
	})
	if isErr {
		t.Fatalf("sim_control enable failed: %s", txt)
	}
	_, isErr, txt = callTool(t, ts.URL, sid, 12, "sim_hardware_manage", map[string]any{
		"target": "slaprf_board",
		"action": "add",
		"role":   "timer",
		"label":  "T5",
	})
	if isErr || (!strings.Contains(txt, `"timerLabel":"T5"`) && !strings.Contains(txt, `"timerLabel": "T5"`)) {
		t.Fatalf("expected flashed simulated Spoke T5 from role/label args, got: %s", txt)
	}
	hubConn, isErr, txt := callTool(t, ts.URL, sid, 13, "sim_hardware_manage", map[string]any{
		"target":    "hub_usb",
		"action":    "set",
		"connected": true,
	})
	if isErr || hubConn["connected"] != true {
		t.Fatalf("expected hub_usb set connected=true, got: %s", txt)
	}

	// 8. Verify ui_control focus_node action (DAG pan/zoom & Table scroll focus) and zoom bounds validation
	focusRes, isErr, txt := callTool(t, ts.URL, sid, 14, "ui_control", map[string]any{
		"action":    "focus_node",
		"focusNode": "semifinals",
		"setupView": "graph",
		"zoom":      1.25,
	})
	if isErr || focusRes["ok"] != true {
		t.Fatalf("expected ui_control focus_node to succeed, got: %s", txt)
	}
	_, zoomErr, _ := callTool(t, ts.URL, sid, 15, "ui_control", map[string]any{
		"action":    "focus_node",
		"focusNode": "finals",
		"zoom":      4.5,
	})
	if !zoomErr {
		t.Fatalf("expected out-of-range zoom=4.5 to return validation error")
	}

	// 9. Verify UI page context sync (`PUT /v1/ui/state`, `ui_control(action='get_state')`, and `system_get_overview.uiScreen`)
	_, isErr, txt = callTool(t, ts.URL, sid, 16, "slaprf_api_call", map[string]any{
		"method": "PUT",
		"path":   "/v1/ui/state",
		"body": map[string]any{
			"route":    "races",
			"hash":     "#/races/editor-test-cup/review",
			"tab":      "review",
			"raceId":   "current",
			"raceName": "Editor Test Cup",
		},
	})
	if isErr {
		t.Fatalf("PUT /v1/ui/state failed: %s", txt)
	}
	uiStateRes, isErr, txt := callTool(t, ts.URL, sid, 17, "ui_control", map[string]any{
		"action": "get_state",
	})
	uiCtxMap, _ := uiStateRes["context"].(map[string]any)
	if isErr || uiCtxMap == nil || uiCtxMap["route"] != "races" || uiCtxMap["tab"] != "review" {
		t.Fatalf("expected ui_control get_state to return races/review UI context, got: %s", txt)
	}
	ovRes, isErr, txt := callTool(t, ts.URL, sid, 18, "system_get_overview", map[string]any{})
	if isErr || ovRes["uiScreen"] == nil {
		t.Fatalf("expected system_get_overview to expose uiScreen, got: %s", txt)
	}

	// 10. Switch back to real workspace (where Editor Test Cup lives) and verify pilot_analytics + race_marshal_pilot(delete_lap)
	_, isErr, txt = callTool(t, ts.URL, sid, 19, "sim_control", map[string]any{
		"action":  "configure",
		"running": false,
	})
	if isErr {
		t.Fatalf("sim_control disable failed: %s", txt)
	}
	// Add two manual laps to seat 1 pilot so we can inspect analytics and delete a lap
	seat0Slot := int(afterHeats[0].(map[string]any)["seats"].([]any)[0].(map[string]any)["pilotSlotIndex"].(float64))
	for n := 0; n < 2; n++ {
		_, isErr, txt = callTool(t, ts.URL, sid, 20+n, "race_marshal_pilot", map[string]any{
			"action":        "marshal",
			"heatId":        h0ID,
			"slotIndex":     seat0Slot,
			"marshalAction": "add_lap",
		})
		if isErr {
			t.Fatalf("add_lap %d failed: %s", n+1, txt)
		}
	}
	analyticsRes, isErr, txt := callTool(t, ts.URL, sid, 22, "pilot_analytics", map[string]any{
		"scope": "race",
	})
	if isErr || analyticsRes["fastestLap"] == nil || int(analyticsRes["totalValidLaps"].(float64)) != 2 {
		t.Fatalf("expected pilot_analytics to report 2 valid race laps and fastestLap, got: %s", txt)
	}
	fastestMap := analyticsRes["fastestLap"].(map[string]any)
	targetCid := int(fastestMap["crossingId"].(float64))

	_, isErr, txt = callTool(t, ts.URL, sid, 23, "race_marshal_pilot", map[string]any{
		"action":     "delete_lap",
		"heatId":     h0ID,
		"slotIndex":  seat0Slot,
		"crossingId": targetCid,
	})
	if isErr {
		t.Fatalf("race_marshal_pilot delete_lap failed: %s", txt)
	}
	afterAnalytics, isErr, txt := callTool(t, ts.URL, sid, 24, "pilot_analytics", map[string]any{
		"scope":  "race",
		"heatId": h0ID,
	})
	if isErr || int(afterAnalytics["totalValidLaps"].(float64)) != 1 {
		t.Fatalf("expected 1 remaining valid lap after delete_lap, got: %s", txt)
	}

	// 11. Verify GET /v1/specs/SKILL.md and byte-for-byte parity with repo-root skills/slaprf/SKILL.md
	skillCall, isErr, txt := callTool(t, ts.URL, sid, 25, "slaprf_api_call", map[string]any{
		"method": "GET",
		"path":   "/v1/specs/SKILL.md",
	})
	skillText, _ := skillCall["text"].(string)
	if isErr || !strings.Contains(skillText, "name: slaprf") || !strings.Contains(skillText, "pilot_analytics") {
		t.Fatalf("GET /v1/specs/SKILL.md failed or missing pilot_analytics docs: %s", txt)
	}
	rootSkillBytes, err := os.ReadFile(filepath.Join("..", "..", "skills", "slaprf", "SKILL.md"))
	if err != nil {
		t.Fatalf("read skills/slaprf/SKILL.md: %v", err)
	}
	if string(rootSkillBytes) != skillText {
		t.Fatalf("skills/slaprf/SKILL.md drifted from internal/specs/SKILL.md")
	}
}

func toStrings(v any) []string {
	arr, ok := v.([]any)
	if !ok {
		if sArr, ok2 := v.([]string); ok2 {
			return sArr
		}
		return nil
	}
	out := make([]string, 0, len(arr))
	for _, item := range arr {
		if s, isStr := item.(string); isStr {
			out = append(out, s)
		}
	}
	return out
}
