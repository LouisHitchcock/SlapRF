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
	"sort"
	"strconv"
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
   - **Scrollable subsections** (` + "`section=...`" + ` on any view or subtab): Settings (` + "`'datasource'`" + `, ` + "`'ai-assistant'`" + `, ` + "`'mcp'`" + `, ` + "`'multigp'`" + `, ` + "`'announcer'`" + `, ` + "`'gatecam'`" + `, ` + "`'laprf-emulator'`" + `, ` + "`'authentication'`" + `, ` + "`'persistence'`" + `, ` + "`'diagnostics'`" + `), Track (` + "`'track'`" + `, ` + "`'crossing-detector'`" + `, ` + "`'timing-rules'`" + `), Analytics (` + "`'overview'`" + `, ` + "`'lap-comparison'`" + `, ` + "`'section-splits'`" + `, ` + "`'recommendations'`" + `), Network (` + "`'connection'`" + `, ` + "`'topology'`" + `, ` + "`'timer'`" + `), Debug (` + "`'connection'`" + `, ` + "`'self-test'`" + `, ` + "`'status-health'`" + `, ` + "`'monitored-channels'`" + `, ` + "`'signal-noise'`" + `, ` + "`'spectrum-scan'`" + `, ` + "`'serial-console'`" + `, ` + "`'live-log'`" + `), Simulator (` + "`'course'`" + `, ` + "`'pilots'`" + `, ` + "`'boards'`" + `, ` + "`'multigp'`" + `), Flasher (` + "`'reader'`" + `, ` + "`'writer'`" + `, ` + "`'eraser'`" + `).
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
	AIProviderCodex       AIProviderID = "codex"
)

// AIModelOption describes a selectable LLM model for a detected provider.
type AIModelOption struct {
	ID          string `json:"id"`
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
}

// AIProviderSettings stores independent model and reasoning-effort preferences per provider.
type AIProviderSettings struct {
	Model         string `json:"model,omitempty"`
	Effort        string `json:"effort,omitempty"`        // "low" | "medium" | "high" | "xhigh" | "max"
	FallbackModel string `json:"fallbackModel,omitempty"` // optional fallback model when overloaded (Claude `--fallback-model`)
}

// AIAssistantConfig is persisted in bbolt under `ai.assistant.config.v1`.
type AIAssistantConfig struct {
	Enabled          bool                              `json:"enabled"`
	Provider         AIProviderID                      `json:"provider"`
	Model            string                            `json:"model,omitempty"`
	Effort           string                            `json:"effort,omitempty"` // "low" | "medium" | "high" | "xhigh" | "max"
	SpeakReplies     bool                              `json:"speakReplies"`
	ProviderSettings map[AIProviderID]AIProviderSettings `json:"providerSettings,omitempty"`
	ExplicitSave     bool                              `json:"explicitSave,omitempty"`
}

// AIProviderInfo describes an installed or supported AI CLI provider on the host machine.
type AIProviderInfo struct {
	ID             AIProviderID    `json:"id"`
	Name           string          `json:"name"`
	BinaryName     string          `json:"binaryName"`
	Installed      bool            `json:"installed"`
	LoggedIn       bool            `json:"loggedIn"`
	Account        string          `json:"account,omitempty"`
	BinaryPath     string          `json:"binaryPath,omitempty"`
	Version        string          `json:"version,omitempty"`
	Detail         string          `json:"detail"`
	Models         []AIModelOption `json:"models,omitempty"`
	Efforts        []string        `json:"efforts,omitempty"`
	FallbackModels []AIModelOption `json:"fallbackModels,omitempty"`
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
	store             *storage.BoltStore
	appLog            *applog.Logger
	cmdBuilder        aiCommandBuilder
	disableHostProbes bool

	mu                   sync.Mutex
	cfg                  AIAssistantConfig
	providers            []AIProviderInfo
	lastLoginProbeAt     time.Time
	convByProvider       map[AIProviderID]string
	lastConfiguredAgyURL string
	workDir              string
	activeCancel         context.CancelFunc
	busy                 bool

	useWarmWorkers bool
	warmMu         sync.Mutex
	warmStreams    map[AIProviderID]*warmStreamWorker
	warmCodex      *warmCodexServer
}

func newAIAssistantManager(store *storage.BoltStore, appLog *applog.Logger) *aiAssistantManager {
	return newAIAssistantManagerWithOptions(store, appLog, false)
}

func newAIAssistantManagerWithOptions(store *storage.BoltStore, appLog *applog.Logger, disableHostProbes bool) *aiAssistantManager {
	m := &aiAssistantManager{
		store:             store,
		appLog:            appLog,
		cmdBuilder:        defaultAICommandBuilder,
		disableHostProbes: disableHostProbes,
		convByProvider:    make(map[AIProviderID]string),
		lastLoginProbeAt:  time.Now(),
		useWarmWorkers:    !disableHostProbes,
		warmStreams:       make(map[AIProviderID]*warmStreamWorker),
	}
	if disableHostProbes {
		m.providers = []AIProviderInfo{
			{ID: AIProviderAntigravity, Name: "Antigravity", BinaryName: "agy", Installed: false, Detail: "Disabled in hermetic test mode."},
			{ID: AIProviderClaude, Name: "Claude Code", BinaryName: "claude", Installed: false, Detail: "Disabled in hermetic test mode."},
			{ID: AIProviderCodex, Name: "OpenAI Codex", BinaryName: "codex", Installed: false, Detail: "Disabled in hermetic test mode."},
		}
	} else {
		m.providers = discoverHostAIProviders()
	}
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
	m.closeAllWarmWorkers()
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

func claudeDesktopRoots() []string {
	home, _ := os.UserHomeDir()
	var roots []string
	switch runtime.GOOS {
	case "darwin":
		if home != "" {
			roots = append(roots, filepath.Join(home, "Library", "Application Support", "Claude", "claude-code"))
		}
	case "windows":
		if appData := os.Getenv("APPDATA"); appData != "" {
			roots = append(roots, filepath.Join(appData, "Claude", "claude-code"))
		}
		if localApp := os.Getenv("LOCALAPPDATA"); localApp != "" {
			roots = append(roots, filepath.Join(localApp, "Claude", "claude-code"))
		}
	default:
		if xdg := os.Getenv("XDG_CONFIG_HOME"); xdg != "" {
			roots = append(roots, filepath.Join(xdg, "Claude", "claude-code"))
		}
		if home != "" {
			roots = append(roots, filepath.Join(home, ".config", "Claude", "claude-code"))
		}
	}
	return roots
}

func compareSemverDesc(a, b string) bool {
	pa := strings.Split(strings.TrimPrefix(a, "v"), ".")
	pb := strings.Split(strings.TrimPrefix(b, "v"), ".")
	n := len(pa)
	if len(pb) > n {
		n = len(pb)
	}
	for i := 0; i < n; i++ {
		var va, vb int
		var oka, okb bool
		if i < len(pa) {
			if v, err := strconv.Atoi(pa[i]); err == nil {
				va, oka = v, true
			}
		}
		if i < len(pb) {
			if v, err := strconv.Atoi(pb[i]); err == nil {
				vb, okb = v, true
			}
		}
		if oka && okb {
			if va != vb {
				return va > vb
			}
			continue
		}
		var sa, sb string
		if i < len(pa) {
			sa = pa[i]
		}
		if i < len(pb) {
			sb = pb[i]
		}
		if sa != sb {
			return sa > sb
		}
	}
	return false
}

// lookupClaudeDesktopBundledBinary discovers the `claude` CLI binary bundled inside
// Claude Desktop (`Claude.app` / `Claude` on Windows & Linux) under `.../Claude/claude-code/<ver>/...`.
func lookupClaudeDesktopBundledBinary(roots ...string) string {
	if len(roots) == 0 {
		roots = claudeDesktopRoots()
	}
	wantNames := map[string]bool{"claude": true}
	if runtime.GOOS == "windows" {
		wantNames = map[string]bool{"claude.exe": true, "claude.cmd": true}
	}

	for _, root := range roots {
		entries, err := os.ReadDir(root)
		if err != nil {
			continue
		}
		var verDirs []string
		for _, e := range entries {
			if e.IsDir() {
				verDirs = append(verDirs, e.Name())
			}
		}
		sort.Slice(verDirs, func(i, j int) bool {
			return compareSemverDesc(verDirs[i], verDirs[j])
		})
		for _, ver := range verDirs {
			verRoot := filepath.Join(root, ver)
			if found := findExecutableBoundedDepth(verRoot, wantNames, 5); found != "" {
				return found
			}
		}
	}
	return ""
}

func findExecutableBoundedDepth(dir string, wantNames map[string]bool, maxDepth int) string {
	if maxDepth < 0 {
		return ""
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return ""
	}
	for _, e := range entries {
		if !e.IsDir() && wantNames[strings.ToLower(e.Name())] {
			cand := filepath.Join(dir, e.Name())
			if st, err := os.Stat(cand); err == nil && !st.IsDir() {
				if runtime.GOOS == "windows" || st.Mode()&0o111 != 0 {
					return cand
				}
			}
		}
	}
	if maxDepth == 0 {
		return ""
	}
	for _, e := range entries {
		if e.IsDir() {
			if found := findExecutableBoundedDepth(filepath.Join(dir, e.Name()), wantNames, maxDepth-1); found != "" {
				return found
			}
		}
	}
	return ""
}

func lookupClaudeBinary() string {
	if p := lookupCLIBinary("claude"); p != "" {
		return p
	}
	return lookupClaudeDesktopBundledBinary()
}

func codexDesktopCandidates() []string {
	home, _ := os.UserHomeDir()
	var cands []string
	switch runtime.GOOS {
	case "darwin":
		cands = append(cands,
			"/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
			"/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
			"/Applications/Codex.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
			"/Applications/Codex.app/Contents/Resources/codex",
			"/Applications/Codex.app/Contents/MacOS/codex",
		)
		if home != "" {
			cands = append(cands,
				filepath.Join(home, "Applications", "ChatGPT.app", "Contents", "Resources", "codex-cli", "CodexCLI.app", "Contents", "MacOS", "codex"),
				filepath.Join(home, "Applications", "Codex.app", "Contents", "Resources", "codex"),
			)
		}
	case "windows":
		if localApp := os.Getenv("LOCALAPPDATA"); localApp != "" {
			cands = append(cands,
				filepath.Join(localApp, "Programs", "Codex", "resources", "codex-cli", "codex.exe"),
				filepath.Join(localApp, "Programs", "ChatGPT", "resources", "codex-cli", "codex.exe"),
				filepath.Join(localApp, "Programs", "Codex", "codex.exe"),
				filepath.Join(localApp, "Codex", "codex.exe"),
			)
		}
		if appData := os.Getenv("APPDATA"); appData != "" {
			cands = append(cands, filepath.Join(appData, "npm", "codex.cmd"))
		}
	default:
		if home != "" {
			cands = append(cands,
				filepath.Join(home, ".codex", "bin", "codex"),
				"/opt/Codex/resources/codex-cli/codex",
			)
		}
	}
	return cands
}

func lookupCodexBinary(extraCandidates ...string) string {
	if len(extraCandidates) > 0 {
		for _, cand := range extraCandidates {
			if st, err := os.Stat(cand); err == nil && !st.IsDir() {
				if runtime.GOOS == "windows" || st.Mode()&0o111 != 0 {
					return cand
				}
			}
		}
		return ""
	}
	if p := lookupCLIBinary("codex"); p != "" {
		return p
	}
	for _, cand := range codexDesktopCandidates() {
		if st, err := os.Stat(cand); err == nil && !st.IsDir() {
			if runtime.GOOS == "windows" || st.Mode()&0o111 != 0 {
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

func probeCodexLogin(binPath string) (bool, string) {
	if binPath == "" {
		return false, ""
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, binPath, "login", "status")
	configureAIBackgroundCmd(cmd)
	out, err := cmd.CombinedOutput()
	if err != nil && len(out) == 0 {
		return false, ""
	}
	line := strings.TrimSpace(strings.Split(string(out), "\n")[0])
	lower := strings.ToLower(line)
	if strings.Contains(lower, "not logged in") || strings.Contains(lower, "logged out") || !strings.Contains(lower, "logged in") {
		return false, ""
	}
	if strings.HasPrefix(lower, "logged in using ") {
		return true, strings.TrimSpace(line[len("logged in using "):])
	}
	return true, "ChatGPT"
}

func defaultCodexModels() []AIModelOption {
	return []AIModelOption{
		{ID: "", Label: "Automatic (Default)", Description: "Uses the default OpenAI model configured in Codex."},
	}
}

func probeCodexModels(cachePath ...string) []AIModelOption {
	base := defaultCodexModels()
	p := ""
	if len(cachePath) > 0 && cachePath[0] != "" {
		p = cachePath[0]
	} else if codexHome := os.Getenv("CODEX_HOME"); codexHome != "" {
		p = filepath.Join(codexHome, "models_cache.json")
	} else if home, err := os.UserHomeDir(); err == nil && home != "" {
		p = filepath.Join(home, ".codex", "models_cache.json")
	}
	if p == "" {
		return base
	}
	raw, err := os.ReadFile(p)
	if err != nil || len(raw) == 0 {
		return base
	}
	var parsed struct {
		Models []struct {
			Slug        string `json:"slug"`
			ID          string `json:"id"`
			DisplayName string `json:"display_name"`
			Name        string `json:"name"`
			Description string `json:"description"`
			Visibility  string `json:"visibility"`
		} `json:"models"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return base
	}
	seen := map[string]bool{"": true}
	out := make([]AIModelOption, 0, len(base)+len(parsed.Models))
	out = append(out, base...)
	for _, m := range parsed.Models {
		if strings.EqualFold(m.Visibility, "hide") {
			continue
		}
		id := strings.TrimSpace(m.Slug)
		if id == "" {
			id = strings.TrimSpace(m.ID)
		}
		if id == "" || seen[id] {
			continue
		}
		label := strings.TrimSpace(m.DisplayName)
		if label == "" {
			label = strings.TrimSpace(m.Name)
		}
		if label == "" {
			label = id
		}
		seen[id] = true
		out = append(out, AIModelOption{
			ID:          id,
			Label:       label,
			Description: strings.TrimSpace(m.Description),
		})
	}
	return out
}

func defaultGeminiModels() []AIModelOption {
	return []AIModelOption{
		{ID: "", Label: "Automatic (Default)", Description: "Uses the default Gemini model configured in Antigravity."},
		{ID: "gemini-4-hydrogen", Label: "Gemini 4 Hydrogen", Description: "Fast, ultra-responsive model ideal for live voice race control."},
		{ID: "gemini-4-carbon", Label: "Gemini 4 Carbon", Description: "Balanced Gemini 4 reasoning and speed."},
		{ID: "gemini-4-neon", Label: "Gemini 4 Neon", Description: "Deepest Gemini 4 reasoning for complex multi-stage tournaments."},
		{ID: "gemini-pro-orchestrator-neon", Label: "Orchestrator (Neon)", Description: "Multi-step tool orchestration powered by Neon."},
		{ID: "gemini-pro-orchestrator", Label: "Orchestrator (Carbon)", Description: "Multi-step tool orchestration powered by Carbon."},
		{ID: "gemini-pro-orchestrator-argon", Label: "Orchestrator (Argon)", Description: "Multi-step tool orchestration powered by Argon."},
	}
}

func defaultClaudeModels() []AIModelOption {
	return []AIModelOption{
		{ID: "", Label: "Automatic (Default)", Description: "Uses the default Claude model for your subscription."},
		{ID: "sonnet", Label: "Claude Sonnet (Latest)", Description: "Fast, capable everyday race control model."},
		{ID: "opus", Label: "Claude Opus (Latest)", Description: "Frontier reasoning for complex bracket planning."},
		{ID: "haiku", Label: "Claude Haiku (Fast)", Description: "Lowest-latency responses for quick voice commands."},
		{ID: "fable", Label: "Claude Fable", Description: "Expressive conversational Claude model."},
		{ID: "claude-opus-5-5", Label: "Claude Opus 5.5", Description: "Pinned Claude Opus 5.5 release."},
		{ID: "claude-sonnet-5-5", Label: "Claude Sonnet 5.5", Description: "Pinned Claude Sonnet 5.5 release."},
		{ID: "claude-opus-4-6", Label: "Claude Opus 4.6", Description: "Pinned Claude Opus 4.6 release."},
		{ID: "claude-sonnet-4-6", Label: "Claude Sonnet 4.6", Description: "Pinned Claude Sonnet 4.6 release."},
	}
}

func defaultClaudeFallbackModels() []AIModelOption {
	return []AIModelOption{
		{ID: "", Label: "None"},
		{ID: "sonnet", Label: "Claude Sonnet"},
		{ID: "haiku", Label: "Claude Haiku"},
	}
}

func stripEffortSuffix(modelID, label string) (string, string) {
	for _, suf := range []struct {
		idSuf    string
		labelSuf string
	}{
		{"-xhigh", " (Extra High)"},
		{"-high", " (High)"},
		{"-medium", " (Medium)"},
		{"-low", " (Low)"},
		{"-max", " (Max)"},
	} {
		if strings.HasSuffix(modelID, suf.idSuf) {
			baseID := strings.TrimSuffix(modelID, suf.idSuf)
			baseLabel := strings.TrimSpace(strings.TrimSuffix(label, suf.labelSuf))
			if baseLabel == "" {
				baseLabel = baseID
			}
			return baseID, baseLabel
		}
	}
	return modelID, label
}

var (
	agyModelsCacheMu sync.Mutex
	agyModelsCache   = make(map[string][]AIModelOption)
)

func probeAgyModels(binPath string) []AIModelOption {
	base := defaultGeminiModels()
	if binPath == "" {
		return base
	}
	agyModelsCacheMu.Lock()
	if cached, ok := agyModelsCache[binPath]; ok && len(cached) > 0 {
		out := make([]AIModelOption, len(cached))
		copy(out, cached)
		agyModelsCacheMu.Unlock()
		return out
	}
	agyModelsCacheMu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 2200*time.Millisecond)
	defer cancel()
	cmd := exec.CommandContext(ctx, binPath, "models")
	configureAIBackgroundCmd(cmd)
	rawOut, err := cmd.CombinedOutput()
	if err != nil || len(rawOut) == 0 {
		return base
	}

	seen := make(map[string]bool, len(base))
	merged := make([]AIModelOption, 0, len(base)+6)
	for _, opt := range base {
		seen[opt.ID] = true
		merged = append(merged, opt)
	}

	for _, rawLine := range strings.Split(string(rawOut), "\n") {
		if idx := strings.LastIndex(rawLine, "\r"); idx >= 0 {
			rawLine = rawLine[idx+1:]
		}
		line := strings.TrimSpace(rawLine)
		if line == "" || strings.HasPrefix(strings.ToLower(line), "available") || strings.HasPrefix(line, "-") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		id := fields[0]
		if !strings.Contains(id, "-") {
			continue
		}
		// Keep Gemini / Antigravity models in the Gemini card (Claude has its own dedicated card).
		if strings.HasPrefix(strings.ToLower(id), "claude-") {
			continue
		}
		label := strings.TrimSpace(strings.TrimPrefix(line, id))
		if label == "" {
			label = id
		}
		famID, famLabel := stripEffortSuffix(id, label)
		if !seen[famID] {
			seen[famID] = true
			merged = append(merged, AIModelOption{ID: famID, Label: famLabel})
		}
	}

	agyModelsCacheMu.Lock()
	agyModelsCache[binPath] = merged
	agyModelsCacheMu.Unlock()

	out := make([]AIModelOption, len(merged))
	copy(out, merged)
	return out
}

func discoverHostAIProviders() []AIProviderInfo {
	agyPath := lookupCLIBinary("agy")
	agyVer := probeCLIVersion(agyPath)
	agyLoggedIn, agyAccount := probeAgyLogin(agyPath)
	agyModels := defaultGeminiModels()
	if agyLoggedIn {
		agyModels = probeAgyModels(agyPath)
	}
	agyInfo := AIProviderInfo{
		ID:         AIProviderAntigravity,
		Name:       "Gemini",
		BinaryName: "agy",
		Installed:  agyPath != "",
		LoggedIn:   agyLoggedIn,
		Account:    agyAccount,
		BinaryPath: agyPath,
		Version:    agyVer,
		Detail:     "Signed in via local Antigravity CLI.",
		Models:     agyModels,
		Efforts:    []string{"low", "medium", "high", "xhigh"},
	}
	if agyPath == "" {
		agyInfo.Detail = "Gemini / Antigravity CLI (agy) is not installed."
	} else if !agyLoggedIn {
		agyInfo.Detail = "Installed — sign in to enable Gemini."
	} else if agyAccount != "" {
		agyInfo.Detail = fmt.Sprintf("Signed in as %s.", agyAccount)
	}

	claudePath := lookupClaudeBinary()
	claudeVer := probeCLIVersion(claudePath)
	claudeLoggedIn, claudeAccount := probeClaudeLogin(claudePath)
	claudeInfo := AIProviderInfo{
		ID:             AIProviderClaude,
		Name:           "Claude",
		BinaryName:     "claude",
		Installed:      claudePath != "",
		LoggedIn:       claudeLoggedIn,
		Account:        claudeAccount,
		BinaryPath:     claudePath,
		Version:        claudeVer,
		Detail:         "Signed in via local Claude CLI.",
		Models:         defaultClaudeModels(),
		Efforts:        []string{"low", "medium", "high", "xhigh", "max"},
		FallbackModels: defaultClaudeFallbackModels(),
	}
	if claudePath == "" {
		claudeInfo.Detail = "Claude Desktop / Claude Code is not installed."
	} else if !claudeLoggedIn {
		claudeInfo.Detail = "Detected on this machine — sign in once to link Claude."
	} else if claudeAccount != "" {
		claudeInfo.Detail = fmt.Sprintf("Signed in as %s.", claudeAccount)
	}

	codexPath := lookupCodexBinary()
	codexVer := probeCLIVersion(codexPath)
	codexLoggedIn, codexAccount := probeCodexLogin(codexPath)
	codexModels := defaultCodexModels()
	if codexPath != "" {
		codexModels = probeCodexModels()
	}
	codexInfo := AIProviderInfo{
		ID:         AIProviderCodex,
		Name:       "Codex",
		BinaryName: "codex",
		Installed:  codexPath != "",
		LoggedIn:   codexLoggedIn,
		Account:    codexAccount,
		BinaryPath: codexPath,
		Version:    codexVer,
		Detail:     "Signed in via local OpenAI Codex CLI.",
		Models:     codexModels,
		Efforts:    []string{"low", "medium", "high", "xhigh", "max"},
	}
	if codexPath == "" {
		codexInfo.Detail = "OpenAI Codex / ChatGPT Desktop is not installed."
	} else if !codexLoggedIn {
		codexInfo.Detail = "Detected on this machine — sign in once to link Codex."
	} else if codexAccount != "" {
		codexInfo.Detail = fmt.Sprintf("Signed in via %s.", codexAccount)
	}

	return []AIProviderInfo{agyInfo, claudeInfo, codexInfo}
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

func (m *aiAssistantManager) isProviderInstalledLocked(id AIProviderID) bool {
	for _, p := range m.providers {
		if p.ID == id {
			return p.Installed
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
	case "codex", "codex-cli", "chatgpt", "openai":
		return AIProviderCodex
	default:
		return AIProviderAntigravity
	}
}

func normalizeAIEffortForProvider(provider AIProviderID, raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "medium":
		return "medium"
	case "high":
		return "high"
	case "xhigh":
		return "xhigh"
	case "max":
		if provider == AIProviderClaude || provider == AIProviderCodex {
			return "max"
		}
		return "xhigh"
	default:
		return "low"
	}
}

func normalizeAIEffort(raw string) string {
	return normalizeAIEffortForProvider(AIProviderClaude, raw)
}

func ensureProviderSettingsMap(cfg *AIAssistantConfig) {
	if cfg.ProviderSettings == nil {
		cfg.ProviderSettings = make(map[AIProviderID]AIProviderSettings)
	}
	for _, pid := range []AIProviderID{AIProviderAntigravity, AIProviderClaude, AIProviderCodex} {
		ps, ok := cfg.ProviderSettings[pid]
		if !ok {
			if pid == cfg.Provider && (cfg.Model != "" || cfg.Effort != "") {
				ps = AIProviderSettings{
					Model:  strings.TrimSpace(cfg.Model),
					Effort: normalizeAIEffortForProvider(pid, cfg.Effort),
				}
			} else {
				ps = AIProviderSettings{Effort: "low"}
			}
		} else {
			ps.Model = strings.TrimSpace(ps.Model)
			ps.Effort = normalizeAIEffortForProvider(pid, ps.Effort)
			ps.FallbackModel = strings.TrimSpace(ps.FallbackModel)
		}
		cfg.ProviderSettings[pid] = ps
	}
	activePS := cfg.ProviderSettings[cfg.Provider]
	cfg.Model = activePS.Model
	cfg.Effort = activePS.Effort
}

func cloneAIConfig(cfg AIAssistantConfig) AIAssistantConfig {
	out := cfg
	if cfg.ProviderSettings != nil {
		out.ProviderSettings = make(map[AIProviderID]AIProviderSettings, len(cfg.ProviderSettings))
		for k, v := range cfg.ProviderSettings {
			out.ProviderSettings[k] = v
		}
	}
	return out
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
	ensureProviderSettingsMap(&def)
	if m.store != nil {
		var saved AIAssistantConfig
		if ok, err := m.store.GetJSON(storageKeyAIAssistantConfig, &saved); err == nil && ok {
			saved.Provider = normalizeAIProvider(saved.Provider)
			saved.Effort = normalizeAIEffortForProvider(saved.Provider, saved.Effort)
			ensureProviderSettingsMap(&saved)
			if !saved.ExplicitSave && m.anyLoggedInLocked() {
				saved.Enabled = true
			}
			// Fall back to a signed-in provider automatically only if the saved provider is uninstalled (or never explicitly chosen)
			if (!m.isProviderInstalledLocked(saved.Provider) || (!saved.ExplicitSave && !m.isProviderLoggedInLocked(saved.Provider))) && m.anyLoggedInLocked() {
				saved.Provider = m.defaultProviderLocked()
				ensureProviderSettingsMap(&saved)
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

func refreshInstalledProviderLogins(existing []AIProviderInfo) []AIProviderInfo {
	out := make([]AIProviderInfo, len(existing))
	copy(out, existing)
	var wg sync.WaitGroup
	for i := range out {
		p := &out[i]
		if !p.Installed || p.BinaryPath == "" {
			continue
		}
		if _, err := os.Stat(p.BinaryPath); err != nil {
			// Preserve synthetic mock providers in unit tests whose BinaryPath does not exist on disk
			continue
		}
		wg.Add(1)
		go func(info *AIProviderInfo) {
			defer wg.Done()
			switch info.ID {
			case AIProviderAntigravity:
				loggedIn, account := probeAgyLogin(info.BinaryPath)
				info.LoggedIn = loggedIn
				info.Account = account
				if !loggedIn {
					info.Detail = "Installed — sign in to enable Gemini."
				} else if account != "" {
					info.Detail = fmt.Sprintf("Signed in as %s.", account)
				} else {
					info.Detail = "Signed in via local Antigravity CLI."
				}
			case AIProviderClaude:
				loggedIn, account := probeClaudeLogin(info.BinaryPath)
				info.LoggedIn = loggedIn
				info.Account = account
				if !loggedIn {
					info.Detail = "Detected on this machine — sign in once to link Claude."
				} else if account != "" {
					info.Detail = fmt.Sprintf("Signed in as %s.", account)
				} else {
					info.Detail = "Signed in via local Claude CLI."
				}
			case AIProviderCodex:
				loggedIn, account := probeCodexLogin(info.BinaryPath)
				info.LoggedIn = loggedIn
				info.Account = account
				if !loggedIn {
					info.Detail = "Detected on this machine — sign in once to link Codex."
				} else if account != "" {
					info.Detail = fmt.Sprintf("Signed in via %s.", account)
				} else {
					info.Detail = "Signed in via local OpenAI Codex CLI."
				}
			}
		}(p)
	}
	wg.Wait()
	return out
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
	if !m.disableHostProbes {
		if refreshBinaries {
			refreshed = discoverHostAIProviders()
		} else {
			m.mu.Lock()
			needLoginProbe := time.Since(m.lastLoginProbeAt) >= 2500*time.Millisecond
			var existing []AIProviderInfo
			if needLoginProbe {
				existing = make([]AIProviderInfo, len(m.providers))
				copy(existing, m.providers)
			}
			m.mu.Unlock()
			if needLoginProbe {
				refreshed = refreshInstalledProviderLogins(existing)
			}
		}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if refreshed != nil {
		m.providers = refreshed
		m.lastLoginProbeAt = time.Now()
		if !m.cfg.ExplicitSave && m.anyLoggedInLocked() {
			m.cfg.Enabled = true
		}
		if (!m.isProviderInstalledLocked(m.cfg.Provider) || (!m.cfg.ExplicitSave && !m.isProviderLoggedInLocked(m.cfg.Provider))) && m.anyLoggedInLocked() {
			m.cfg.Provider = m.defaultProviderLocked()
		}
	}
	ensureProviderSettingsMap(&m.cfg)
	provs := make([]AIProviderInfo, len(m.providers))
	for i, p := range m.providers {
		cp := p
		if len(cp.Models) == 0 {
			switch cp.ID {
			case AIProviderClaude:
				cp.Models = defaultClaudeModels()
				cp.Efforts = []string{"low", "medium", "high", "xhigh", "max"}
				cp.FallbackModels = defaultClaudeFallbackModels()
			case AIProviderCodex:
				cp.Models = defaultCodexModels()
				cp.Efforts = []string{"low", "medium", "high", "xhigh", "max"}
			default:
				cp.Models = defaultGeminiModels()
				cp.Efforts = []string{"low", "medium", "high", "xhigh"}
			}
		}
		provs[i] = cp
	}
	return AIAssistantStatus{
		Supported:            true,
		Available:            m.anyLoggedInLocked(),
		Config:               cloneAIConfig(m.cfg),
		Providers:            provs,
		ActiveConversationID: m.convByProvider[m.cfg.Provider],
		Busy:                 m.busy,
	}
}

type aiProviderSettingsPatch struct {
	Model         *string `json:"model,omitempty"`
	Effort        *string `json:"effort,omitempty"`
	FallbackModel *string `json:"fallbackModel,omitempty"`
}

type aiConfigPatch struct {
	Enabled          *bool                               `json:"enabled,omitempty"`
	Provider         *string                             `json:"provider,omitempty"`
	Model            *string                             `json:"model,omitempty"`
	Effort           *string                             `json:"effort,omitempty"`
	FallbackModel    *string                             `json:"fallbackModel,omitempty"`
	SpeakReplies     *bool                               `json:"speakReplies,omitempty"`
	ProviderSettings map[string]aiProviderSettingsPatch  `json:"providerSettings,omitempty"`
}

func (m *aiAssistantManager) updateConfig(patch aiConfigPatch) AIAssistantStatus {
	m.mu.Lock()
	ensureProviderSettingsMap(&m.cfg)
	if patch.Enabled != nil {
		m.cfg.Enabled = *patch.Enabled
	}
	if patch.Provider != nil && strings.TrimSpace(*patch.Provider) != "" {
		m.cfg.Provider = normalizeAIProvider(AIProviderID(*patch.Provider))
	}
	for rawProv, pPatch := range patch.ProviderSettings {
		pid := normalizeAIProvider(AIProviderID(rawProv))
		ps := m.cfg.ProviderSettings[pid]
		if pPatch.Model != nil {
			ps.Model = strings.TrimSpace(*pPatch.Model)
		}
		if pPatch.Effort != nil && strings.TrimSpace(*pPatch.Effort) != "" {
			ps.Effort = normalizeAIEffortForProvider(pid, *pPatch.Effort)
		}
		if pPatch.FallbackModel != nil {
			ps.FallbackModel = strings.TrimSpace(*pPatch.FallbackModel)
		}
		m.cfg.ProviderSettings[pid] = ps
	}
	// Backwards-compatible top-level `model` / `effort` / `fallbackModel` apply to the active `m.cfg.Provider`
	activePS := m.cfg.ProviderSettings[m.cfg.Provider]
	if patch.Model != nil {
		activePS.Model = strings.TrimSpace(*patch.Model)
	}
	if patch.Effort != nil && strings.TrimSpace(*patch.Effort) != "" {
		activePS.Effort = normalizeAIEffortForProvider(m.cfg.Provider, *patch.Effort)
	}
	if patch.FallbackModel != nil {
		activePS.FallbackModel = strings.TrimSpace(*patch.FallbackModel)
	}
	m.cfg.ProviderSettings[m.cfg.Provider] = activePS
	ensureProviderSettingsMap(&m.cfg)
	if patch.SpeakReplies != nil {
		m.cfg.SpeakReplies = *patch.SpeakReplies
	}
	m.cfg.ExplicitSave = true
	saved := cloneAIConfig(m.cfg)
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
	m.closeAllWarmWorkers()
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

func (m *aiAssistantManager) isBusy() bool {
	if m == nil {
		return false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.busy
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

func (m *aiAssistantManager) ensureAgyMCPRegistered(_ context.Context, binPath, mcpURL, authHeader string) {
	if m.disableHostProbes || binPath == "" || !dirOrFileExists(binPath) {
		return
	}
	cacheKey := mcpURL + "|" + authHeader
	m.mu.Lock()
	already := m.lastConfiguredAgyURL == cacheKey
	m.mu.Unlock()
	if already {
		return
	}

	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return
	}
	primaryPath := filepath.Join(home, ".gemini", "config", "mcp_config.json")
	if err := upsertAntigravityMCPJSON(primaryPath, mcpURL, authHeader); err != nil {
		m.appLog.Warnf("[AI] update Antigravity mcp_config.json (%s) warning: %v", primaryPath, err)
		return
	}
	legacyPath := filepath.Join(home, ".gemini", "antigravity", "mcp_config.json")
	if dirOrFileExists(legacyPath) {
		_ = upsertAntigravityMCPJSON(legacyPath, mcpURL, authHeader)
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
	snap := s.aiMgr.snapshot(refresh)
	if snap.Available && snap.Config.Enabled {
		mcpURL := resolveLocalLoopbackMCPURL(r)
		authHeader := strings.TrimSpace(r.Header.Get("Authorization"))
		go s.aiMgr.prewarmActiveProvider(mcpURL, authHeader)
	}
	writeJSONNoStore(w, http.StatusOK, snap)
}

func (s *Server) handleAIConfig(w http.ResponseWriter, r *http.Request) {
	if !s.isAllowedOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	var patch aiConfigPatch
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&patch); err != nil {
		writeJSONNoStore(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON body"})
		return
	}
	snap := s.aiMgr.updateConfig(patch)
	s.appLog.Infof("[AI] Updated in-app AI config: enabled=%v provider=%s model=%q effort=%s speakReplies=%v",
		snap.Config.Enabled, snap.Config.Provider, snap.Config.Model, snap.Config.Effort, snap.Config.SpeakReplies)
	if snap.Config.Enabled {
		mcpURL := resolveLocalLoopbackMCPURL(r)
		authHeader := strings.TrimSpace(r.Header.Get("Authorization"))
		go s.aiMgr.prewarmActiveProvider(mcpURL, authHeader)
	} else {
		go s.aiMgr.closeAllWarmWorkers()
	}
	writeJSONNoStore(w, http.StatusOK, snap)
}

func extractFirstHTTPSURL(text string) string {
	for _, tok := range strings.Fields(text) {
		tok = strings.Trim(tok, "()[]<>\"'.,;")
		if strings.HasPrefix(tok, "https://") {
			return tok
		}
	}
	return ""
}

func (s *Server) handleAIProviderLogin(w http.ResponseWriter, r *http.Request) {
	if !s.isAllowedOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	rawProv := strings.TrimSpace(r.PathValue("provider"))
	rawProv = strings.TrimSuffix(rawProv, ":login")
	providerID := normalizeAIProvider(AIProviderID(rawProv))

	snap := s.aiMgr.snapshot(true)
	var prov AIProviderInfo
	found := false
	for _, p := range snap.Providers {
		if p.ID == providerID {
			prov = p
			found = true
			break
		}
	}
	if !found || !prov.Installed || prov.BinaryPath == "" {
		writeJSONNoStore(w, http.StatusUnprocessableEntity, map[string]any{
			"error": fmt.Sprintf("%s CLI is not installed on this machine", providerID),
		})
		return
	}
	if prov.LoggedIn {
		writeJSONNoStore(w, http.StatusOK, map[string]any{
			"ok":       true,
			"provider": providerID,
			"loggedIn": true,
			"account":  prov.Account,
		})
		return
	}

	var args []string
	if providerID == AIProviderClaude {
		args = []string{"auth", "login", "--claudeai"}
	} else {
		args = []string{"login"}
	}

	loginCtx, loginCancel := context.WithTimeout(context.Background(), 2*time.Minute)
	proc := s.aiMgr.cmdBuilder(loginCtx, prov.BinaryPath, args, "")
	stdout, err := proc.StdoutPipe()
	if err != nil {
		loginCancel()
		writeJSONNoStore(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	stderr, err := proc.StderrPipe()
	if err != nil {
		loginCancel()
		writeJSONNoStore(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	if err := proc.Start(); err != nil {
		loginCancel()
		writeJSONNoStore(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}

	urlCh := make(chan string, 1)
	doneCh := make(chan struct{})
	go func() {
		defer loginCancel()
		defer close(doneCh)
		sc := bufio.NewScanner(io.MultiReader(stdout, stderr))
		sentURL := false
		for sc.Scan() {
			line := sc.Text()
			if !sentURL {
				if u := extractFirstHTTPSURL(line); u != "" {
					sentURL = true
					urlCh <- u
				}
			}
		}
		_ = proc.Wait()
		// Refresh cached sign-in status immediately once interactive browser OAuth completes
		_ = s.aiMgr.snapshot(true)
	}()

	var authURL string
	select {
	case authURL = <-urlCh:
	case <-doneCh:
	case <-time.After(900 * time.Millisecond):
	}

	s.appLog.Infof("[AI] Launched interactive browser OAuth login for %s (%s)", prov.Name, prov.BinaryPath)
	writeJSONNoStore(w, http.StatusOK, map[string]any{
		"ok":       true,
		"provider": providerID,
		"started":  true,
		"authUrl":  authURL,
	})
}

func (s *Server) handleAIProviderLogout(w http.ResponseWriter, r *http.Request) {
	if !s.isAllowedOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	rawProv := strings.TrimSpace(r.PathValue("provider"))
	rawProv = strings.TrimSuffix(rawProv, ":logout")
	providerID := normalizeAIProvider(AIProviderID(rawProv))

	s.aiMgr.mu.Lock()
	prov, found := s.aiMgr.providerInfoLocked(providerID)
	s.aiMgr.mu.Unlock()
	if !found || !prov.Installed || prov.BinaryPath == "" {
		writeJSONNoStore(w, http.StatusUnprocessableEntity, map[string]any{
			"error": fmt.Sprintf("%s CLI is not installed on this machine", providerID),
		})
		return
	}

	var args []string
	if providerID == AIProviderClaude {
		args = []string{"auth", "logout"}
	} else {
		args = []string{"logout"}
	}

	logoutCtx, logoutCancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer logoutCancel()

	proc := s.aiMgr.cmdBuilder(logoutCtx, prov.BinaryPath, args, "")
	stdout, _ := proc.StdoutPipe()
	stderr, _ := proc.StderrPipe()
	if err := proc.Start(); err != nil {
		writeJSONNoStore(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	if stdout != nil {
		_, _ = io.Copy(io.Discard, io.LimitReader(stdout, 16<<10))
	}
	if stderr != nil {
		_, _ = io.Copy(io.Discard, io.LimitReader(stderr, 16<<10))
	}
	_ = proc.Wait()

	s.aiMgr.clearConversationID(providerID)
	s.aiMgr.closeWarmWorkerForProvider(providerID)
	s.aiMgr.mu.Lock()
	s.aiMgr.cfg.ExplicitSave = true
	savedCfg := cloneAIConfig(s.aiMgr.cfg)
	s.aiMgr.mu.Unlock()
	if s.aiMgr.store != nil {
		_ = s.aiMgr.store.PutJSON(storageKeyAIAssistantConfig, savedCfg)
	}
	// Update status (for real binaries on disk, re-probe immediately; for synthetic unit-test binaries, mark loggedIn=false)
	if _, stErr := os.Stat(prov.BinaryPath); stErr == nil {
		s.aiMgr.mu.Lock()
		s.aiMgr.lastLoginProbeAt = time.Time{}
		s.aiMgr.mu.Unlock()
		s.appLog.Infof("[AI] Signed out local AI provider %s (%s)", prov.Name, prov.BinaryPath)
		writeJSONNoStore(w, http.StatusOK, s.aiMgr.snapshot(false))
		return
	}
	s.aiMgr.mu.Lock()
	for i := range s.aiMgr.providers {
		if s.aiMgr.providers[i].ID == providerID {
			s.aiMgr.providers[i].LoggedIn = false
			s.aiMgr.providers[i].Account = ""
			s.aiMgr.providers[i].Detail = "Signed out."
		}
	}
	s.aiMgr.mu.Unlock()
	s.appLog.Infof("[AI] Signed out local AI provider %s (%s)", prov.Name, prov.BinaryPath)
	writeJSONNoStore(w, http.StatusOK, s.aiMgr.snapshot(false))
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
	// Only probe CLI login synchronously when not yet marked loggedIn (avoids adding 400-1200ms blocking CLI startup latency onto every turn).
	if ok && provInfo.Installed && !provInfo.LoggedIn && provInfo.BinaryPath != "" {
		if _, stErr := os.Stat(provInfo.BinaryPath); stErr == nil {
			s.aiMgr.mu.Unlock()
			refreshed := refreshInstalledProviderLogins([]AIProviderInfo{provInfo})
			s.aiMgr.mu.Lock()
			if len(refreshed) == 1 {
				for i := range s.aiMgr.providers {
					if s.aiMgr.providers[i].ID == providerID {
						s.aiMgr.providers[i] = refreshed[0]
					}
				}
				provInfo = refreshed[0]
			}
			if s.aiMgr.busy {
				s.aiMgr.mu.Unlock()
				writeJSONNoStore(w, http.StatusConflict, map[string]any{"error": "an AI command is already running; wait for it to finish or cancel it first"})
				return
			}
		}
	}
	if !ok || !provInfo.Installed || !provInfo.LoggedIn || provInfo.BinaryPath == "" {
		s.aiMgr.mu.Unlock()
		msg := fmt.Sprintf("%s CLI (%s) is not installed or not signed in on this machine", provInfo.Name, provInfo.BinaryName)
		writeJSONNoStore(w, http.StatusUnprocessableEntity, map[string]any{
			"error": msg,
		})
		return
	}
	ensureProviderSettingsMap(&s.aiMgr.cfg)
	ps := s.aiMgr.cfg.ProviderSettings[providerID]
	effort := normalizeAIEffortForProvider(providerID, ps.Effort)
	model := strings.TrimSpace(ps.Model)
	fallbackModel := strings.TrimSpace(ps.FallbackModel)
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
		s.aiMgr.runClaudeStream(runCtx, provInfo.BinaryPath, workDir, mcpURL, authHeader, effort, model, fallbackModel, prevConvID, effectivePrompt, t0, emitSSE)
	case AIProviderCodex:
		s.aiMgr.runCodexStream(runCtx, provInfo.BinaryPath, workDir, mcpURL, authHeader, effort, model, prevConvID, effectivePrompt, t0, emitSSE)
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
	if m.canUseRealWarmWorker(agyBin) {
		m.runWarmAntigravityStream(ctx, agyBin, workDir, mcpURL, authHeader, effort, model, prevConvID, prompt, t0, emit)
		return
	}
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
			if su.StepType == "tool" && (su.ToolName == "call_mcp_tool" || strings.HasPrefix(su.ToolName, "mcp_slaprf_")) {
				if finalText.Len() > 0 {
					needPostToolBreak = true
				}
				var mcpTool string
				var toolArgs any
				if strings.HasPrefix(su.ToolName, "mcp_slaprf_") {
					mcpTool = strings.TrimPrefix(su.ToolName, "mcp_slaprf_")
					if su.ToolInfo != nil {
						toolArgs = su.ToolInfo.Parameters
					}
				} else if su.ToolInfo != nil {
					mcpTool, _ = su.ToolInfo.Parameters["ToolName"].(string)
					toolArgs = su.ToolInfo.Parameters["Arguments"]
				}
				if mcpTool == "" {
					mcpTool = su.ToolName
				}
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
	claudeBin, workDir, mcpURL, authHeader, effort, model, fallbackModel, prevConvID, prompt string,
	t0 time.Time,
	emit func(aiChatSSEEvent),
) {
	if m.canUseRealWarmWorker(claudeBin) {
		m.runWarmClaudeStream(ctx, claudeBin, workDir, mcpURL, authHeader, effort, model, fallbackModel, prevConvID, prompt, t0, emit)
		return
	}

	mcpCfgPath := writeClaudeMCPConfigFile(workDir, mcpURL, authHeader)

	args := []string{
		"-p",
		"--verbose",
		"--output-format", "stream-json",
		"--include-partial-messages",
		"--strict-mcp-config",
		"--mcp-config", mcpCfgPath,
		"--allowedTools", "mcp__slaprf__*",
		"--tools", "",
		"--disable-slash-commands",
		"--no-chrome",
		"--setting-sources", "",
		"--effort", effort,
	}
	if model != "" {
		args = append(args, "--model", model)
	}
	if fallbackModel != "" && fallbackModel != model {
		args = append(args, "--fallback-model", fallbackModel)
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
	streamedTextInBlock := false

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
		done := m.consumeClaudeStreamLine(
			line,
			&activeSessionID,
			&finalText,
			&nonJSONLines,
			toolByUseID,
			&needClaudeToolBreak,
			&streamedTextInBlock,
			func() string { return stderrBuf.String() },
			t0,
			emit,
		)
		if done {
			gotResult = true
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

func (m *aiAssistantManager) runCodexStream(
	ctx context.Context,
	codexBin, workDir, mcpURL, authHeader, effort, model, prevConvID, prompt string,
	t0 time.Time,
	emit func(aiChatSSEEvent),
) {
	var args []string
	var usingWarmServer bool
	if m.canUseRealWarmWorker(codexBin) {
		if srv, err := m.getOrStartWarmCodexServer(codexBin, workDir, mcpURL, authHeader); err == nil && srv != nil {
			usingWarmServer = true
			if prevConvID != "" {
				args = append(args, "exec", "resume")
			} else {
				args = append(args, "exec")
			}
			args = append(args,
				"--remote", srv.wsAddr,
				"--json",
				"-c", fmt.Sprintf("model_reasoning_effort=%q", effort),
			)
			if model != "" {
				args = append(args, "--model", model)
			}
			turnPrompt := prompt
			if prevConvID == "" {
				turnPrompt = slaprfEmbeddedAgentGuide + "\n\n" + prompt
			}
			if prevConvID != "" {
				args = append(args, prevConvID, turnPrompt)
			} else {
				args = append(args, turnPrompt)
			}
		}
	}
	if !usingWarmServer {
		if prevConvID != "" {
			args = append(args, "exec", "resume")
		} else {
			args = append(args, "exec", "-C", workDir)
		}
		args = append(args,
			"--json",
			"--skip-git-repo-check",
			"--ignore-user-config",
			"--dangerously-bypass-approvals-and-sandbox",
			"-c", fmt.Sprintf("mcp_servers.slaprf.url=%q", mcpURL),
			"-c", fmt.Sprintf("model_reasoning_effort=%q", effort),
		)
		if authHeader != "" {
			args = append(args, "-c", fmt.Sprintf("mcp_servers.slaprf.http_headers={Authorization=%q}", authHeader))
		}
		if model != "" {
			args = append(args, "--model", model)
		}
		if prevConvID != "" {
			args = append(args, prevConvID, prompt)
		} else {
			args = append(args, prompt)
		}
	}

	proc := m.cmdBuilder(ctx, codexBin, args, workDir)
	stdout, err := proc.StdoutPipe()
	if err != nil {
		emit(aiChatSSEEvent{Type: "error", Provider: string(AIProviderCodex), Error: err.Error()})
		return
	}
	stderr, err := proc.StderrPipe()
	if err != nil {
		emit(aiChatSSEEvent{Type: "error", Provider: string(AIProviderCodex), Error: err.Error()})
		return
	}
	if err := proc.Start(); err != nil {
		emit(aiChatSSEEvent{Type: "error", Provider: string(AIProviderCodex), Error: err.Error()})
		return
	}

	var stderrBuf bytes.Buffer
	var stderrWG sync.WaitGroup
	stderrWG.Add(1)
	go func() {
		defer stderrWG.Done()
		_, _ = io.Copy(&stderrBuf, io.LimitReader(stderr, 64<<10))
	}()

	emit(aiChatSSEEvent{Type: "start", Provider: string(AIProviderCodex), ConversationID: prevConvID})

	var finalText strings.Builder
	var nonJSONLines []string
	activeThreadID := prevConvID
	gotTurnCompleted := false
	sawError := false
	needCodexToolBreak := false

	sc := newLargeLineScanner(stdout)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		if !strings.HasPrefix(line, "{") {
			if !strings.HasPrefix(line, "Reading additional input from stdin") {
				nonJSONLines = append(nonJSONLines, line)
			}
			continue
		}
		var raw struct {
			Type     string `json:"type"`
			ThreadID string `json:"thread_id"`
			Message  string `json:"message"`
			Error    *struct {
				Message string `json:"message"`
			} `json:"error"`
			Item *struct {
				ID        string `json:"id"`
				Type      string `json:"type"`
				Server    string `json:"server"`
				Tool      string `json:"tool"`
				Arguments any    `json:"arguments"`
				Text      string `json:"text"`
				Status    string `json:"status"`
			} `json:"item"`
		}
		if json.Unmarshal([]byte(line), &raw) != nil {
			nonJSONLines = append(nonJSONLines, line)
			continue
		}
		if raw.ThreadID != "" {
			activeThreadID = raw.ThreadID
			m.saveConversationID(AIProviderCodex, activeThreadID)
		}

		switch raw.Type {
		case "item.started":
			if raw.Item == nil {
				continue
			}
			if raw.Item.Type == "mcp_tool_call" {
				if finalText.Len() > 0 {
					needCodexToolBreak = true
				}
				toolName := strings.TrimPrefix(raw.Item.Tool, "mcp__slaprf__")
				if toolName == "" {
					toolName = "tool"
				}
				emit(aiChatSSEEvent{
					Type:     "tool_start",
					Provider: string(AIProviderCodex),
					Tool:     toolName,
					Args:     raw.Item.Arguments,
				})
			}

		case "item.completed":
			if raw.Item == nil {
				continue
			}
			switch raw.Item.Type {
			case "mcp_tool_call":
				toolName := strings.TrimPrefix(raw.Item.Tool, "mcp__slaprf__")
				if toolName == "" {
					toolName = "tool"
				}
				emit(aiChatSSEEvent{
					Type:     "tool_done",
					Provider: string(AIProviderCodex),
					Tool:     toolName,
				})
			case "agent_message":
				chunk := strings.TrimSpace(raw.Item.Text)
				if chunk != "" {
					if needCodexToolBreak || finalText.Len() > 0 {
						needCodexToolBreak = false
						prev := finalText.String()
						if len(prev) > 0 && !strings.HasSuffix(prev, "\n") {
							finalText.WriteString("\n\n")
							emit(aiChatSSEEvent{
								Type:     "delta",
								Provider: string(AIProviderCodex),
								Text:     "\n\n",
							})
						}
					}
					finalText.WriteString(chunk)
					emit(aiChatSSEEvent{
						Type:     "delta",
						Provider: string(AIProviderCodex),
						Text:     chunk,
					})
				}
			}

		case "turn.completed":
			gotTurnCompleted = true
			emit(aiChatSSEEvent{
				Type:           "done",
				Provider:       string(AIProviderCodex),
				ConversationID: activeThreadID,
				Text:           strings.TrimSpace(finalText.String()),
				DurationMs:     time.Since(t0).Milliseconds(),
			})

		case "turn.failed", "error":
			sawError = true
			errMsg := strings.TrimSpace(raw.Message)
			if errMsg == "" && raw.Error != nil {
				errMsg = strings.TrimSpace(raw.Error.Message)
			}
			if errMsg == "" {
				errMsg = strings.TrimSpace(stderrBuf.String())
			}
			if errMsg == "" {
				errMsg = "Codex returned an error (verify `codex` is signed in with a ChatGPT subscription)."
			}
			emit(aiChatSSEEvent{Type: "error", Provider: string(AIProviderCodex), Error: errMsg})
		}
	}

	stderrWG.Wait()
	waitErr := proc.Wait()
	if gotTurnCompleted || sawError {
		return
	}
	if errors.Is(ctx.Err(), context.Canceled) {
		emit(aiChatSSEEvent{Type: "error", Provider: string(AIProviderCodex), Error: "Cancelled."})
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
		m.clearConversationID(AIProviderCodex)
	}
	if errDetail != "" {
		if usingWarmServer {
			m.closeWarmWorkerForProvider(AIProviderCodex)
		}
		emit(aiChatSSEEvent{Type: "error", Provider: string(AIProviderCodex), Error: errDetail})
		return
	}
	emit(aiChatSSEEvent{
		Type:           "done",
		Provider:       string(AIProviderCodex),
		ConversationID: activeThreadID,
		Text:           strings.TrimSpace(finalText.String()),
		DurationMs:     time.Since(t0).Milliseconds(),
	})
}
