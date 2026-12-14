package portable

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
)

func TestMCPServerStartStopAndOneClickClientConnectDisconnect(t *testing.T) {
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "mcp-mgr-test.db")
	srv := NewServer(Config{
		DBPath:   dbPath,
		StaticFS: fstest.MapFS{"index.html": {Data: []byte("<html></html>")}},
	})
	defer srv.Close()

	agyPath := filepath.Join(tmp, ".gemini", "config", "mcp_config.json")
	claudeCodePath := filepath.Join(tmp, ".claude.json")
	claudeDesktopPath := filepath.Join(tmp, "Claude", "claude_desktop_config.json")
	codexPath := filepath.Join(tmp, ".codex", "config.toml")

	// Seed pre-existing user settings and unrelated MCP servers to prove atomic read-modify-write preserves everything
	if err := os.MkdirAll(filepath.Dir(claudeDesktopPath), 0o700); err != nil {
		t.Fatalf("mkdir Claude dir: %v", err)
	}
	if err := os.WriteFile(claudeDesktopPath, []byte(`{
  "preferences": {
    "coworkWebSearchEnabled": true,
    "sidebarMode": "epitaxy"
  },
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem"]
    }
  }
}`), 0o600); err != nil {
		t.Fatalf("seed claude_desktop_config.json: %v", err)
	}

	if err := os.WriteFile(claudeCodePath, []byte(`{
  "numStartups": 12,
  "mcpServers": {
    "other": {"type": "http", "url": "http://127.0.0.1:9999/mcp"}
  },
  "projects": {
    "/tmp/work": {
      "mcpServers": {
        "slaprf": {"type": "http", "url": "http://127.0.0.1:8090/mcp"}
      }
    }
  }
}`), 0o600); err != nil {
		t.Fatalf("seed .claude.json: %v", err)
	}

	if err := os.MkdirAll(filepath.Dir(codexPath), 0o700); err != nil {
		t.Fatalf("mkdir .codex dir: %v", err)
	}
	if err := os.WriteFile(codexPath, []byte(`notify = ["codex-notify"]

[mcp_servers.node_repl]
command = "/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node_repl"

[desktop]
ambient-suggestions-enabled = false
`), 0o600); err != nil {
		t.Fatalf("seed config.toml: %v", err)
	}

	srv.mcpMgr.mu.Lock()
	srv.mcpMgr.paths = mcpClientPaths{
		agyConfigPath:         agyPath,
		agyInstalled:          func() bool { return true },
		claudeCodeConfigPath:  claudeCodePath,
		claudeCodeInstalled:   func() bool { return true },
		claudeDesktopPath:     claudeDesktopPath,
		claudeDesktopDetected: func() bool { return true },
		codexConfigPath:       codexPath,
		codexInstalled:        func() bool { return false }, // simulate Codex not installed initially
		slaprfStdioBin:        func() string { return "/Users/pilot/.local/bin/slaprf" },
		runCLIs:               false,
	}
	srv.mcpMgr.mu.Unlock()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Initial GET /v1/mcp/status -> enabled=true, claude-code detected as connected via project scope, others disconnected
	res0, err := http.Get(ts.URL + "/v1/mcp/status")
	if err != nil {
		t.Fatalf("GET /v1/mcp/status: %v", err)
	}
	var st0 MCPServerStatus
	if err := json.NewDecoder(res0.Body).Decode(&st0); err != nil {
		t.Fatalf("decode MCPServerStatus: %v", err)
	}
	_ = res0.Body.Close()
	if !st0.Enabled || st0.ToolCount < 35 {
		t.Fatalf("unexpected initial MCP status: %+v", st0)
	}

	clientByID := func(st MCPServerStatus, id MCPClientID) MCPClientInfo {
		for _, c := range st.Clients {
			if c.ID == id {
				return c
			}
		}
		t.Fatalf("missing client %s in %+v", id, st.Clients)
		return MCPClientInfo{}
	}
	if clientByID(st0, MCPClientAntigravity).Connected {
		t.Fatalf("expected antigravity disconnected initially")
	}
	if !clientByID(st0, MCPClientClaudeCode).Connected {
		t.Fatalf("expected claude-code connected initially from project mcpServers")
	}
	if clientByID(st0, MCPClientClaudeDesktop).Connected {
		t.Fatalf("expected claude-desktop disconnected initially")
	}
	if clientByID(st0, MCPClientCodex).Installed {
		t.Fatalf("expected codex installed=false initially")
	}

	// 2. Connect Antigravity, Claude Desktop, and Codex (after marking Codex installed)
	srv.mcpMgr.mu.Lock()
	srv.mcpMgr.paths.codexInstalled = func() bool { return true }
	srv.mcpMgr.mu.Unlock()

	for _, id := range []MCPClientID{MCPClientAntigravity, MCPClientClaudeDesktop, MCPClientCodex} {
		resp, cErr := http.Post(ts.URL+"/v1/mcp/clients/"+string(id)+":connect", "application/json", nil)
		if cErr != nil {
			t.Fatalf("POST connect %s: %v", id, cErr)
		}
		var st MCPServerStatus
		if err := json.NewDecoder(resp.Body).Decode(&st); err != nil {
			t.Fatalf("decode connect %s: %v", id, err)
		}
		_ = resp.Body.Close()
		if !clientByID(st, id).Connected {
			t.Fatalf("expected %s connected after :connect, got %+v", id, clientByID(st, id))
		}
	}

	// Verify Antigravity mcp_config.json includes eager tool definitions so Gemini skips lazy schema file-read turns
	agyDoc, _, err := readJSONMap(agyPath)
	if err != nil {
		t.Fatalf("read updated Antigravity mcp_config.json: %v", err)
	}
	agyServers, _ := agyDoc["mcpServers"].(map[string]any)
	slaprfAgy, _ := agyServers["slaprf"].(map[string]any)
	agyTools, _ := slaprfAgy["tools"].(map[string]any)
	uiCtrlTool, _ := agyTools["ui_control"].(map[string]any)
	if uiCtrlTool["eager"] != true {
		t.Fatalf("expected ui_control eager=true in Antigravity mcp_config.json, got %+v", slaprfAgy)
	}

	// Verify Claude Desktop config preserved `preferences` and `filesystem` MCP server while adding `slaprf` stdio command
	desktopDoc, _, err := readJSONMap(claudeDesktopPath)
	if err != nil {
		t.Fatalf("read updated claude_desktop_config.json: %v", err)
	}
	prefs, _ := desktopDoc["preferences"].(map[string]any)
	if prefs["sidebarMode"] != "epitaxy" {
		t.Fatalf("expected claude_desktop_config.json preferences preserved, got %+v", desktopDoc)
	}
	desktopServers, _ := desktopDoc["mcpServers"].(map[string]any)
	if desktopServers["filesystem"] == nil {
		t.Fatalf("expected existing filesystem server preserved in claude_desktop_config.json")
	}
	slaprfDesktop, _ := desktopServers["slaprf"].(map[string]any)
	if slaprfDesktop["command"] != "/Users/pilot/.local/bin/slaprf" {
		t.Fatalf("unexpected slaprf command in claude_desktop_config.json: %+v", slaprfDesktop)
	}

	// Verify Codex config.toml preserved `[mcp_servers.node_repl]` and `[desktop]` while adding `[mcp_servers.slaprf]`
	codexRaw, err := os.ReadFile(codexPath)
	if err != nil {
		t.Fatalf("read updated config.toml: %v", err)
	}
	if !strings.Contains(string(codexRaw), "[mcp_servers.node_repl]") ||
		!strings.Contains(string(codexRaw), "[desktop]") ||
		!strings.Contains(string(codexRaw), "[mcp_servers.slaprf]") {
		t.Fatalf("unexpected codex config.toml after connect:\n%s", string(codexRaw))
	}

	// 3. Disconnect all 4 clients and verify configs stay valid & preserve unrelated entries
	for _, id := range []MCPClientID{MCPClientAntigravity, MCPClientClaudeCode, MCPClientClaudeDesktop, MCPClientCodex} {
		resp, dErr := http.Post(ts.URL+"/v1/mcp/clients/"+string(id)+":disconnect", "application/json", nil)
		if dErr != nil {
			t.Fatalf("POST disconnect %s: %v", id, dErr)
		}
		var st MCPServerStatus
		if err := json.NewDecoder(resp.Body).Decode(&st); err != nil {
			t.Fatalf("decode disconnect %s: %v", id, err)
		}
		_ = resp.Body.Close()
		if clientByID(st, id).Connected {
			t.Fatalf("expected %s disconnected after :disconnect", id)
		}
	}
	codexAfterRm, _ := os.ReadFile(codexPath)
	if strings.Contains(string(codexAfterRm), "slaprf") || !strings.Contains(string(codexAfterRm), "[mcp_servers.node_repl]") {
		t.Fatalf("unexpected codex config.toml after disconnect:\n%s", string(codexAfterRm))
	}

	// 4. Stop Local MCP Server via PUT /v1/mcp/config -> `/mcp` returns 503 Service Unavailable; re-enable -> `/mcp` responds 200 OK
	reqStop, _ := http.NewRequest(http.MethodPut, ts.URL+"/v1/mcp/config", bytes.NewBufferString(`{"enabled":false}`))
	reqStop.Header.Set("Content-Type", "application/json")
	resStop, err := http.DefaultClient.Do(reqStop)
	if err != nil {
		t.Fatalf("PUT /v1/mcp/config false: %v", err)
	}
	_ = resStop.Body.Close()
	if resStop.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from PUT /v1/mcp/config, got %d", resStop.StatusCode)
	}

	initBody := `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"test","version":"1.0"}}}`
	mcpStoppedResp, err := http.Post(ts.URL+"/mcp", "application/json", bytes.NewBufferString(initBody))
	if err != nil {
		t.Fatalf("POST /mcp while stopped: %v", err)
	}
	_ = mcpStoppedResp.Body.Close()
	if mcpStoppedResp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 Service Unavailable when MCP server is stopped, got %d", mcpStoppedResp.StatusCode)
	}

	reqStart, _ := http.NewRequest(http.MethodPut, ts.URL+"/v1/mcp/config", bytes.NewBufferString(`{"enabled":true}`))
	reqStart.Header.Set("Content-Type", "application/json")
	resStart, err := http.DefaultClient.Do(reqStart)
	if err != nil {
		t.Fatalf("PUT /v1/mcp/config true: %v", err)
	}
	_ = resStart.Body.Close()

	mcpRunningResp, err := http.Post(ts.URL+"/mcp", "application/json", bytes.NewBufferString(initBody))
	if err != nil {
		t.Fatalf("POST /mcp while running: %v", err)
	}
	_ = mcpRunningResp.Body.Close()
	if mcpRunningResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 OK when MCP server is re-enabled, got %d", mcpRunningResp.StatusCode)
	}
}
