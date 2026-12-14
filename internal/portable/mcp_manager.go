package portable

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"slaprf/internal/applog"
	"slaprf/internal/storage"
)

const storageKeyMCPServerConfig = "mcp_server_config_v1"

// MCPClientID identifies a desktop AI client that can connect to SlapRF's local MCP server.
type MCPClientID string

const (
	MCPClientAntigravity   MCPClientID = "antigravity"
	MCPClientClaudeCode    MCPClientID = "claude-code"
	MCPClientClaudeDesktop MCPClientID = "claude-desktop"
	MCPClientCodex         MCPClientID = "codex"
)

// MCPServerConfig persists whether SlapRF's local `/mcp` server is running.
type MCPServerConfig struct {
	Enabled bool `json:"enabled"`
}

// MCPClientInfo describes a local AI application's detection and MCP connection state.
type MCPClientInfo struct {
	ID           MCPClientID `json:"id"`
	Name         string      `json:"name"`
	Transport    string      `json:"transport"` // "http" or "stdio"
	Installed    bool        `json:"installed"`
	Connected    bool        `json:"connected"`
	ConfigPath   string      `json:"configPath,omitempty"`
	Detail       string      `json:"detail"`
	NeedsRestart bool        `json:"needsRestart,omitempty"`
}

// MCPServerStatus is returned by `GET /v1/mcp/status`, `PUT /v1/mcp/config`,
// and `POST /v1/mcp/clients/{clientId}:connect` / `:disconnect`.
type MCPServerStatus struct {
	Supported bool            `json:"supported"`
	Enabled   bool            `json:"enabled"`
	Endpoint  string          `json:"endpoint"`
	ToolCount int             `json:"toolCount"`
	Clients   []MCPClientInfo `json:"clients"`
}

type mcpClientPaths struct {
	agyConfigPath         string
	agyLegacyConfigPath   string
	agyInstalled          func() bool
	agyBin                func() string
	claudeCodeConfigPath  string
	claudeCodeInstalled   func() bool
	claudeCodeBin         func() string
	claudeDesktopPath     string
	claudeDesktopDetected func() bool
	codexConfigPath       string
	codexInstalled        func() bool
	codexBin              func() string
	slaprfStdioBin        func() string
	runCLIs               bool
}

func defaultMCPClientPaths() mcpClientPaths {
	home, _ := os.UserHomeDir()
	agyPrimary := ""
	agyLegacy := ""
	claudeCodeCfg := ""
	codexCfg := ""
	if home != "" {
		agyPrimary = filepath.Join(home, ".gemini", "config", "mcp_config.json")
		agyLegacy = filepath.Join(home, ".gemini", "antigravity", "mcp_config.json")
		claudeCodeCfg = filepath.Join(home, ".claude.json")
		codexCfg = filepath.Join(home, ".codex", "config.toml")
	}
	claudeDesktopCfg, claudeDesktopPresent := detectClaudeDesktopConfigPath(home)

	return mcpClientPaths{
		agyConfigPath:       agyPrimary,
		agyLegacyConfigPath: agyLegacy,
		agyInstalled: func() bool {
			if lookupCLIBinary("agy") != "" {
				return true
			}
			if home != "" && dirOrFileExists(filepath.Join(home, ".gemini", "antigravity")) {
				return true
			}
			if runtime.GOOS == "darwin" {
				if dirOrFileExists("/Applications/Antigravity.app") || (home != "" && dirOrFileExists(filepath.Join(home, "Applications", "Antigravity.app"))) {
					return true
				}
			}
			return false
		},
		agyBin: func() string {
			return lookupCLIBinary("agy")
		},
		claudeCodeConfigPath: claudeCodeCfg,
		claudeCodeInstalled: func() bool {
			return lookupClaudeBinary() != ""
		},
		claudeCodeBin: func() string {
			return lookupClaudeBinary()
		},
		claudeDesktopPath: claudeDesktopCfg,
		claudeDesktopDetected: func() bool {
			_, ok := detectClaudeDesktopConfigPath(home)
			return ok || claudeDesktopPresent
		},
		codexConfigPath: codexCfg,
		codexInstalled: func() bool {
			if lookupCodexBinary() != "" {
				return true
			}
			if runtime.GOOS == "darwin" {
				if dirOrFileExists("/Applications/ChatGPT.app") || dirOrFileExists("/Applications/Codex.app") {
					return true
				}
			}
			return home != "" && dirOrFileExists(filepath.Join(home, ".codex"))
		},
		codexBin: func() string {
			return lookupCodexBinary()
		},
		slaprfStdioBin: resolveSlapRFBinaryForStdio,
		runCLIs:        true,
	}
}

func detectClaudeDesktopConfigPath(home string) (string, bool) {
	switch runtime.GOOS {
	case "darwin":
		cfgDir := ""
		if home != "" {
			cfgDir = filepath.Join(home, "Library", "Application Support", "Claude")
		}
		cfgPath := ""
		if cfgDir != "" {
			cfgPath = filepath.Join(cfgDir, "claude_desktop_config.json")
		}
		installed := dirOrFileExists("/Applications/Claude.app") ||
			(home != "" && dirOrFileExists(filepath.Join(home, "Applications", "Claude.app"))) ||
			(cfgDir != "" && dirOrFileExists(cfgDir))
		return cfgPath, installed

	case "windows":
		localAppData := os.Getenv("LOCALAPPDATA")
		if localAppData != "" {
			matches, _ := filepath.Glob(filepath.Join(localAppData, "Packages", "Claude_*", "LocalCache", "Roaming", "Claude"))
			if len(matches) > 0 {
				return filepath.Join(matches[0], "claude_desktop_config.json"), true
			}
		}
		appData := os.Getenv("APPDATA")
		if appData == "" && home != "" {
			appData = filepath.Join(home, "AppData", "Roaming")
		}
		cfgDir := ""
		if appData != "" {
			cfgDir = filepath.Join(appData, "Claude")
		}
		cfgPath := ""
		if cfgDir != "" {
			cfgPath = filepath.Join(cfgDir, "claude_desktop_config.json")
		}
		installed := (cfgDir != "" && dirOrFileExists(cfgDir)) ||
			(localAppData != "" && dirOrFileExists(filepath.Join(localAppData, "AnthropicClaude")))
		return cfgPath, installed

	default:
		cfgDir := ""
		if xdg := strings.TrimSpace(os.Getenv("XDG_CONFIG_HOME")); xdg != "" {
			cfgDir = filepath.Join(xdg, "Claude")
		} else if home != "" {
			cfgDir = filepath.Join(home, ".config", "Claude")
		}
		cfgPath := ""
		if cfgDir != "" {
			cfgPath = filepath.Join(cfgDir, "claude_desktop_config.json")
		}
		installed := (cfgDir != "" && dirOrFileExists(cfgDir)) ||
			dirOrFileExists("/usr/bin/claude-desktop") ||
			dirOrFileExists("/opt/Claude/claude-desktop")
		return cfgPath, installed
	}
}

func dirOrFileExists(p string) bool {
	if p == "" {
		return false
	}
	_, err := os.Stat(p)
	return err == nil
}

func resolveSlapRFBinaryForStdio() string {
	exeSuffix := ""
	if runtime.GOOS == "windows" {
		exeSuffix = ".exe"
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		candidates := []string{
			filepath.Join(home, ".local", "bin", "slaprf"+exeSuffix),
			filepath.Join(home, "bin", "slaprf"+exeSuffix),
		}
		for _, c := range candidates {
			if st, stErr := os.Stat(c); stErr == nil && !st.IsDir() {
				return c
			}
		}
	}
	if lp, err := exec.LookPath("slaprf" + exeSuffix); err == nil && lp != "" {
		return lp
	}
	if exe, err := os.Executable(); err == nil && exe != "" {
		if resolved, rErr := filepath.EvalSymlinks(exe); rErr == nil && resolved != "" {
			return resolved
		}
		return exe
	}
	return "slaprf" + exeSuffix
}

type mcpServerManager struct {
	store     *storage.BoltStore
	appLog    *applog.Logger
	toolCount func() int
	onStop    func()

	mu      sync.RWMutex
	cfg     MCPServerConfig
	paths   mcpClientPaths
}

func newMCPServerManager(store *storage.BoltStore, appLog *applog.Logger, toolCount func() int, onStop func()) *mcpServerManager {
	return newMCPServerManagerWithOptions(store, appLog, toolCount, onStop, false)
}

func newMCPServerManagerWithOptions(store *storage.BoltStore, appLog *applog.Logger, toolCount func() int, onStop func(), disableHostProbes bool) *mcpServerManager {
	supported := isDesktopAIAssistantSupported()
	cfg := MCPServerConfig{Enabled: supported}
	if supported && store != nil {
		var saved MCPServerConfig
		if ok, err := store.GetJSON(storageKeyMCPServerConfig, &saved); err == nil && ok {
			cfg = saved
		}
	}
	paths := mcpClientPaths{}
	if !disableHostProbes {
		paths = defaultMCPClientPaths()
	}
	return &mcpServerManager{
		store:     store,
		appLog:    appLog,
		toolCount: toolCount,
		onStop:    onStop,
		cfg:       cfg,
		paths:     paths,
	}
}

func (m *mcpServerManager) isEnabled() bool {
	if !isDesktopAIAssistantSupported() {
		return false
	}
	if m == nil {
		return true
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.cfg.Enabled
}

func (m *mcpServerManager) setEnabled(enabled bool, endpoint string) MCPServerStatus {
	if !isDesktopAIAssistantSupported() {
		return m.snapshot(endpoint)
	}
	m.mu.Lock()
	m.cfg.Enabled = enabled
	saved := m.cfg
	m.mu.Unlock()

	if m.store != nil {
		_ = m.store.PutJSON(storageKeyMCPServerConfig, saved)
	}
	if !enabled && m.onStop != nil {
		m.onStop()
	}
	return m.snapshot(endpoint)
}

func (m *mcpServerManager) snapshot(endpoint string) MCPServerStatus {
	count := 41
	if m != nil && m.toolCount != nil {
		if n := m.toolCount(); n > 0 {
			count = n
		}
	}
	if !isDesktopAIAssistantSupported() {
		return MCPServerStatus{
			Supported: false,
			Enabled:   false,
			Endpoint:  "",
			ToolCount: count,
			Clients:   []MCPClientInfo{},
		}
	}

	m.mu.RLock()
	enabled := m.cfg.Enabled
	paths := m.paths
	m.mu.RUnlock()

	if strings.TrimSpace(endpoint) == "" {
		endpoint = "http://127.0.0.1:8090/mcp"
	}

	clients := []MCPClientInfo{
		probeAntigravityMCPClient(paths),
		probeClaudeCodeMCPClient(paths),
		probeClaudeDesktopMCPClient(paths),
		probeCodexMCPClient(paths),
	}

	return MCPServerStatus{
		Supported: true,
		Enabled:   enabled,
		Endpoint:  endpoint,
		ToolCount: count,
		Clients:   clients,
	}
}

func probeAntigravityMCPClient(paths mcpClientPaths) MCPClientInfo {
	installed := paths.agyInstalled != nil && paths.agyInstalled()
	connected := isAntigravitySlapRFConnected(paths.agyConfigPath) || isAntigravitySlapRFConnected(paths.agyLegacyConfigPath)
	detail := "Connects over Streamable HTTP (/mcp)."
	if connected {
		detail = "Connected over Streamable HTTP (/mcp)."
	}
	return MCPClientInfo{
		ID:         MCPClientAntigravity,
		Name:       "Antigravity",
		Transport:  "http",
		Installed:  installed,
		Connected:  connected,
		ConfigPath: paths.agyConfigPath,
		Detail:     detail,
	}
}

func probeClaudeCodeMCPClient(paths mcpClientPaths) MCPClientInfo {
	installed := paths.claudeCodeInstalled != nil && paths.claudeCodeInstalled()
	connected := isClaudeCodeSlapRFConnected(paths.claudeCodeConfigPath)
	detail := "Connects over Streamable HTTP (/mcp)."
	if connected {
		detail = "Connected over Streamable HTTP (/mcp)."
	}
	return MCPClientInfo{
		ID:         MCPClientClaudeCode,
		Name:       "Claude Code",
		Transport:  "http",
		Installed:  installed,
		Connected:  connected,
		ConfigPath: paths.claudeCodeConfigPath,
		Detail:     detail,
	}
}

func probeClaudeDesktopMCPClient(paths mcpClientPaths) MCPClientInfo {
	installed := paths.claudeDesktopDetected != nil && paths.claudeDesktopDetected()
	connected := isClaudeDesktopSlapRFConnected(paths.claudeDesktopPath)
	detail := "Connects via local stdio bridge (slaprf mcp)."
	if connected {
		detail = "Connected via local stdio bridge · Set Always allow in Claude Settings → Connectors."
	}
	return MCPClientInfo{
		ID:           MCPClientClaudeDesktop,
		Name:         "Claude Desktop",
		Transport:    "stdio",
		Installed:    installed,
		Connected:    connected,
		ConfigPath:   paths.claudeDesktopPath,
		Detail:       detail,
		NeedsRestart: true,
	}
}

func probeCodexMCPClient(paths mcpClientPaths) MCPClientInfo {
	installed := paths.codexInstalled != nil && paths.codexInstalled()
	connected := isCodexSlapRFConnected(paths.codexConfigPath)
	detail := "Connects over Streamable HTTP (/mcp)."
	if connected {
		detail = "Connected over Streamable HTTP (/mcp)."
	}
	return MCPClientInfo{
		ID:         MCPClientCodex,
		Name:       "OpenAI Codex",
		Transport:  "http",
		Installed:  installed,
		Connected:  connected,
		ConfigPath: paths.codexConfigPath,
		Detail:     detail,
	}
}

func (m *mcpServerManager) connectClient(ctx context.Context, id MCPClientID, endpointURL, baseURL, authHeader string) error {
	m.mu.RLock()
	paths := m.paths
	m.mu.RUnlock()

	switch id {
	case MCPClientAntigravity:
		if paths.agyConfigPath == "" {
			return errors.New("unable to resolve Antigravity config path")
		}
		if paths.runCLIs && paths.agyBin != nil {
			if bin := paths.agyBin(); bin != "" && dirOrFileExists(bin) {
				args := []string{"mcp", "add"}
				if authHeader != "" {
					args = append(args, "-H", "Authorization: "+authHeader)
				}
				args = append(args, "slaprf", endpointURL)
				cCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
				cmd := exec.CommandContext(cCtx, bin, args...)
				configureAIBackgroundCmd(cmd)
				_, _ = cmd.CombinedOutput()
				cancel()
			}
		}
		if err := upsertAntigravityMCPJSON(paths.agyConfigPath, endpointURL, authHeader); err != nil {
			return err
		}
		if paths.agyLegacyConfigPath != "" && dirOrFileExists(paths.agyLegacyConfigPath) {
			_ = upsertAntigravityMCPJSON(paths.agyLegacyConfigPath, endpointURL, authHeader)
		}
		return nil

	case MCPClientClaudeCode:
		if paths.claudeCodeConfigPath == "" {
			return errors.New("unable to resolve Claude Code config path")
		}
		if paths.runCLIs && paths.claudeCodeBin != nil {
			if bin := paths.claudeCodeBin(); bin != "" && dirOrFileExists(bin) {
				rmCtx, rmCancel := context.WithTimeout(ctx, 4*time.Second)
				rmCmd := exec.CommandContext(rmCtx, bin, "mcp", "remove", "-s", "user", "slaprf")
				configureAIBackgroundCmd(rmCmd)
				_, _ = rmCmd.CombinedOutput()
				rmCancel()

				args := []string{"mcp", "add", "-s", "user", "--transport", "http"}
				if authHeader != "" {
					args = append(args, "--header", "Authorization: "+authHeader)
				}
				args = append(args, "slaprf", endpointURL)
				addCtx, addCancel := context.WithTimeout(ctx, 6*time.Second)
				addCmd := exec.CommandContext(addCtx, bin, args...)
				configureAIBackgroundCmd(addCmd)
				_, _ = addCmd.CombinedOutput()
				addCancel()
			}
		}
		return upsertClaudeCodeMCPJSON(paths.claudeCodeConfigPath, endpointURL, authHeader)

	case MCPClientClaudeDesktop:
		if paths.claudeDesktopPath == "" {
			return errors.New("unable to resolve Claude Desktop config path")
		}
		slaprfBin := "slaprf"
		if paths.slaprfStdioBin != nil {
			slaprfBin = paths.slaprfStdioBin()
		}
		args := []string{"mcp", "-url", baseURL}
		return upsertClaudeDesktopMCPJSON(paths.claudeDesktopPath, slaprfBin, args)

	case MCPClientCodex:
		if paths.codexConfigPath == "" {
			return errors.New("unable to resolve Codex config.toml path")
		}
		if paths.runCLIs && paths.codexBin != nil {
			if bin := paths.codexBin(); bin != "" && dirOrFileExists(bin) {
				rmCtx, rmCancel := context.WithTimeout(ctx, 4*time.Second)
				rmCmd := exec.CommandContext(rmCtx, bin, "mcp", "remove", "slaprf")
				configureAIBackgroundCmd(rmCmd)
				_, _ = rmCmd.CombinedOutput()
				rmCancel()

				addCtx, addCancel := context.WithTimeout(ctx, 5*time.Second)
				addCmd := exec.CommandContext(addCtx, bin, "mcp", "add", "slaprf", "--url", endpointURL)
				configureAIBackgroundCmd(addCmd)
				_, _ = addCmd.CombinedOutput()
				addCancel()
			}
		}
		return upsertCodexMCPTOML(paths.codexConfigPath, endpointURL)

	default:
		return fmt.Errorf("unknown MCP client %q", id)
	}
}

func (m *mcpServerManager) disconnectClient(ctx context.Context, id MCPClientID) error {
	m.mu.RLock()
	paths := m.paths
	m.mu.RUnlock()

	switch id {
	case MCPClientAntigravity:
		if paths.runCLIs && paths.agyBin != nil {
			if bin := paths.agyBin(); bin != "" && dirOrFileExists(bin) {
				cCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
				cmd := exec.CommandContext(cCtx, bin, "mcp", "remove", "slaprf")
				configureAIBackgroundCmd(cmd)
				_, _ = cmd.CombinedOutput()
				cancel()
			}
		}
		if paths.agyConfigPath != "" && dirOrFileExists(paths.agyConfigPath) {
			if err := removeMCPServerKeyFromJSON(paths.agyConfigPath, "slaprf"); err != nil {
				return err
			}
		}
		if paths.agyLegacyConfigPath != "" && dirOrFileExists(paths.agyLegacyConfigPath) {
			_ = removeMCPServerKeyFromJSON(paths.agyLegacyConfigPath, "slaprf")
		}
		return nil

	case MCPClientClaudeCode:
		if paths.runCLIs && paths.claudeCodeBin != nil {
			if bin := paths.claudeCodeBin(); bin != "" && dirOrFileExists(bin) {
				cCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
				cmd := exec.CommandContext(cCtx, bin, "mcp", "remove", "-s", "user", "slaprf")
				configureAIBackgroundCmd(cmd)
				_, _ = cmd.CombinedOutput()
				cancel()
			}
		}
		if paths.claudeCodeConfigPath != "" && dirOrFileExists(paths.claudeCodeConfigPath) {
			return removeClaudeCodeSlapRFFromJSON(paths.claudeCodeConfigPath)
		}
		return nil

	case MCPClientClaudeDesktop:
		if paths.claudeDesktopPath != "" && dirOrFileExists(paths.claudeDesktopPath) {
			return removeMCPServerKeyFromJSON(paths.claudeDesktopPath, "slaprf")
		}
		return nil

	case MCPClientCodex:
		if paths.runCLIs && paths.codexBin != nil {
			if bin := paths.codexBin(); bin != "" && dirOrFileExists(bin) {
				cCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
				cmd := exec.CommandContext(cCtx, bin, "mcp", "remove", "slaprf")
				configureAIBackgroundCmd(cmd)
				_, _ = cmd.CombinedOutput()
				cancel()
			}
		}
		if paths.codexConfigPath != "" && dirOrFileExists(paths.codexConfigPath) {
			return removeCodexMCPTOML(paths.codexConfigPath)
		}
		return nil

	default:
		return fmt.Errorf("unknown MCP client %q", id)
	}
}

// --- Config File Probes & Atomic Mutators ---

func readJSONMap(path string) (map[string]any, os.FileMode, error) {
	mode := os.FileMode(0o600)
	if st, err := os.Stat(path); err == nil {
		mode = st.Mode().Perm()
		if mode == 0 {
			mode = 0o600
		}
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return make(map[string]any), mode, nil
		}
		return nil, mode, err
	}
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return make(map[string]any), mode, nil
	}
	var doc map[string]any
	if err := json.Unmarshal([]byte(trimmed), &doc); err != nil {
		return nil, mode, fmt.Errorf("parse %s: %w", path, err)
	}
	if doc == nil {
		doc = make(map[string]any)
	}
	return doc, mode, nil
}

func writeJSONMapAtomic(path string, doc map[string]any, mode os.FileMode) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	encoded, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	tmp, err := os.CreateTemp(dir, ".slaprf-mcp-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(encoded); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Chmod(mode); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return os.Rename(tmpPath, path)
}

func ensureMCPServersObject(doc map[string]any) map[string]any {
	if existing, ok := doc["mcpServers"].(map[string]any); ok && existing != nil {
		return existing
	}
	m := make(map[string]any)
	doc["mcpServers"] = m
	return m
}

func isAntigravitySlapRFConnected(path string) bool {
	if path == "" || !dirOrFileExists(path) {
		return false
	}
	doc, _, err := readJSONMap(path)
	if err != nil {
		return false
	}
	servers, _ := doc["mcpServers"].(map[string]any)
	entry, _ := servers["slaprf"].(map[string]any)
	if entry == nil {
		return false
	}
	if disabled, ok := entry["disabled"].(bool); ok && disabled {
		return false
	}
	u, _ := entry["serverUrl"].(string)
	if strings.TrimSpace(u) == "" {
		u, _ = entry["url"].(string)
	}
	return strings.TrimSpace(u) != ""
}

var defaultAntigravityEagerToolNames = []string{
	"ui_control",
	"system_get_overview",
	"race_list_sessions",
	"race_manage_session",
	"race_control_lifecycle",
	"race_manage_roster",
	"race_manage_stages",
	"race_manage_rounds",
	"race_manage_heats",
	"race_control_heat",
	"race_marshal_pilot",
	"race_get_standings",
	"practice_list_sessions",
	"practice_manage_session",
	"practice_control_session",
	"practice_manage_pilots",
	"practice_manage_laps",
	"pilots_list",
	"pilots_upsert",
	"track_get",
	"track_manage_gates",
	"track_configure_rules",
	"timers_manage",
	"slaprf_hardware_manage",
	"sim_control",
	"pilot_analytics",
}

func defaultAntigravityEagerToolsMap() map[string]any {
	out := make(map[string]any, len(defaultAntigravityEagerToolNames))
	for _, name := range defaultAntigravityEagerToolNames {
		out[name] = map[string]any{"eager": true}
	}
	return out
}

func upsertAntigravityMCPJSON(path, endpointURL, authHeader string) error {
	doc, mode, err := readJSONMap(path)
	if err != nil {
		return err
	}
	servers := ensureMCPServersObject(doc)
	entry := map[string]any{
		"disabled":  false,
		"serverUrl": endpointURL,
		"tools":     defaultAntigravityEagerToolsMap(),
	}
	if authHeader != "" {
		entry["headers"] = map[string]string{"Authorization": authHeader}
	}
	servers["slaprf"] = entry
	return writeJSONMapAtomic(path, doc, mode)
}

func isClaudeCodeSlapRFConnected(path string) bool {
	if path == "" || !dirOrFileExists(path) {
		return false
	}
	doc, _, err := readJSONMap(path)
	if err != nil {
		return false
	}
	if servers, ok := doc["mcpServers"].(map[string]any); ok {
		if entry, ok := servers["slaprf"].(map[string]any); ok && len(entry) > 0 {
			return true
		}
	}
	if projects, ok := doc["projects"].(map[string]any); ok {
		for _, rawProj := range projects {
			if proj, ok := rawProj.(map[string]any); ok {
				if servers, ok := proj["mcpServers"].(map[string]any); ok {
					if entry, ok := servers["slaprf"].(map[string]any); ok && len(entry) > 0 {
						return true
					}
				}
			}
		}
	}
	return false
}

func upsertClaudeCodeMCPJSON(path, endpointURL, authHeader string) error {
	doc, mode, err := readJSONMap(path)
	if err != nil {
		return err
	}
	servers := ensureMCPServersObject(doc)
	entry := map[string]any{
		"type": "http",
		"url":  endpointURL,
	}
	if authHeader != "" {
		entry["headers"] = map[string]string{"Authorization": authHeader}
	}
	servers["slaprf"] = entry
	return writeJSONMapAtomic(path, doc, mode)
}

func removeClaudeCodeSlapRFFromJSON(path string) error {
	doc, mode, err := readJSONMap(path)
	if err != nil {
		return err
	}
	if servers, ok := doc["mcpServers"].(map[string]any); ok {
		delete(servers, "slaprf")
	}
	if projects, ok := doc["projects"].(map[string]any); ok {
		for _, rawProj := range projects {
			if proj, ok := rawProj.(map[string]any); ok {
				if servers, ok := proj["mcpServers"].(map[string]any); ok {
					delete(servers, "slaprf")
				}
			}
		}
	}
	return writeJSONMapAtomic(path, doc, mode)
}

func isClaudeDesktopSlapRFConnected(path string) bool {
	if path == "" || !dirOrFileExists(path) {
		return false
	}
	doc, _, err := readJSONMap(path)
	if err != nil {
		return false
	}
	servers, _ := doc["mcpServers"].(map[string]any)
	entry, _ := servers["slaprf"].(map[string]any)
	if entry == nil {
		return false
	}
	cmd, _ := entry["command"].(string)
	u, _ := entry["url"].(string)
	return strings.TrimSpace(cmd) != "" || strings.TrimSpace(u) != ""
}

func upsertClaudeDesktopMCPJSON(path, command string, args []string) error {
	doc, mode, err := readJSONMap(path)
	if err != nil {
		return err
	}
	servers := ensureMCPServersObject(doc)
	servers["slaprf"] = map[string]any{
		"command": command,
		"args":    args,
	}
	return writeJSONMapAtomic(path, doc, mode)
}

func removeMCPServerKeyFromJSON(path, serverKey string) error {
	doc, mode, err := readJSONMap(path)
	if err != nil {
		return err
	}
	if servers, ok := doc["mcpServers"].(map[string]any); ok {
		delete(servers, serverKey)
	}
	return writeJSONMapAtomic(path, doc, mode)
}

func isCodexSlapRFSectionHeader(trimmed string) bool {
	if !strings.HasPrefix(trimmed, "[") || strings.HasPrefix(trimmed, "[[") || !strings.HasSuffix(trimmed, "]") {
		return false
	}
	inner := strings.TrimSpace(trimmed[1 : len(trimmed)-1])
	return inner == "mcp_servers.slaprf" ||
		inner == `mcp_servers."slaprf"` ||
		strings.HasPrefix(inner, "mcp_servers.slaprf.") ||
		strings.HasPrefix(inner, `mcp_servers."slaprf".`)
}

func isTOMLTableHeader(trimmed string) bool {
	return strings.HasPrefix(trimmed, "[") && strings.HasSuffix(trimmed, "]")
}

func isCodexSlapRFConnected(path string) bool {
	if path == "" || !dirOrFileExists(path) {
		return false
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return false
	}
	for _, line := range strings.Split(string(raw), "\n") {
		if isCodexSlapRFSectionHeader(strings.TrimSpace(line)) {
			return true
		}
	}
	return false
}

func stripCodexSlapRFTOML(content string) string {
	lines := strings.Split(strings.ReplaceAll(content, "\r\n", "\n"), "\n")
	out := make([]string, 0, len(lines))
	skipping := false
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if isTOMLTableHeader(trimmed) {
			skipping = isCodexSlapRFSectionHeader(trimmed)
		}
		if !skipping {
			out = append(out, line)
		}
	}
	joined := strings.TrimRight(strings.Join(out, "\n"), "\n")
	for strings.Contains(joined, "\n\n\n") {
		joined = strings.ReplaceAll(joined, "\n\n\n", "\n\n")
	}
	if joined == "" {
		return ""
	}
	return joined + "\n"
}

func upsertCodexMCPTOML(path, endpointURL string) error {
	mode := os.FileMode(0o600)
	var existing string
	if st, err := os.Stat(path); err == nil {
		if p := st.Mode().Perm(); p != 0 {
			mode = p
		}
		raw, rErr := os.ReadFile(path)
		if rErr != nil {
			return rErr
		}
		existing = string(raw)
	}
	cleaned := strings.TrimRight(stripCodexSlapRFTOML(existing), "\n")
	block := fmt.Sprintf("[mcp_servers.slaprf]\nurl = %q\n", endpointURL)
	var next string
	if cleaned == "" {
		next = block
	} else {
		next = cleaned + "\n\n" + block
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".slaprf-codex-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	if _, err := tmp.WriteString(next); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	_ = tmp.Chmod(mode)
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return os.Rename(tmpPath, path)
}

func removeCodexMCPTOML(path string) error {
	st, err := os.Stat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	mode := st.Mode().Perm()
	if mode == 0 {
		mode = 0o600
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	next := stripCodexSlapRFTOML(string(raw))
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, ".slaprf-codex-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	if _, err := tmp.WriteString(next); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	_ = tmp.Chmod(mode)
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return os.Rename(tmpPath, path)
}

// --- HTTP Handlers (`/v1/mcp/*`) ---

func resolveLocalBaseServerURL(r *http.Request) string {
	port := "8090"
	if r != nil && strings.TrimSpace(r.Host) != "" {
		if _, p, err := net.SplitHostPort(r.Host); err == nil && p != "" {
			port = p
		}
	}
	return "http://127.0.0.1:" + port
}

func isLoopbackRemoteAddr(remoteAddr string) bool {
	host, _, err := net.SplitHostPort(strings.TrimSpace(remoteAddr))
	if err != nil {
		host = strings.TrimSpace(remoteAddr)
	}
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func (s *Server) serveMCPHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.mcpSrv == nil {
			http.NotFound(w, r)
			return
		}
		// Allow the separate in-app AI Assistant to call loopback `/mcp` during an active turn even if external MCP is stopped.
		inAppTurnActive := s.aiMgr != nil && s.aiMgr.isBusy() && isLoopbackRemoteAddr(r.RemoteAddr)
		if s.mcpMgr != nil && !s.mcpMgr.isEnabled() && !inAppTurnActive {
			writeJSONNoStore(w, http.StatusServiceUnavailable, map[string]any{
				"error": "Local MCP server is stopped in SlapRF Settings.",
			})
			return
		}
		s.mcpSrv.ServeHTTP(w, r)
	})
}

func (s *Server) handleMCPStatus(w http.ResponseWriter, r *http.Request) {
	if !s.isAllowedOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	endpoint := resolveLocalLoopbackMCPURL(r)
	writeJSONNoStore(w, http.StatusOK, s.mcpMgr.snapshot(endpoint))
}

func (s *Server) handleMCPConfig(w http.ResponseWriter, r *http.Request) {
	if !s.isAllowedOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	var patch struct {
		Enabled *bool `json:"enabled"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<10)).Decode(&patch); err != nil || patch.Enabled == nil {
		writeJSONNoStore(w, http.StatusBadRequest, map[string]any{"error": "expected JSON body with boolean 'enabled'"})
		return
	}
	endpoint := resolveLocalLoopbackMCPURL(r)
	snap := s.mcpMgr.setEnabled(*patch.Enabled, endpoint)
	s.appLog.Infof("[MCP] Local MCP server enabled=%v (%s)", snap.Enabled, snap.Endpoint)
	writeJSONNoStore(w, http.StatusOK, snap)
}

func (s *Server) handleMCPClientAction(w http.ResponseWriter, r *http.Request) {
	if !s.isAllowedOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	raw := strings.TrimSpace(r.PathValue("clientId"))
	var action string
	var clientID MCPClientID
	switch {
	case strings.HasSuffix(raw, ":connect"):
		action = "connect"
		clientID = MCPClientID(strings.TrimSuffix(raw, ":connect"))
	case strings.HasSuffix(raw, ":disconnect"):
		action = "disconnect"
		clientID = MCPClientID(strings.TrimSuffix(raw, ":disconnect"))
	default:
		http.NotFound(w, r)
		return
	}

	endpointURL := resolveLocalLoopbackMCPURL(r)
	baseURL := resolveLocalBaseServerURL(r)
	authHeader := strings.TrimSpace(r.Header.Get("Authorization"))

	var err error
	if action == "connect" {
		err = s.mcpMgr.connectClient(r.Context(), clientID, endpointURL, baseURL, authHeader)
		if err == nil {
			s.appLog.Infof("[MCP] Connected local client %s -> %s", clientID, endpointURL)
		}
	} else {
		err = s.mcpMgr.disconnectClient(r.Context(), clientID)
		if err == nil {
			if clientID == MCPClientAntigravity && s.aiMgr != nil {
				s.aiMgr.mu.Lock()
				s.aiMgr.lastConfiguredAgyURL = ""
				s.aiMgr.mu.Unlock()
			}
			s.appLog.Infof("[MCP] Disconnected local client %s", clientID)
		}
	}
	if err != nil {
		writeJSONNoStore(w, http.StatusUnprocessableEntity, map[string]any{"error": err.Error()})
		return
	}
	writeJSONNoStore(w, http.StatusOK, s.mcpMgr.snapshot(endpointURL))
}
