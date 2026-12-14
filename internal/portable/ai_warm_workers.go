package portable

import (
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
	"strings"
	"sync"
	"time"
)

type warmStreamLine struct {
	line string
	err  error
}

type warmStreamWorker struct {
	provider AIProviderID
	specKey  string
	cmd      *exec.Cmd
	stdin    io.WriteCloser
	lines    chan warmStreamLine
	closed   chan struct{}

	stderrMu  sync.Mutex
	stderrBuf bytes.Buffer
	killOnce  sync.Once
}

func startWarmStreamWorker(provider AIProviderID, binaryPath string, args []string, workDir, specKey string) (*warmStreamWorker, error) {
	cmd := exec.Command(binaryPath, args...)
	cmd.Dir = workDir
	cmd.Env = append(os.Environ(), "NO_COLOR=1", "TERM=dumb")
	configureAIBackgroundCmd(cmd)

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		return nil, err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		_ = stdin.Close()
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		return nil, err
	}

	w := &warmStreamWorker{
		provider: provider,
		specKey:  specKey,
		cmd:      cmd,
		stdin:    stdin,
		lines:    make(chan warmStreamLine, 256),
		closed:   make(chan struct{}),
	}

	var stderrWG sync.WaitGroup
	stderrWG.Add(1)
	go func() {
		defer stderrWG.Done()
		buf := make([]byte, 4096)
		for {
			n, rErr := stderr.Read(buf)
			if n > 0 {
				w.stderrMu.Lock()
				if w.stderrBuf.Len() < 64<<10 {
					_, _ = w.stderrBuf.Write(buf[:n])
				}
				w.stderrMu.Unlock()
			}
			if rErr != nil {
				return
			}
		}
	}()

	go func() {
		sc := newLargeLineScanner(stdout)
		for sc.Scan() {
			w.lines <- warmStreamLine{line: sc.Text()}
		}
		scanErr := sc.Err()
		if scanErr == nil {
			scanErr = io.EOF
		}
		stderrWG.Wait()
		_ = cmd.Wait()
		w.lines <- warmStreamLine{err: scanErr}
		close(w.lines)
		close(w.closed)
	}()

	return w, nil
}

func (w *warmStreamWorker) isAlive() bool {
	if w == nil {
		return false
	}
	select {
	case <-w.closed:
		return false
	default:
		return true
	}
}

func (w *warmStreamWorker) stderrSnapshot() string {
	if w == nil {
		return ""
	}
	w.stderrMu.Lock()
	defer w.stderrMu.Unlock()
	return strings.TrimSpace(w.stderrBuf.String())
}

func (w *warmStreamWorker) clearStderr() {
	if w == nil {
		return
	}
	w.stderrMu.Lock()
	w.stderrBuf.Reset()
	w.stderrMu.Unlock()
}

func (w *warmStreamWorker) kill() {
	if w == nil {
		return
	}
	w.killOnce.Do(func() {
		if w.stdin != nil {
			_ = w.stdin.Close()
		}
		if w.cmd != nil && w.cmd.Process != nil {
			_ = w.cmd.Process.Kill()
		}
	})
}

type warmCodexServer struct {
	specKey  string
	wsAddr   string
	tcpAddr  string
	cmd      *exec.Cmd
	closed   chan struct{}
	killOnce sync.Once
}

func startWarmCodexServer(codexBin, workDir, mcpURL, authHeader, specKey string) (*warmCodexServer, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	tcpAddr := ln.Addr().String()
	_ = ln.Close()
	wsAddr := "ws://" + tcpAddr

	args := []string{
		"app-server",
		"--listen", wsAddr,
		"-c", `approval_policy="never"`,
		"-c", `sandbox_mode="danger-full-access"`,
		"-c", fmt.Sprintf("mcp_servers.slaprf.url=%q", mcpURL),
	}
	if authHeader != "" {
		args = append(args, "-c", fmt.Sprintf("mcp_servers.slaprf.http_headers={Authorization=%q}", authHeader))
	}

	cmd := exec.Command(codexBin, args...)
	cmd.Dir = workDir
	cmd.Env = append(os.Environ(), "NO_COLOR=1", "TERM=dumb")
	configureAIBackgroundCmd(cmd)
	if err := cmd.Start(); err != nil {
		return nil, err
	}

	srv := &warmCodexServer{
		specKey: specKey,
		wsAddr:  wsAddr,
		tcpAddr: tcpAddr,
		cmd:     cmd,
		closed:  make(chan struct{}),
	}
	go func() {
		_ = cmd.Wait()
		close(srv.closed)
	}()

	deadline := time.Now().Add(3500 * time.Millisecond)
	for time.Now().Before(deadline) {
		select {
		case <-srv.closed:
			return nil, errors.New("codex app-server exited during startup")
		default:
		}
		conn, dErr := net.DialTimeout("tcp", tcpAddr, 120*time.Millisecond)
		if dErr == nil {
			_ = conn.Close()
			return srv, nil
		}
		time.Sleep(35 * time.Millisecond)
	}
	srv.kill()
	return nil, errors.New("timed out waiting for warm codex app-server listener")
}

func (s *warmCodexServer) isAlive() bool {
	if s == nil {
		return false
	}
	select {
	case <-s.closed:
		return false
	default:
		return true
	}
}

func (s *warmCodexServer) kill() {
	if s == nil {
		return
	}
	s.killOnce.Do(func() {
		if s.cmd != nil && s.cmd.Process != nil {
			_ = s.cmd.Process.Kill()
		}
	})
}

func (m *aiAssistantManager) canUseRealWarmWorker(binaryPath string) bool {
	if m == nil || !m.useWarmWorkers || binaryPath == "" {
		return false
	}
	st, err := os.Stat(binaryPath)
	return err == nil && !st.IsDir()
}

func (m *aiAssistantManager) closeWarmWorkerForProvider(provider AIProviderID) {
	m.warmMu.Lock()
	var sw *warmStreamWorker
	var cs *warmCodexServer
	if m.warmStreams != nil {
		sw = m.warmStreams[provider]
		delete(m.warmStreams, provider)
	}
	if provider == AIProviderCodex && m.warmCodex != nil {
		cs = m.warmCodex
		m.warmCodex = nil
	}
	m.warmMu.Unlock()
	if sw != nil {
		sw.kill()
	}
	if cs != nil {
		cs.kill()
	}
}

func (m *aiAssistantManager) closeAllWarmWorkers() {
	m.warmMu.Lock()
	streams := m.warmStreams
	m.warmStreams = make(map[AIProviderID]*warmStreamWorker)
	cs := m.warmCodex
	m.warmCodex = nil
	m.warmMu.Unlock()

	for _, sw := range streams {
		if sw != nil {
			sw.kill()
		}
	}
	if cs != nil {
		cs.kill()
	}
}

func writeClaudeMCPConfigFile(workDir, mcpURL, authHeader string) string {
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
	return mcpCfgPath
}

func (m *aiAssistantManager) getOrStartWarmAgyWorker(ctx context.Context, agyBin, workDir, mcpURL, authHeader, effort, model, prevConvID string) (*warmStreamWorker, error) {
	if filepath.Base(agyBin) == "agy" || strings.Contains(agyBin, "agy") {
		m.ensureAgyMCPRegistered(ctx, agyBin, mcpURL, authHeader)
	}
	specKey := fmt.Sprintf("agy|%s|%s|%s|%s|%s", agyBin, mcpURL, authHeader, effort, model)

	m.warmMu.Lock()
	defer m.warmMu.Unlock()
	if m.warmStreams == nil {
		m.warmStreams = make(map[AIProviderID]*warmStreamWorker)
	}
	if existing := m.warmStreams[AIProviderAntigravity]; existing != nil {
		if existing.isAlive() && existing.specKey == specKey {
			return existing, nil
		}
		existing.kill()
		delete(m.warmStreams, AIProviderAntigravity)
	}

	args := []string{
		"--input-format", "stream-json",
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
	w, err := startWarmStreamWorker(AIProviderAntigravity, agyBin, args, workDir, specKey)
	if err != nil {
		return nil, err
	}
	m.warmStreams[AIProviderAntigravity] = w
	m.appLog.Debugf("[AI] Started warm Gemini stream-json worker (model=%q effort=%s)", model, effort)
	return w, nil
}

func (m *aiAssistantManager) getOrStartWarmClaudeWorker(claudeBin, workDir, mcpURL, authHeader, effort, model, fallbackModel, prevConvID string) (*warmStreamWorker, error) {
	specKey := fmt.Sprintf("claude|%s|%s|%s|%s|%s|%s", claudeBin, mcpURL, authHeader, effort, model, fallbackModel)

	m.warmMu.Lock()
	defer m.warmMu.Unlock()
	if m.warmStreams == nil {
		m.warmStreams = make(map[AIProviderID]*warmStreamWorker)
	}
	if existing := m.warmStreams[AIProviderClaude]; existing != nil {
		if existing.isAlive() && existing.specKey == specKey {
			return existing, nil
		}
		existing.kill()
		delete(m.warmStreams, AIProviderClaude)
	}

	mcpCfgPath := writeClaudeMCPConfigFile(workDir, mcpURL, authHeader)
	args := []string{
		"-p",
		"--verbose",
		"--input-format", "stream-json",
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
		"--system-prompt", slaprfEmbeddedAgentGuide,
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
	w, err := startWarmStreamWorker(AIProviderClaude, claudeBin, args, workDir, specKey)
	if err != nil {
		return nil, err
	}
	m.warmStreams[AIProviderClaude] = w
	m.appLog.Debugf("[AI] Started warm Claude stream-json worker (model=%q effort=%s)", model, effort)
	return w, nil
}

func (m *aiAssistantManager) getOrStartWarmCodexServer(codexBin, workDir, mcpURL, authHeader string) (*warmCodexServer, error) {
	specKey := fmt.Sprintf("codex|%s|%s|%s", codexBin, mcpURL, authHeader)

	m.warmMu.Lock()
	defer m.warmMu.Unlock()
	if m.warmCodex != nil {
		if m.warmCodex.isAlive() && m.warmCodex.specKey == specKey {
			return m.warmCodex, nil
		}
		m.warmCodex.kill()
		m.warmCodex = nil
	}
	srv, err := startWarmCodexServer(codexBin, workDir, mcpURL, authHeader, specKey)
	if err != nil {
		return nil, err
	}
	m.warmCodex = srv
	m.appLog.Debugf("[AI] Started warm Codex app-server at %s", srv.wsAddr)
	return srv, nil
}

func (m *aiAssistantManager) prewarmActiveProvider(mcpURL, authHeader string) {
	if m == nil || !m.useWarmWorkers || !isDesktopAIAssistantSupported() {
		return
	}
	m.mu.Lock()
	if !m.cfg.Enabled || m.busy {
		m.mu.Unlock()
		return
	}
	providerID := m.cfg.Provider
	provInfo, ok := m.providerInfoLocked(providerID)
	ensureProviderSettingsMap(&m.cfg)
	ps := m.cfg.ProviderSettings[providerID]
	effort := normalizeAIEffortForProvider(providerID, ps.Effort)
	model := strings.TrimSpace(ps.Model)
	fallbackModel := strings.TrimSpace(ps.FallbackModel)
	prevConvID := m.convByProvider[providerID]
	speakReplies := m.cfg.SpeakReplies
	m.mu.Unlock()

	if speakReplies {
		prewarmEdgeTTSSocketAsync()
	}
	if !ok || !provInfo.Installed || !provInfo.LoggedIn || !m.canUseRealWarmWorker(provInfo.BinaryPath) {
		return
	}
	workDir, err := m.ensureIsolatedWorkDir()
	if err != nil {
		return
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	switch providerID {
	case AIProviderAntigravity:
		_, _ = m.getOrStartWarmAgyWorker(ctx, provInfo.BinaryPath, workDir, mcpURL, authHeader, effort, model, prevConvID)
	case AIProviderClaude:
		_, _ = m.getOrStartWarmClaudeWorker(provInfo.BinaryPath, workDir, mcpURL, authHeader, effort, model, fallbackModel, prevConvID)
	case AIProviderCodex:
		_, _ = m.getOrStartWarmCodexServer(provInfo.BinaryPath, workDir, mcpURL, authHeader)
	}
}

func (s *Server) handleAIPrewarm(w http.ResponseWriter, r *http.Request) {
	if !s.isAllowedOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	mcpURL := resolveLocalLoopbackMCPURL(r)
	authHeader := strings.TrimSpace(r.Header.Get("Authorization"))
	if s.aiMgr != nil {
		go s.aiMgr.prewarmActiveProvider(mcpURL, authHeader)
	}
	writeJSONNoStore(w, http.StatusOK, map[string]any{"ok": true})
}

func (m *aiAssistantManager) runWarmAntigravityStream(
	ctx context.Context,
	agyBin, workDir, mcpURL, authHeader, effort, model, prevConvID, prompt string,
	t0 time.Time,
	emit func(aiChatSSEEvent),
) {
	emit(aiChatSSEEvent{Type: "start", Provider: string(AIProviderAntigravity), ConversationID: prevConvID})

	msgBytes, _ := json.Marshal(map[string]any{
		"event": "user",
		"message": map[string]any{
			"content": prompt,
		},
	})
	payload := append(msgBytes, '\n')

	for attempt := 0; attempt < 2; attempt++ {
		w, err := m.getOrStartWarmAgyWorker(ctx, agyBin, workDir, mcpURL, authHeader, effort, model, prevConvID)
		if err != nil {
			emit(aiChatSSEEvent{Type: "error", Provider: string(AIProviderAntigravity), Error: err.Error()})
			return
		}
		w.clearStderr()
		if _, wErr := w.stdin.Write(payload); wErr != nil {
			m.closeWarmWorkerForProvider(AIProviderAntigravity)
			if attempt == 0 {
				continue
			}
			emit(aiChatSSEEvent{Type: "error", Provider: string(AIProviderAntigravity), Error: wErr.Error()})
			return
		}

		var finalText strings.Builder
		sawActiveDelta := make(map[int]bool)
		needPostToolBreak := false
		activeConvID := prevConvID
		sawAnyTurnEvent := false

		for {
			select {
			case <-ctx.Done():
				m.closeWarmWorkerForProvider(AIProviderAntigravity)
				emit(aiChatSSEEvent{Type: "error", Provider: string(AIProviderAntigravity), Error: "Cancelled."})
				return
			case item, ok := <-w.lines:
				if !ok || item.err != nil {
					errDetail := w.stderrSnapshot()
					m.closeWarmWorkerForProvider(AIProviderAntigravity)
					if !sawAnyTurnEvent && attempt == 0 {
						goto retryAgy
					}
					if errDetail == "" && item.err != nil && !errors.Is(item.err, io.EOF) {
						errDetail = item.err.Error()
					}
					if errDetail != "" {
						if strings.Contains(strings.ToLower(errDetail), "conversation") && prevConvID != "" {
							m.clearConversationID(AIProviderAntigravity)
						}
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
					return
				}

				line := strings.TrimSpace(item.line)
				if line == "" {
					continue
				}
				sawAnyTurnEvent = true
				done := m.consumeAgyStreamLine(line, &activeConvID, &finalText, sawActiveDelta, &needPostToolBreak, t0, emit)
				if done {
					return
				}
			}
		}
	retryAgy:
	}
}

func (m *aiAssistantManager) consumeAgyStreamLine(
	line string,
	activeConvID *string,
	finalText *strings.Builder,
	sawActiveDelta map[int]bool,
	needPostToolBreak *bool,
	t0 time.Time,
	emit func(aiChatSSEEvent),
) bool {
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
		return false
	}
	if raw.ConversationID != "" {
		*activeConvID = raw.ConversationID
		m.saveConversationID(AIProviderAntigravity, *activeConvID)
	}

	switch raw.Event {
	case "step_update":
		su := raw.StepUpdate
		if su == nil {
			return false
		}
		if su.ConversationID != "" {
			*activeConvID = su.ConversationID
			m.saveConversationID(AIProviderAntigravity, *activeConvID)
		}
		if su.StepType == "tool" && (su.ToolName == "call_mcp_tool" || strings.HasPrefix(su.ToolName, "mcp_slaprf_")) {
			if finalText.Len() > 0 {
				*needPostToolBreak = true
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
				if *needPostToolBreak {
					*needPostToolBreak = false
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
			return false
		}
		if raw.Result.ConversationID != "" {
			*activeConvID = raw.Result.ConversationID
			m.saveConversationID(AIProviderAntigravity, *activeConvID)
		}
		if raw.Result.Error != "" || (raw.Result.Status != "" && raw.Result.Status != "SUCCESS") {
			errMsg := strings.TrimSpace(raw.Result.Error)
			if errMsg == "" {
				errMsg = "Antigravity returned status " + raw.Result.Status
			}
			emit(aiChatSSEEvent{Type: "error", Provider: string(AIProviderAntigravity), Error: errMsg})
			return true
		}
		streamedText := strings.TrimSpace(finalText.String())
		respText := strings.TrimSpace(raw.Result.Response)
		if len(streamedText) > len(respText) {
			respText = streamedText
		}
		emit(aiChatSSEEvent{
			Type:           "done",
			Provider:       string(AIProviderAntigravity),
			ConversationID: *activeConvID,
			Text:           respText,
			DurationMs:     time.Since(t0).Milliseconds(),
		})
		return true
	}
	return false
}

func (m *aiAssistantManager) runWarmClaudeStream(
	ctx context.Context,
	claudeBin, workDir, mcpURL, authHeader, effort, model, fallbackModel, prevConvID, prompt string,
	t0 time.Time,
	emit func(aiChatSSEEvent),
) {
	emit(aiChatSSEEvent{Type: "start", Provider: string(AIProviderClaude), ConversationID: prevConvID})

	msgBytes, _ := json.Marshal(map[string]any{
		"type": "user",
		"message": map[string]any{
			"role":    "user",
			"content": prompt,
		},
	})
	payload := append(msgBytes, '\n')

	for attempt := 0; attempt < 2; attempt++ {
		w, err := m.getOrStartWarmClaudeWorker(claudeBin, workDir, mcpURL, authHeader, effort, model, fallbackModel, prevConvID)
		if err != nil {
			emit(aiChatSSEEvent{Type: "error", Provider: string(AIProviderClaude), Error: err.Error()})
			return
		}
		w.clearStderr()
		if _, wErr := w.stdin.Write(payload); wErr != nil {
			m.closeWarmWorkerForProvider(AIProviderClaude)
			if attempt == 0 {
				continue
			}
			emit(aiChatSSEEvent{Type: "error", Provider: string(AIProviderClaude), Error: wErr.Error()})
			return
		}

		var finalText strings.Builder
		var nonJSONLines []string
		toolByUseID := make(map[string]string)
		activeSessionID := prevConvID
		needClaudeToolBreak := false
		streamedTextInBlock := false
		sawAnyTurnEvent := false

		for {
			select {
			case <-ctx.Done():
				m.closeWarmWorkerForProvider(AIProviderClaude)
				emit(aiChatSSEEvent{Type: "error", Provider: string(AIProviderClaude), Error: "Cancelled."})
				return
			case item, ok := <-w.lines:
				if !ok || item.err != nil {
					errDetail := w.stderrSnapshot()
					m.closeWarmWorkerForProvider(AIProviderClaude)
					if !sawAnyTurnEvent && attempt == 0 {
						goto retryClaude
					}
					if errDetail == "" && len(nonJSONLines) > 0 {
						errDetail = strings.Join(nonJSONLines, " ")
					}
					if errDetail == "" && item.err != nil && !errors.Is(item.err, io.EOF) {
						errDetail = item.err.Error()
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
					return
				}

				line := strings.TrimSpace(item.line)
				if line == "" {
					continue
				}
				if !strings.HasPrefix(line, "{") {
					nonJSONLines = append(nonJSONLines, line)
					continue
				}
				sawAnyTurnEvent = true
				done := m.consumeClaudeStreamLine(
					line,
					&activeSessionID,
					&finalText,
					&nonJSONLines,
					toolByUseID,
					&needClaudeToolBreak,
					&streamedTextInBlock,
					w.stderrSnapshot,
					t0,
					emit,
				)
				if done {
					return
				}
			}
		}
	retryClaude:
	}
}

func (m *aiAssistantManager) consumeClaudeStreamLine(
	line string,
	activeSessionID *string,
	finalText *strings.Builder,
	nonJSONLines *[]string,
	toolByUseID map[string]string,
	needClaudeToolBreak *bool,
	streamedTextInBlock *bool,
	stderrFn func() string,
	t0 time.Time,
	emit func(aiChatSSEEvent),
) bool {
	var raw struct {
		Type      string `json:"type"`
		Subtype   string `json:"subtype"`
		SessionID string `json:"session_id"`
		IsError   bool   `json:"is_error"`
		Result    string `json:"result"`
		Event     *struct {
			Type  string `json:"type"`
			Delta *struct {
				Type string `json:"type"`
				Text string `json:"text"`
			} `json:"delta"`
		} `json:"event"`
		Message *struct {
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
		*nonJSONLines = append(*nonJSONLines, line)
		return false
	}
	if raw.SessionID != "" {
		*activeSessionID = raw.SessionID
		m.saveConversationID(AIProviderClaude, *activeSessionID)
	}

	emitClaudeTextChunk := func(chunk string) {
		if chunk == "" {
			return
		}
		if *needClaudeToolBreak {
			*needClaudeToolBreak = false
			prev := finalText.String()
			if len(prev) > 0 && !strings.HasSuffix(prev, "\n") && !strings.HasPrefix(chunk, "\n") {
				finalText.WriteString("\n\n")
				emit(aiChatSSEEvent{
					Type:     "delta",
					Provider: string(AIProviderClaude),
					Text:     "\n\n",
				})
			}
		}
		finalText.WriteString(chunk)
		emit(aiChatSSEEvent{
			Type:     "delta",
			Provider: string(AIProviderClaude),
			Text:     chunk,
		})
	}

	switch raw.Type {
	case "stream_event":
		if raw.Event == nil {
			return false
		}
		if raw.Event.Type == "message_start" {
			*streamedTextInBlock = false
			return false
		}
		if raw.Event.Type == "content_block_delta" && raw.Event.Delta != nil && raw.Event.Delta.Type == "text_delta" && raw.Event.Delta.Text != "" {
			*streamedTextInBlock = true
			emitClaudeTextChunk(raw.Event.Delta.Text)
		}

	case "assistant":
		if raw.Message == nil {
			return false
		}
		for _, block := range raw.Message.Content {
			switch block.Type {
			case "tool_use":
				if finalText.Len() > 0 {
					*needClaudeToolBreak = true
				}
				*streamedTextInBlock = false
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
				if block.Text != "" && !*streamedTextInBlock {
					emitClaudeTextChunk(block.Text)
				}
			}
		}

	case "user":
		if raw.Message == nil {
			return false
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
		if raw.IsError || strings.HasPrefix(raw.Subtype, "error") {
			errMsg := strings.TrimSpace(raw.Result)
			if errMsg == "" && stderrFn != nil {
				errMsg = strings.TrimSpace(stderrFn())
			}
			if errMsg == "" {
				errMsg = "Claude Code returned an error (verify `claude` is signed in with a Claude Pro/Max subscription)."
			}
			emit(aiChatSSEEvent{Type: "error", Provider: string(AIProviderClaude), Error: errMsg})
			return true
		}
		streamedText := strings.TrimSpace(finalText.String())
		respText := strings.TrimSpace(raw.Result)
		if len(streamedText) > len(respText) {
			respText = streamedText
		}
		emit(aiChatSSEEvent{
			Type:           "done",
			Provider:       string(AIProviderClaude),
			ConversationID: *activeSessionID,
			Text:           respText,
			DurationMs:     time.Since(t0).Milliseconds(),
		})
		return true
	}
	return false
}

