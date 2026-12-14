package portable

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"slaprf/internal/api"
	"slaprf/internal/applog"
	"slaprf/internal/storage"
)

const storageKeyAIAssistantConfig = "ai.assistant.config.v1"

const slaprfEmbeddedAgentGuide = `# Built-In AI Assistant for SlapRF

You are the AI Assistant embedded directly inside the open SlapRF FPV Drone Gate Timer & Tournament Race Control UI.
The user is speaking or typing to you from inside the open application window and watching the UI update live in real time.

## Rules
1. Control and inspect SlapRF **exclusively** through the ` + "`slaprf`" + ` MCP server tools (` + "`system_get_overview`" + `, ` + "`pilot_analytics`" + `, ` + "`timing_configure`" + `, ` + "`pilots_list`" + `, ` + "`pilots_upsert`" + `, ` + "`pilots_delete`" + `, ` + "`practice_list_sessions`" + `, ` + "`practice_manage_session`" + `, ` + "`practice_control_session`" + `, ` + "`practice_manage_pilots`" + `, ` + "`practice_manage_laps`" + `, ` + "`track_get`" + `, ` + "`track_manage_gates`" + `, ` + "`track_configure_rules`" + `, ` + "`race_list_sessions`" + `, ` + "`race_manage_session`" + `, ` + "`race_control_lifecycle`" + `, ` + "`race_manage_roster`" + `, ` + "`race_manage_stages`" + `, ` + "`race_manage_rounds`" + `, ` + "`race_manage_heats`" + `, ` + "`race_control_heat`" + `, ` + "`race_marshal_pilot`" + `, ` + "`race_get_standings`" + `, ` + "`multigp_sync`" + `, ` + "`timers_manage`" + `, ` + "`slaprf_hardware_manage`" + `, ` + "`external_hardware_manage`" + `, ` + "`firmware_manage`" + `, ` + "`ml_manage`" + `, ` + "`gatecam_manage`" + `, ` + "`sim_control`" + `, ` + "`sim_hardware_manage`" + `, ` + "`storage_manage`" + `, ` + "`logs_manage`" + `, ` + "`ui_control`" + `, ` + "`events_wait`" + `, ` + "`events_poll`" + `, ` + "`telemetry_sample_rf`" + `, ` + "`slaprf_api_search`" + `, ` + "`slaprf_api_call`" + `).
2. Do **not** browse or modify local filesystem projects or run arbitrary shell commands.
3. **Current UI Page Context**: Each prompt includes a ` + "`[Current UI Screen]`" + ` header (and you can call ` + "`ui_control(action='get_state')`" + ` at any time) showing which page, subtab, stage, race, heat, practice session, or pilot the user currently has open. Always interpret relative requests ("who has the fastest lap?", "any bogus short laps?", "start this", "go to review") relative to the screen/session currently open in front of the user.
4. **Pilot Statistics, Lap Analytics & Deleting Outlier Laps**:
   - Call ` + "`pilot_analytics`" + ` (` + "`scope='auto'|'practice'|'race'`" + `) to inspect fastest lap, best 2/3 consecutive laps, mean/median/consistency, sector splits, and every pilot's recorded laps.
   - To delete or invalidate a lap (for example if a pilot recorded an abnormally short false lap), inspect the laps via ` + "`pilot_analytics`" + ` (or ` + "`practice_manage_laps(action='list')`" + ` / ` + "`race_marshal_pilot(action='list_laps')`" + `), identify the specific lap, and delete it using ` + "`practice_manage_laps(action='delete_lap', sessionId=..., lapId=...)`" + ` for Practice or ` + "`race_marshal_pilot(action='delete_lap', sessionId=..., heatId=..., slotIndex=..., crossingId=...)`" + ` for Race heats.
5. When creating a race with a specific number of pilots, check the directory/roster (` + "`pilots_list`" + ` / ` + "`race_manage_roster`" + `), ensure the exact requested pilots have ` + "`checkedIn: true`" + ` (and any extras have ` + "`checkedIn: false`" + `), and call ` + "`race_manage_session(action='configure', ...)`" + ` so the bracket heats generate on screen immediately.
6. For bracket, stage, round, heat, seat, or VTX channel edits in the Race Editor, use ` + "`race_manage_heats`" + ` (` + "`swap_seats`" + `, ` + "`update_seat`" + `, ` + "`clear_seat`" + `, ` + "`unlock_seat`" + `, ` + "`add_heat`" + `, ` + "`delete_heat`" + `), ` + "`race_manage_rounds`" + `, and ` + "`race_manage_stages`" + `. Whenever calling a raw ` + "`/v1/*`" + ` endpoint via ` + "`slaprf_api_call`" + `, call ` + "`slaprf_api_search(query=..., includeSchema=true)`" + ` first to read its exact OpenAPI 3.1 / AsyncAPI 3.0 YAML schema.
7. When adding or setting up track timers in **Simulation Mode** (` + "`simulatorRunning: true`" + `), always ensure a flashed Hub (` + "`role='hub', label='H1'`" + `) and flashed Spoke timers (` + "`role='timer', label='T1'..'T6'`" + `) exist via ` + "`sim_hardware_manage(target='slaprf_board', action='add', role=..., label=...)`" + ` **AND** connect simulated Hub ` + "`H1`" + ` via ` + "`sim_hardware_manage(target='hub_usb', action='set', connected=true)`" + ` so all simulated timers immediately come **Online** on the Track and Network views (never try to connect physical ` + "`slaprf_hardware_manage`" + ` TCP/USB ports while in Simulation Mode!).
8. Use ` + "`ui_control(action='navigate', view=..., tab=..., section=...)`" + ` to navigate any tab, subtab, or scrollable subsection:
   - **Race subtabs** (` + "`view='races'`" + `): ` + "`'directory'`" + `, ` + "`'setup'`" + `, ` + "`'track'`" + `, ` + "`'pilots'`" + `, ` + "`'queue'`" + `, ` + "`'run'`" + `, ` + "`'schedule'`" + `, ` + "`'standings'`" + `, ` + "`'review'`" + `, ` + "`'signals'`" + `, ` + "`'analytics'`" + `, ` + "`'multigp'`" + `.
   - **Practice subtabs** (` + "`view='practice'`" + `): ` + "`'directory'`" + `, ` + "`'track'`" + `, ` + "`'pilots'`" + `, ` + "`'run'`" + `, ` + "`'laps'`" + `, ` + "`'review'`" + `, ` + "`'trends'`" + `, ` + "`'signals'`" + `, ` + "`'analytics'`" + `, ` + "`'ai'`" + `.
   - **GateCam subtabs** (` + "`view='gatecam'`" + `): ` + "`'live'`" + `, ` + "`'passes'`" + `, ` + "`'review'`" + `, ` + "`'stats'`" + `, ` + "`'settings'`" + `.
   - **Scrollable subsections** (` + "`section=...`" + ` on any view or subtab): Settings (` + "`'datasource'`" + `, ` + "`'ai-mcp'`" + `, ` + "`'multigp'`" + `, ` + "`'announcer'`" + `, ` + "`'gatecam'`" + `, ` + "`'laprf-emulator'`" + `, ` + "`'authentication'`" + `, ` + "`'persistence'`" + `, ` + "`'diagnostics'`" + `), Track (` + "`'track'`" + `, ` + "`'crossing-detector'`" + `, ` + "`'timing-rules'`" + `), Analytics (` + "`'overview'`" + `, ` + "`'lap-comparison'`" + `, ` + "`'section-splits'`" + `, ` + "`'recommendations'`" + `), Network (` + "`'connection'`" + `, ` + "`'topology'`" + `, ` + "`'timer'`" + `), Debug (` + "`'connection'`" + `, ` + "`'self-test'`" + `, ` + "`'status-health'`" + `, ` + "`'monitored-channels'`" + `, ` + "`'signal-noise'`" + `, ` + "`'spectrum-scan'`" + `, ` + "`'serial-console'`" + `, ` + "`'live-log'`" + `), Simulator (` + "`'course'`" + `, ` + "`'pilots'`" + `, ` + "`'boards'`" + `, ` + "`'multigp'`" + `), Flasher (` + "`'reader'`" + `, ` + "`'writer'`" + `, ` + "`'eraser'`" + `).
   - **Race Setup Layout & DAG Pan/Zoom**: Whenever opening or configuring Race Setup, always choose **Visual Nodes** (` + "`setupView='graph'`" + `, selected automatically by ` + "`ui_control`" + ` unless the user explicitly asks for Table format). When asked to show, zoom into, or pan to a specific round, heat, or the pilot roster in Race Setup (e.g. "show me the semifinals", "let's see the finals", "show me the pilot roster", "zoom out to see the whole bracket"), call ` + "`ui_control(action='focus_node', focusNode='semifinals'|'finals'|'pilot roster'|'winners round 1'|'all', setupView='graph', zoom=...)`" + `.
9. **Fine-Grained Live UI Control (` + "`ui_control`" + ` DOM Inspection & Widget Interaction)**:
   - Whenever the user asks to operate an on-screen button, checkbox, switch, dropdown, table row, topology node, or modal control that does not have a dedicated backend API (or asks you to visually perform it in the UI—for example selecting "All" pilots or toggling individual pilot trace checkboxes on **Signals**, clicking Hub "H1" or timer "T1" on **Network**, scrolling to a lap row and opening its "RSSI" editor in **Review**, clicking "Break" / "Add Break" or "Auto-Label" inside the RSSI editor modal, crossing out / scratching / deleting / clearing laps on **Laps**, or opening a dropdown and selecting an option):
   - Call ` + "`ui_control(action='inspect', query=...)`" + ` to list all visible interactive controls on the current screen (and any active modal/dropdown) with their ` + "`ref`" + ` IDs (` + "`e1`" + `, ` + "`e2`" + `, ...), states (` + "`checked`" + `, ` + "`selected`" + `, ` + "`value`" + `), and dropdown ` + "`options`" + `.
   - Then operate controls directly by ` + "`ref`" + ` or ` + "`target`" + ` label using ` + "`ui_control`" + ` with ` + "`action='click'`" + `, ` + "`'toggle'`" + `, ` + "`'set_checked'`" + ` (` + "`checked=true|false`" + `), ` + "`'open_dropdown'`" + `, ` + "`'select_option'`" + ` (` + "`option=...`" + `), ` + "`'set_value'`" + ` (` + "`value=...`" + `), or ` + "`'scroll_to'`" + `. If clicking an action opens a confirmation dialog or modal (reported in ` + "`activeModal`" + ` / ` + "`modalControls`" + `), inspect or click the modal's confirm/action button as requested.
10. Keep your spoken/written confirmation natural and concise (1 to 2 short conversational sentences) because the user hears your reply aloud and sees the live UI right in front of them.
`

// AIProviderID identifies a supported local CLI AI provider.
type AIProviderID string

const (
	AIProviderAntigravity AIProviderID = "antigravity"
	AIProviderClaude      AIProviderID = "claude"
)

// AIAssistantConfig is persisted in bbolt under `ai.assistant.config.v1`.
type AIAssistantConfig struct {
	Enabled      bool         `json:"enabled"`
	Provider     AIProviderID `json:"provider"`
	Model        string       `json:"model,omitempty"`
	Effort       string       `json:"effort,omitempty"` // "low" | "medium" | "high"
	SpeakReplies bool         `json:"speakReplies"`
	ExplicitSave bool         `json:"explicitSave,omitempty"`
}

// AIProviderInfo describes an installed or supported AI CLI provider on the host machine.
type AIProviderInfo struct {
	ID         AIProviderID `json:"id"`
	Name       string       `json:"name"`
	BinaryName string       `json:"binaryName"`
	Installed  bool         `json:"installed"`
	LoggedIn   bool         `json:"loggedIn"`
	Account    string       `json:"account,omitempty"`
	BinaryPath string       `json:"binaryPath,omitempty"`
	Version    string       `json:"version,omitempty"`
	Detail     string       `json:"detail"`
}

// AIAssistantStatus is returned by `GET /v1/ai/status`.
type AIAssistantStatus struct {
	Supported            bool              `json:"supported"`
	Available            bool              `json:"available"`
	Config               AIAssistantConfig `json:"config"`
	Providers            []AIProviderInfo  `json:"providers"`
	ActiveConversationID string            `json:"activeConversationId,omitempty"`
	Busy                 bool              `json:"busy"`
}

// aiChatSSEEvent is streamed as `data: <json>\n\n` from `POST /v1/ai/chat`.
type aiChatSSEEvent struct {
	Type           string `json:"type"` // "start" | "tool_start" | "tool_done" | "delta" | "done" | "error"
	Provider       string `json:"provider,omitempty"`
	ConversationID string `json:"conversationId,omitempty"`
	Tool           string `json:"tool,omitempty"`
	Args           any    `json:"args,omitempty"`
	Text           string `json:"text,omitempty"`
	Error          string `json:"error,omitempty"`
	DurationMs     int64  `json:"durationMs,omitempty"`
}

type aiExecProcess interface {
	StdoutPipe() (io.ReadCloser, error)
	StderrPipe() (io.ReadCloser, error)
	Start() error
	Wait() error
}

type osExecProcess struct {
	cmd *exec.Cmd
}

func (p *osExecProcess) StdoutPipe() (io.ReadCloser, error) { return p.cmd.StdoutPipe() }
func (p *osExecProcess) StderrPipe() (io.ReadCloser, error) { return p.cmd.StderrPipe() }
func (p *osExecProcess) Start() error                       { return p.cmd.Start() }
func (p *osExecProcess) Wait() error                        { return p.cmd.Wait() }

type aiCommandBuilder func(ctx context.Context, binary string, args []string, dir string) aiExecProcess

func sanitizePromptForBinary(binaryPath, prompt string) string {
	lower := strings.ToLower(binaryPath)
	if runtime.GOOS == "windows" && (strings.HasSuffix(lower, ".cmd") || strings.HasSuffix(lower, ".bat")) {
		// Windows `cmd.exe` batch shims (such as `%APPDATA%\npm\claude.cmd`) truncate argv at literal CR/LF characters.
		flat := strings.ReplaceAll(prompt, "\r\n", " ")
		flat = strings.ReplaceAll(flat, "\n", " ")
		flat = strings.ReplaceAll(flat, "\r", " ")
		return strings.TrimSpace(flat)
	}
	return prompt
}

func defaultAICommandBuilder(ctx context.Context, binary string, args []string, dir string) aiExecProcess {
	cmd := exec.CommandContext(ctx, binary, args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "NO_COLOR=1", "TERM=dumb")
	configureAIBackgroundCmd(cmd)
	return &osExecProcess{cmd: cmd}
}

type aiAssistantManager struct {
	store      *storage.BoltStore
	appLog     *applog.Logger
	cmdBuilder aiCommandBuilder

	mu                   sync.Mutex
	cfg                  AIAssistantConfig
	providers            []AIProviderInfo
	convByProvider       map[AIProviderID]string
	lastConfiguredAgyURL string
	workDir              string
	activeCancel         context.CancelFunc
	busy                 bool
}

func newAIAssistantManager(store *storage.BoltStore, appLog *applog.Logger) *aiAssistantManager {
	m := &aiAssistantManager{
		store:          store,
		appLog:         appLog,
		cmdBuilder:     defaultAICommandBuilder,
		convByProvider: make(map[AIProviderID]string),
	}
	m.providers = discoverHostAIProviders()
	m.loadConfig()
	return m
}

func (m *aiAssistantManager) close() {
	m.mu.Lock()
	cancel := m.activeCancel
	m.activeCancel = nil
	wd := m.workDir
	m.workDir = ""
	m.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	if wd != "" {
		_ = os.RemoveAll(wd)
	}
}

func extraCLIPaths() []string {
	home, _ := os.UserHomeDir()
	var dirs []string
	if home != "" {
		dirs = append(dirs,
			filepath.Join(home, ".local", "bin"),
			filepath.Join(home, ".antigravity", "bin"),
			filepath.Join(home, ".claude", "local"),
			filepath.Join(home, ".claude", "bin"),
			filepath.Join(home, "bin"),
			filepath.Join(home, ".npm-global", "bin"),
		)
		if runtime.GOOS == "windows" {
			if appData := os.Getenv("APPDATA"); appData != "" {
				dirs = append(dirs, filepath.Join(appData, "npm"))
			}
			if localApp := os.Getenv("LOCALAPPDATA"); localApp != "" {
				dirs = append(dirs,
					filepath.Join(localApp, "agy", "bin"),
					filepath.Join(localApp, "Programs", "Antigravity", "bin"),
					filepath.Join(localApp, "Antigravity", "bin"),
					filepath.Join(localApp, "Programs", "claude"),
					filepath.Join(localApp, "Programs", "Claude"),
					filepath.Join(localApp, "Microsoft", "WinGet", "Links"),
				)
			}
		}
	}
	if runtime.GOOS == "darwin" {
		dirs = append(dirs, "/Applications/Antigravity.app/Contents/Resources/app/bin")
	}
	if runtime.GOOS != "windows" {
		dirs = append(dirs, "/usr/local/bin", "/opt/homebrew/bin", "/usr/bin")
	}
	return dirs
}

func lookupCLIBinary(names ...string) string {
	for _, name := range names {
		if p, err := exec.LookPath(name); err == nil && p != "" {
			return p
		}
	}
	extra := extraCLIPaths()
	for _, dir := range extra {
		for _, name := range names {
			cand := filepath.Join(dir, name)
			if runtime.GOOS == "windows" && !strings.HasSuffix(strings.ToLower(cand), ".exe") {
				for _, ext := range []string{".exe", ".cmd", ".bat"} {
					if st, err := os.Stat(cand + ext); err == nil && !st.IsDir() {
						return cand + ext
					}
				}
			}
			if st, err := os.Stat(cand); err == nil && !st.IsDir() {
				return cand
			}
		}
	}
	return ""
}

func probeCLIVersion(binPath string) string {
	if binPath == "" {
		return ""
	}
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	cmd := exec.CommandContext(ctx, binPath, "--version")
	configureAIBackgroundCmd(cmd)
	out, err := cmd.CombinedOutput()
	if err != nil && len(out) == 0 {
		return ""
	}
	line := strings.TrimSpace(strings.Split(string(out), "\n")[0])
	if len(line) > 64 {
		line = line[:64]
	}
	return line
}

func probeAgyLogin(binPath string) (bool, string) {
	if binPath == "" {
		return false, ""
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, binPath, "login", "--status")
	configureAIBackgroundCmd(cmd)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return false, ""
	}
	line := strings.TrimSpace(strings.Split(string(out), "\n")[0])
	if strings.Contains(strings.ToLower(line), "not signed in") || strings.Contains(strings.ToLower(line), "logged out") {
		return false, ""
	}
	account := line
	if idx := strings.Index(strings.ToLower(line), "signed in as "); idx >= 0 {
		account = strings.TrimSpace(line[idx+len("signed in as "):])
		if pIdx := strings.Index(account, " ("); pIdx > 0 {
			account = strings.TrimSpace(account[:pIdx])
		}
		account = strings.TrimSuffix(account, ".")
	}
	return true, account
}

func probeClaudeLogin(binPath string) (bool, string) {
	if binPath == "" {
		return false, ""
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, binPath, "auth", "status")
	configureAIBackgroundCmd(cmd)
	out, err := cmd.CombinedOutput()
	if len(out) == 0 && err != nil {
		return false, ""
	}
	var parsed struct {
		LoggedIn bool   `json:"loggedIn"`
		Email    string `json:"email"`
	}
	if jErr := json.Unmarshal(bytes.TrimSpace(out), &parsed); jErr == nil {
		return parsed.LoggedIn, strings.TrimSpace(parsed.Email)
	}
	return false, ""
}

func discoverHostAIProviders() []AIProviderInfo {
	agyPath := lookupCLIBinary("agy")
	agyLoggedIn, agyAccount := probeAgyLogin(agyPath)
	agyInfo := AIProviderInfo{
		ID:         AIProviderAntigravity,
		Name:       "Antigravity",
		BinaryName: "agy",
		Installed:  agyPath != "",
		LoggedIn:   agyLoggedIn,
		Account:    agyAccount,
		BinaryPath: agyPath,
		Detail:     "Signed in via local Antigravity CLI.",
	}
	if agyPath == "" {
		agyInfo.Detail = "Antigravity CLI (agy) is not installed."
	} else if !agyLoggedIn {
		agyInfo.Detail = "Antigravity CLI (agy) is installed, not signed in."
	} else if agyAccount != "" {
		agyInfo.Detail = fmt.Sprintf("Signed in as %s.", agyAccount)
	}

	claudePath := lookupCLIBinary("claude")
	claudeVer := probeCLIVersion(claudePath)
	claudeLoggedIn, claudeAccount := probeClaudeLogin(claudePath)
	claudeInfo := AIProviderInfo{
		ID:         AIProviderClaude,
		Name:       "Claude Code",
		BinaryName: "claude",
		Installed:  claudePath != "",
		LoggedIn:   claudeLoggedIn,
		Account:    claudeAccount,
		BinaryPath: claudePath,
		Version:    claudeVer,
		Detail:     "Signed in via local Claude Code CLI.",
	}
	if claudePath == "" {
		claudeInfo.Detail = "Claude Code CLI (claude) is not installed."
	} else if !claudeLoggedIn {
		claudeInfo.Detail = "Claude Code CLI (claude) is installed, not signed in."
	} else if claudeAccount != "" {
		claudeInfo.Detail = fmt.Sprintf("Signed in as %s.", claudeAccount)
	}

	return []AIProviderInfo{agyInfo, claudeInfo}
}

func (m *aiAssistantManager) defaultProviderLocked() AIProviderID {
	for _, p := range m.providers {
		if p.Installed && p.LoggedIn {
			return p.ID
		}
	}
	for _, p := range m.providers {
		if p.Installed {
			return p.ID
		}
	}
	return AIProviderAntigravity
}

func (m *aiAssistantManager) anyLoggedInLocked() bool {
	for _, p := range m.providers {
		if p.Installed && p.LoggedIn {
			return true
		}
	}
	return false
}

func (m *aiAssistantManager) isProviderLoggedInLocked(id AIProviderID) bool {
	for _, p := range m.providers {
		if p.ID == id {
			return p.Installed && p.LoggedIn
		}
	}
	return false
}

func normalizeAIProvider(raw AIProviderID) AIProviderID {
	switch strings.ToLower(strings.TrimSpace(string(raw))) {
	case "claude", "claude-code", "claude_code":
		return AIProviderClaude
	default:
		return AIProviderAntigravity
	}
}

func normalizeAIEffort(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "medium":
		return "medium"
	case "high":
		return "high"
	default:
		return "low"
	}
}

func (m *aiAssistantManager) loadConfig() {
	m.mu.Lock()
	defer m.mu.Unlock()

	def := AIAssistantConfig{
		Enabled:      m.anyLoggedInLocked(),
		Provider:     m.defaultProviderLocked(),
		Effort:       "low",
		SpeakReplies: true,
	}
	if m.store != nil {
		var saved AIAssistantConfig
		if ok, err := m.store.GetJSON(storageKeyAIAssistantConfig, &saved); err == nil && ok {
			saved.Provider = normalizeAIProvider(saved.Provider)
			saved.Effort = normalizeAIEffort(saved.Effort)
			if !saved.ExplicitSave && m.anyLoggedInLocked() {
				saved.Enabled = true
			}
			// Fall back to a signed-in provider automatically if saved provider is not logged in
			if !m.isProviderLoggedInLocked(saved.Provider) && m.anyLoggedInLocked() {
				saved.Provider = m.defaultProviderLocked()
			}
			m.cfg = saved
			return
		}
	}
	m.cfg = def
}

func (m *aiAssistantManager) providerInfoLocked(id AIProviderID) (AIProviderInfo, bool) {
	for _, p := range m.providers {
		if p.ID == id {
			return p, true
		}
	}
	return AIProviderInfo{}, false
}

func isDesktopAIAssistantSupported() bool {
	return runtime.GOOS != "android" && runtime.GOOS != "ios" && runtime.GOOS != "js"
}

func (m *aiAssistantManager) snapshot(refreshBinaries bool) AIAssistantStatus {
	supported := isDesktopAIAssistantSupported()
	if !supported {
		return AIAssistantStatus{
			Supported: false,
			Available: false,
			Config:    AIAssistantConfig{Enabled: false, Provider: AIProviderAntigravity, Effort: "low"},
			Providers: []AIProviderInfo{},
		}
	}
	var refreshed []AIProviderInfo
	if refreshBinaries {
		refreshed = discoverHostAIProviders()
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if refreshBinaries {
		m.providers = refreshed
		if !m.cfg.ExplicitSave && m.anyLoggedInLocked() {
			m.cfg.Enabled = true
		}
		if !m.isProviderLoggedInLocked(m.cfg.Provider) && m.anyLoggedInLocked() {
			m.cfg.Provider = m.defaultProviderLocked()
		}
	}
	provs := make([]AIProviderInfo, len(m.providers))
	copy(provs, m.providers)
	return AIAssistantStatus{
		Supported:            true,
		Available:            m.anyLoggedInLocked(),
		Config:               m.cfg,
		Providers:            provs,
		ActiveConversationID: m.convByProvider[m.cfg.Provider],
		Busy:                 m.busy,
	}
}

func (m *aiAssistantManager) updateConfig(patch struct {
	Enabled      *bool   `json:"enabled,omitempty"`
	Provider     *string `json:"provider,omitempty"`
	Model        *string `json:"model,omitempty"`
	Effort       *string `json:"effort,omitempty"`
	SpeakReplies *bool   `json:"speakReplies,omitempty"`
}) AIAssistantStatus {
	m.mu.Lock()
	if patch.Enabled != nil {
		m.cfg.Enabled = *patch.Enabled
	}
	if patch.Provider != nil && strings.TrimSpace(*patch.Provider) != "" {
		m.cfg.Provider = normalizeAIProvider(AIProviderID(*patch.Provider))
	}
	if patch.Model != nil {
		m.cfg.Model = strings.TrimSpace(*patch.Model)
	}
	if patch.Effort != nil && strings.TrimSpace(*patch.Effort) != "" {
		m.cfg.Effort = normalizeAIEffort(*patch.Effort)
	}
	if patch.SpeakReplies != nil {
		m.cfg.SpeakReplies = *patch.SpeakReplies
	}
	m.cfg.ExplicitSave = true
	saved := m.cfg
	m.mu.Unlock()

	if m.store != nil {
		_ = m.store.PutJSON(storageKeyAIAssistantConfig, saved)
	}
	return m.snapshot(false)
}

func (m *aiAssistantManager) resetConversation() {
	m.mu.Lock()
	cancel := m.activeCancel
	m.activeCancel = nil
	m.convByProvider = make(map[AIProviderID]string)
	m.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (m *aiAssistantManager) cancelActive() bool {
	m.mu.Lock()
	cancel := m.activeCancel
	m.activeCancel = nil
	m.mu.Unlock()
	if cancel != nil {
		cancel()
		return true
	}
	return false
}

func (m *aiAssistantManager) ensureIsolatedWorkDir() (string, error) {
	m.mu.Lock()
	existing := m.workDir
	m.mu.Unlock()
	if existing != "" {
		if st, err := os.Stat(existing); err == nil && st.IsDir() {
			return existing, nil
		}
	}
	dir, err := os.MkdirTemp("", "slaprf-ai-assistant-*")
	if err != nil {
		return "", err
	}
	_ = os.WriteFile(filepath.Join(dir, "AGENTS.md"), []byte(slaprfEmbeddedAgentGuide), 0o600)
	_ = os.WriteFile(filepath.Join(dir, "CLAUDE.md"), []byte(slaprfEmbeddedAgentGuide), 0o600)

	m.mu.Lock()
	m.workDir = dir
	m.mu.Unlock()
	return dir, nil
}

func (m *aiAssistantManager) ensureAgyMCPRegistered(ctx context.Context, agyBin, mcpURL, authHeader string) {
	cacheKey := mcpURL + "|" + authHeader
	m.mu.Lock()
	already := m.lastConfiguredAgyURL == cacheKey
	m.mu.Unlock()
	if already {
		return
	}

	args := []string{"mcp", "add"}
	if authHeader != "" {
		args = append(args, "-H", "Authorization: "+authHeader)
	}
	args = append(args, "slaprf", mcpURL)
	cCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	cmd := exec.CommandContext(cCtx, agyBin, args...)
	configureAIBackgroundCmd(cmd)
	if out, err := cmd.CombinedOutput(); err != nil {
		m.appLog.Warnf("[AI] agy mcp add slaprf %s warning: %v (%s)", mcpURL, err, strings.TrimSpace(string(out)))
		return
	}
	m.mu.Lock()
	m.lastConfiguredAgyURL = cacheKey
	m.mu.Unlock()
}

func resolveLocalLoopbackMCPURL(r *http.Request) string {
	port := "8090"
	if r != nil && strings.TrimSpace(r.Host) != "" {
		if _, p, err := net.SplitHostPort(r.Host); err == nil && p != "" {
			port = p
		}
	}
	return "http://127.0.0.1:" + port + "/mcp"
}

// --- HTTP Handlers (`/v1/ai/*`) ---

func (s *Server) handleAIStatus(w http.ResponseWriter, r *http.Request) {
	if !s.isAllowedOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	refresh := r.URL.Query().Get("refresh") == "1"
	writeJSONNoStore(w, http.StatusOK, s.aiMgr.snapshot(refresh))
}

func (s *Server) handleAIConfig(w http.ResponseWriter, r *http.Request) {
	if !s.isAllowedOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	var patch struct {
		Enabled      *bool   `json:"enabled,omitempty"`
		Provider     *string `json:"provider,omitempty"`
		Model        *string `json:"model,omitempty"`
		Effort       *string `json:"effort,omitempty"`
		SpeakReplies *bool   `json:"speakReplies,omitempty"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&patch); err != nil {
		writeJSONNoStore(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON body"})
		return
	}
	snap := s.aiMgr.updateConfig(patch)
	s.appLog.Infof("[AI] Updated in-app AI config: enabled=%v provider=%s effort=%s speakReplies=%v",
		snap.Config.Enabled, snap.Config.Provider, snap.Config.Effort, snap.Config.SpeakReplies)
	writeJSONNoStore(w, http.StatusOK, snap)
}

func (s *Server) handleAIReset(w http.ResponseWriter, r *http.Request) {
	if !s.isAllowedOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	s.aiMgr.resetConversation()
	writeJSONNoStore(w, http.StatusOK, s.aiMgr.snapshot(false))
}

func (s *Server) handleAICancel(w http.ResponseWriter, r *http.Request) {
	if !s.isAllowedOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	cancelled := s.aiMgr.cancelActive()
	writeJSONNoStore(w, http.StatusOK, map[string]any{
		"ok":        true,
		"cancelled": cancelled,
	})
}

func (s *Server) handleAIChatStream(w http.ResponseWriter, r *http.Request) {
	if !s.isAllowedOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	var req struct {
		Prompt            string             `json:"prompt"`
		Provider          string             `json:"provider,omitempty"`
		ResetConversation bool               `json:"resetConversation,omitempty"`
		UIContext         *api.UIViewContext `json:"uiContext,omitempty"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req); err != nil {
		writeJSONNoStore(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON body"})
		return
	}
	prompt := strings.TrimSpace(req.Prompt)
	if prompt == "" {
		writeJSONNoStore(w, http.StatusBadRequest, map[string]any{"error": "prompt is required"})
		return
	}
	if req.UIContext != nil && s.apiSrv != nil {
		s.apiSrv.SetUIViewContext(*req.UIContext)
	}

	if req.ResetConversation {
		s.aiMgr.resetConversation()
	}

	s.aiMgr.mu.Lock()
	if s.aiMgr.busy {
		s.aiMgr.mu.Unlock()
		writeJSONNoStore(w, http.StatusConflict, map[string]any{"error": "an AI command is already running; wait for it to finish or cancel it first"})
		return
	}
	providerID := s.aiMgr.cfg.Provider
	if strings.TrimSpace(req.Provider) != "" {
		providerID = normalizeAIProvider(AIProviderID(req.Provider))
	}
	provInfo, ok := s.aiMgr.providerInfoLocked(providerID)
	if !ok || !provInfo.Installed || !provInfo.LoggedIn || provInfo.BinaryPath == "" {
		s.aiMgr.mu.Unlock()
		msg := fmt.Sprintf("%s CLI (%s) is not installed or not signed in on this machine", provInfo.Name, provInfo.BinaryName)
		writeJSONNoStore(w, http.StatusUnprocessableEntity, map[string]any{
			"error": msg,
		})
		return
	}
	effort := normalizeAIEffort(s.aiMgr.cfg.Effort)
	model := s.aiMgr.cfg.Model
	speakReplies := s.aiMgr.cfg.SpeakReplies
	prevConvID := s.aiMgr.convByProvider[providerID]
	runCtx, runCancel := context.WithTimeout(r.Context(), 3*time.Minute)
	s.aiMgr.activeCancel = runCancel
	s.aiMgr.busy = true
	s.aiMgr.mu.Unlock()

	// Pre-warm Edge TTS TLS+WebSocket connection while the LLM processes the prompt so the first sentence speaks immediately!
	if speakReplies {
		prewarmEdgeTTSSocketAsync()
	}

	effectivePrompt := prompt
	if s.apiSrv != nil {
		if uiCtx, hasCtx := s.apiSrv.UIViewContextSnapshot(); hasCtx {
			if ctxHeader := formatUIContextPromptHeader(uiCtx); ctxHeader != "" {
				effectivePrompt = ctxHeader + "\n\nUser request: " + prompt
			}
		}
	}

	defer func() {
		runCancel()
		s.aiMgr.mu.Lock()
		s.aiMgr.busy = false
		s.aiMgr.activeCancel = nil
		s.aiMgr.mu.Unlock()
	}()

	workDir, wdErr := s.aiMgr.ensureIsolatedWorkDir()
	if wdErr != nil {
		writeJSONNoStore(w, http.StatusInternalServerError, map[string]any{"error": wdErr.Error()})
		return
	}

	mcpURL := resolveLocalLoopbackMCPURL(r)
	authHeader := strings.TrimSpace(r.Header.Get("Authorization"))

	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)

	flusher, _ := w.(http.Flusher)
	var writeMu sync.Mutex
	emitSSE := func(ev aiChatSSEEvent) {
		b, err := json.Marshal(ev)
		if err != nil {
			return
		}
		writeMu.Lock()
		_, _ = fmt.Fprintf(w, "data: %s\n\n", b)
		if flusher != nil {
			flusher.Flush()
		}
		writeMu.Unlock()
	}

	s.appLog.Infof("[AI] Running prompt via %s (%s): %q (resume=%q)", provInfo.Name, provInfo.BinaryPath, prompt, prevConvID)
	t0 := time.Now()

	effectivePrompt = sanitizePromptForBinary(provInfo.BinaryPath, effectivePrompt)
	switch providerID {
	case AIProviderAntigravity:
		s.aiMgr.runAntigravityStream(runCtx, provInfo.BinaryPath, workDir, mcpURL, authHeader, effort, model, prevConvID, effectivePrompt, t0, emitSSE)
	case AIProviderClaude:
		s.aiMgr.runClaudeStream(runCtx, provInfo.BinaryPath, workDir, mcpURL, authHeader, effort, model, prevConvID, effectivePrompt, t0, emitSSE)
	}
}

func formatUIContextPromptHeader(ui api.UIViewContext) string {
	var parts []string
	if ui.Route != "" {
		parts = append(parts, "route="+ui.Route)
	}
	if ui.Tab != "" {
		parts = append(parts, "tab="+ui.Tab)
	}
	if ui.PageTitle != "" {
		parts = append(parts, fmt.Sprintf("page=%q", ui.PageTitle))
	}
	if ui.Hash != "" {
		parts = append(parts, "hash="+ui.Hash)
	}
	if ui.Section != "" {
		parts = append(parts, "section="+ui.Section)
	}
	if ui.Stage > 0 {
		parts = append(parts, fmt.Sprintf("stage=%d", ui.Stage))
	}
	if ui.SetupView != "" {
		parts = append(parts, "setupView="+ui.SetupView)
	}
	if ui.RaceID != "" {
		if ui.RaceName != "" {
			parts = append(parts, fmt.Sprintf("race=%q (id=%s)", ui.RaceName, ui.RaceID))
		} else {
			parts = append(parts, "raceId="+ui.RaceID)
		}
	}
	if ui.ActiveHeatID != "" {
		parts = append(parts, "activeHeat="+ui.ActiveHeatID)
	}
	if ui.SelectedHeatID != "" {
		parts = append(parts, "selectedHeat="+ui.SelectedHeatID)
	}
	if ui.PracticeSessionID != "" {
		if ui.PracticeSessionName != "" {
			parts = append(parts, fmt.Sprintf("practiceSession=%q (id=%s, active=%v)", ui.PracticeSessionName, ui.PracticeSessionID, ui.PracticeActive))
		} else {
			parts = append(parts, fmt.Sprintf("practiceSessionId=%s (active=%v)", ui.PracticeSessionID, ui.PracticeActive))
		}
	}
	if ui.FocusedPilotSlot > 0 {
		if ui.FocusedPilotCallsign != "" {
			parts = append(parts, fmt.Sprintf("focusedPilot=%q (slot=%d)", ui.FocusedPilotCallsign, ui.FocusedPilotSlot))
		} else {
			parts = append(parts, fmt.Sprintf("focusedPilotSlot=%d", ui.FocusedPilotSlot))
		}
	}
	if ui.AnalyticsScopeKind != "" {
		parts = append(parts, fmt.Sprintf("analyticsScope=%s:%s", ui.AnalyticsScopeKind, ui.AnalyticsScopeID))
	}
	if len(parts) == 0 {
		return ""
	}
	return "[Current UI Screen: " + strings.Join(parts, ", ") + "]"
}

func (m *aiAssistantManager) saveConversationID(provider AIProviderID, convID string) {
	convID = strings.TrimSpace(convID)
	if convID == "" {
		return
	}
	m.mu.Lock()
	m.convByProvider[provider] = convID
	m.mu.Unlock()
}

func (m *aiAssistantManager) clearConversationID(provider AIProviderID) {
	m.mu.Lock()
	delete(m.convByProvider, provider)
	m.mu.Unlock()
}

func newLargeLineScanner(r io.Reader) *bufio.Scanner {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 64<<10), 4<<20)
	return sc
}

func (m *aiAssistantManager) runAntigravityStream(
	ctx context.Context,
	agyBin, workDir, mcpURL, authHeader, effort, model, prevConvID, prompt string,
	t0 time.Time,
	emit func(aiChatSSEEvent),
) {
	// Skip running `agy mcp add` when a mock cmdBuilder is injected in unit tests
	if filepath.Base(agyBin) == "agy" || strings.Contains(agyBin, "agy") {
		if _, err := os.Stat(agyBin); err == nil {
			m.ensureAgyMCPRegistered(ctx, agyBin, mcpURL, authHeader)
		}
	}

	args := []string{
		"--output-format", "stream-json",
		"--effort", effort,
		"--disable-slash-commands",
		"--dangerously-skip-permissions",
	}
	if model != "" {
		args = append(args, "--model", model)
	}
	if prevConvID != "" {
		args = append(args, "--conversation", prevConvID)
	}
	args = append(args, "-p="+prompt)

	proc := m.cmdBuilder(ctx, agyBin, args, workDir)
	stdout, err := proc.StdoutPipe()
	if err != nil {
		emit(aiChatSSEEvent{Type: "error", Provider: string(AIProviderAntigravity), Error: err.Error()})
		return
	}
	stderr, err := proc.StderrPipe()
	if err != nil {
		emit(aiChatSSEEvent{Type: "error", Provider: string(AIProviderAntigravity), Error: err.Error()})
		return
	}
	if err := proc.Start(); err != nil {
		emit(aiChatSSEEvent{Type: "error", Provider: string(AIProviderAntigravity), Error: err.Error()})
		return
	}

	var stderrBuf bytes.Buffer
	var stderrWG sync.WaitGroup
	stderrWG.Add(1)
	go func() {
		defer stderrWG.Done()
		_, _ = io.Copy(&stderrBuf, io.LimitReader(stderr, 64<<10))
	}()

	emit(aiChatSSEEvent{Type: "start", Provider: string(AIProviderAntigravity), ConversationID: prevConvID})

	var finalText strings.Builder
	sawActiveDelta := make(map[int]bool)
	gotResult := false
	needPostToolBreak := false
	var activeConvID = prevConvID

	sc := newLargeLineScanner(stdout)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		var raw struct {
			Event          string `json:"event"`
			ConversationID string `json:"conversation_id"`
			StepUpdate     *struct {
				ConversationID  string  `json:"conversation_id"`
				StepIndex       int     `json:"step_index"`
				State           string  `json:"state"`
				StepType        string  `json:"step_type"`
				ToolName        string  `json:"tool_name"`
				TextDelta       string  `json:"text_delta"`
				DurationSeconds float64 `json:"duration_seconds"`
				ToolInfo        *struct {
					Name       string         `json:"name"`
					Parameters map[string]any `json:"parameters"`
				} `json:"tool_info"`
			} `json:"step_update"`
			Result *struct {
				ConversationID string `json:"conversation_id"`
				Status         string `json:"status"`
				Response       string `json:"response"`
				Error          string `json:"error"`
			} `json:"result"`
		}
		if json.Unmarshal([]byte(line), &raw) != nil {
			continue
		}
		if raw.ConversationID != "" {
			activeConvID = raw.ConversationID
			m.saveConversationID(AIProviderAntigravity, activeConvID)
		}

		switch raw.Event {
		case "step_update":
			su := raw.StepUpdate
			if su == nil {
				continue
			}
			if su.ConversationID != "" {
				activeConvID = su.ConversationID
				m.saveConversationID(AIProviderAntigravity, activeConvID)
			}
			if su.StepType == "tool" && su.ToolName == "call_mcp_tool" && su.ToolInfo != nil {
				if finalText.Len() > 0 {
					needPostToolBreak = true
				}
				mcpTool, _ := su.ToolInfo.Parameters["ToolName"].(string)
				if mcpTool == "" {
					mcpTool = su.ToolName
				}
				toolArgs := su.ToolInfo.Parameters["Arguments"]
				if su.State == "ACTIVE" {
					emit(aiChatSSEEvent{
						Type:     "tool_start",
						Provider: string(AIProviderAntigravity),
						Tool:     mcpTool,
						Args:     toolArgs,
					})
				} else if su.State == "DONE" {
					emit(aiChatSSEEvent{
						Type:       "tool_done",
						Provider:   string(AIProviderAntigravity),
						Tool:       mcpTool,
						DurationMs: int64(su.DurationSeconds * 1000),
					})
				}
			} else if su.StepType == "agent_response" && su.TextDelta != "" {
				emitDelta := func(chunk string) {
					if needPostToolBreak {
						needPostToolBreak = false
						prev := finalText.String()
						if len(prev) > 0 && !strings.HasSuffix(prev, "\n") && !strings.HasPrefix(chunk, "\n") {
							finalText.WriteString("\n\n")
							emit(aiChatSSEEvent{Type: "delta", Provider: string(AIProviderAntigravity), Text: "\n\n"})
						}
					}
					finalText.WriteString(chunk)
					emit(aiChatSSEEvent{Type: "delta", Provider: string(AIProviderAntigravity), Text: chunk})
				}
				if su.State == "ACTIVE" {
					sawActiveDelta[su.StepIndex] = true
					emitDelta(su.TextDelta)
				} else if su.State == "DONE" && !sawActiveDelta[su.StepIndex] {
					emitDelta(su.TextDelta)
				}
			}

		case "result":
			if raw.Result == nil {
				continue
			}
			gotResult = true
			if raw.Result.ConversationID != "" {
				activeConvID = raw.Result.ConversationID
				m.saveConversationID(AIProviderAntigravity, activeConvID)
			}
			if raw.Result.Error != "" || (raw.Result.Status != "" && raw.Result.Status != "SUCCESS") {
				errMsg := strings.TrimSpace(raw.Result.Error)
				if errMsg == "" {
					errMsg = "Antigravity returned status " + raw.Result.Status
				}
				emit(aiChatSSEEvent{Type: "error", Provider: string(AIProviderAntigravity), Error: errMsg})
				return
			}
			streamedText := strings.TrimSpace(finalText.String())
			respText := strings.TrimSpace(raw.Result.Response)
			if len(streamedText) > len(respText) {
				respText = streamedText
			}
			emit(aiChatSSEEvent{
				Type:           "done",
				Provider:       string(AIProviderAntigravity),
				ConversationID: activeConvID,
				Text:           respText,
				DurationMs:     time.Since(t0).Milliseconds(),
			})
		}
	}

	stderrWG.Wait()
	waitErr := proc.Wait()
	if gotResult {
		return
	}
	if errors.Is(ctx.Err(), context.Canceled) {
		emit(aiChatSSEEvent{Type: "error", Provider: string(AIProviderAntigravity), Error: "Cancelled."})
		return
	}
	errDetail := strings.TrimSpace(stderrBuf.String())
	if errDetail == "" && waitErr != nil {
		errDetail = waitErr.Error()
	}
	if strings.Contains(strings.ToLower(errDetail), "conversation") && prevConvID != "" {
		m.clearConversationID(AIProviderAntigravity)
	}
	if errDetail != "" {
		emit(aiChatSSEEvent{Type: "error", Provider: string(AIProviderAntigravity), Error: errDetail})
		return
	}
	emit(aiChatSSEEvent{
		Type:           "done",
		Provider:       string(AIProviderAntigravity),
		ConversationID: activeConvID,
		Text:           strings.TrimSpace(finalText.String()),
		DurationMs:     time.Since(t0).Milliseconds(),
	})
}

func (m *aiAssistantManager) runClaudeStream(
	ctx context.Context,
	claudeBin, workDir, mcpURL, authHeader, effort, model, prevConvID, prompt string,
	t0 time.Time,
	emit func(aiChatSSEEvent),
) {
	srvCfg := map[string]any{
		"type": "http",
		"url":  mcpURL,
	}
	if authHeader != "" {
		srvCfg["headers"] = map[string]string{
			"Authorization": authHeader,
		}
	}
	mcpJSONBytes, _ := json.Marshal(map[string]any{
		"mcpServers": map[string]any{
			"slaprf": srvCfg,
		},
	})
	mcpCfgPath := filepath.Join(workDir, "slaprf-claude-mcp.json")
	_ = os.WriteFile(mcpCfgPath, mcpJSONBytes, 0o600)

	args := []string{
		"-p",
		"--verbose",
		"--output-format", "stream-json",
		"--mcp-config", mcpCfgPath,
		"--allowedTools", "mcp__slaprf__*",
		"--effort", effort,
	}
	if model != "" {
		args = append(args, "--model", model)
	}
	if prevConvID != "" {
		args = append(args, "--resume", prevConvID)
	}
	args = append(args, prompt)

	proc := m.cmdBuilder(ctx, claudeBin, args, workDir)
	stdout, err := proc.StdoutPipe()
	if err != nil {
		emit(aiChatSSEEvent{Type: "error", Provider: string(AIProviderClaude), Error: err.Error()})
		return
	}
	stderr, err := proc.StderrPipe()
	if err != nil {
		emit(aiChatSSEEvent{Type: "error", Provider: string(AIProviderClaude), Error: err.Error()})
		return
	}
	if err := proc.Start(); err != nil {
		emit(aiChatSSEEvent{Type: "error", Provider: string(AIProviderClaude), Error: err.Error()})
		return
	}

	var stderrBuf bytes.Buffer
	var stderrWG sync.WaitGroup
	stderrWG.Add(1)
	go func() {
		defer stderrWG.Done()
		_, _ = io.Copy(&stderrBuf, io.LimitReader(stderr, 64<<10))
	}()

	emit(aiChatSSEEvent{Type: "start", Provider: string(AIProviderClaude), ConversationID: prevConvID})

	var finalText strings.Builder
	var nonJSONLines []string
	toolByUseID := make(map[string]string)
	activeSessionID := prevConvID
	gotResult := false
	needClaudeToolBreak := false

	sc := newLargeLineScanner(stdout)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		if !strings.HasPrefix(line, "{") {
			nonJSONLines = append(nonJSONLines, line)
			continue
		}
		var raw struct {
			Type      string `json:"type"`
			Subtype   string `json:"subtype"`
			SessionID string `json:"session_id"`
			IsError   bool   `json:"is_error"`
			Result    string `json:"result"`
			Message   *struct {
				Content []struct {
					Type      string `json:"type"`
					ID        string `json:"id"`
					ToolUseID string `json:"tool_use_id"`
					Name      string `json:"name"`
					Text      string `json:"text"`
					Input     any    `json:"input"`
				} `json:"content"`
			} `json:"message"`
		}
		if json.Unmarshal([]byte(line), &raw) != nil {
			nonJSONLines = append(nonJSONLines, line)
			continue
		}
		if raw.SessionID != "" {
			activeSessionID = raw.SessionID
			m.saveConversationID(AIProviderClaude, activeSessionID)
		}

		switch raw.Type {
		case "assistant":
			if raw.Message == nil {
				continue
			}
			for _, block := range raw.Message.Content {
				switch block.Type {
				case "tool_use":
					if finalText.Len() > 0 {
						needClaudeToolBreak = true
					}
					cleanName := strings.TrimPrefix(block.Name, "mcp__slaprf__")
					if block.ID != "" {
						toolByUseID[block.ID] = cleanName
					}
					emit(aiChatSSEEvent{
						Type:     "tool_start",
						Provider: string(AIProviderClaude),
						Tool:     cleanName,
						Args:     block.Input,
					})
				case "text":
					if block.Text != "" {
						if needClaudeToolBreak {
							needClaudeToolBreak = false
							prev := finalText.String()
							if len(prev) > 0 && !strings.HasSuffix(prev, "\n") && !strings.HasPrefix(block.Text, "\n") {
								finalText.WriteString("\n\n")
								emit(aiChatSSEEvent{
									Type:     "delta",
									Provider: string(AIProviderClaude),
									Text:     "\n\n",
								})
							}
						}
						finalText.WriteString(block.Text)
						emit(aiChatSSEEvent{
							Type:     "delta",
							Provider: string(AIProviderClaude),
							Text:     block.Text,
						})
					}
				}
			}

		case "user":
			if raw.Message == nil {
				continue
			}
			for _, block := range raw.Message.Content {
				if block.Type == "tool_result" {
					cleanName := toolByUseID[block.ToolUseID]
					if cleanName == "" {
						cleanName = "tool"
					}
					emit(aiChatSSEEvent{
						Type:     "tool_done",
						Provider: string(AIProviderClaude),
						Tool:     cleanName,
					})
				}
			}

		case "result":
			gotResult = true
			if raw.IsError || strings.HasPrefix(raw.Subtype, "error") {
				errMsg := strings.TrimSpace(raw.Result)
				if errMsg == "" {
					errMsg = strings.TrimSpace(stderrBuf.String())
				}
				if errMsg == "" {
					errMsg = "Claude Code returned an error (verify `claude` is signed in with a Claude Pro/Max subscription)."
				}
				emit(aiChatSSEEvent{Type: "error", Provider: string(AIProviderClaude), Error: errMsg})
				return
			}
			streamedText := strings.TrimSpace(finalText.String())
			respText := strings.TrimSpace(raw.Result)
			if len(streamedText) > len(respText) {
				respText = streamedText
			}
			emit(aiChatSSEEvent{
				Type:           "done",
				Provider:       string(AIProviderClaude),
				ConversationID: activeSessionID,
				Text:           respText,
				DurationMs:     time.Since(t0).Milliseconds(),
			})
		}
	}

	stderrWG.Wait()
	waitErr := proc.Wait()
	if gotResult {
		return
	}
	if errors.Is(ctx.Err(), context.Canceled) {
		emit(aiChatSSEEvent{Type: "error", Provider: string(AIProviderClaude), Error: "Cancelled."})
		return
	}
	errDetail := strings.TrimSpace(stderrBuf.String())
	if errDetail == "" && len(nonJSONLines) > 0 {
		errDetail = strings.Join(nonJSONLines, " ")
	}
	if errDetail == "" && waitErr != nil {
		errDetail = waitErr.Error()
	}
	if prevConvID != "" && errDetail != "" {
		m.clearConversationID(AIProviderClaude)
	}
	if errDetail != "" {
		emit(aiChatSSEEvent{Type: "error", Provider: string(AIProviderClaude), Error: errDetail})
		return
	}
	emit(aiChatSSEEvent{
		Type:           "done",
		Provider:       string(AIProviderClaude),
		ConversationID: activeSessionID,
		Text:           strings.TrimSpace(finalText.String()),
		DurationMs:     time.Since(t0).Milliseconds(),
	})
}
