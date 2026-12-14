package portable

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"
)

type fakeAIProcess struct {
	stdoutLines []string
	stderrText  string
	waitErr     error
}

func (f *fakeAIProcess) StdoutPipe() (io.ReadCloser, error) {
	body := strings.Join(f.stdoutLines, "\n") + "\n"
	return io.NopCloser(strings.NewReader(body)), nil
}

func (f *fakeAIProcess) StderrPipe() (io.ReadCloser, error) {
	return io.NopCloser(strings.NewReader(f.stderrText)), nil
}

func (f *fakeAIProcess) Start() error { return nil }
func (f *fakeAIProcess) Wait() error  { return f.waitErr }

func collectSSEEvents(t *testing.T, body io.Reader) []aiChatSSEEvent {
	t.Helper()
	var events []aiChatSSEEvent
	sc := bufio.NewScanner(body)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		payload := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		var ev aiChatSSEEvent
		if err := json.Unmarshal([]byte(payload), &ev); err != nil {
			t.Fatalf("unmarshal SSE payload %q: %v", payload, err)
		}
		events = append(events, ev)
	}
	if err := sc.Err(); err != nil {
		t.Fatalf("scan SSE body: %v", err)
	}
	return events
}

func TestAIAssistantConfigPersistenceAndStreaming(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "ai-test.db")
	srv := NewServer(Config{
		DBPath:   dbPath,
		StaticFS: fstest.MapFS{"index.html": {Data: []byte("<html></html>")}},
	})
	defer srv.Close()

	var mu sync.Mutex
	var recordedCalls []struct {
		binary string
		args   []string
	}

	// Inject synthetic signed-in providers and deterministic stream-json CLI mock
	srv.aiMgr.mu.Lock()
	srv.aiMgr.providers = []AIProviderInfo{
		{
			ID:         AIProviderAntigravity,
			Name:       "Antigravity",
			BinaryName: "agy",
			Installed:  true,
			LoggedIn:   true,
			Account:    "pilot@slaprf.app",
			BinaryPath: "/mock/bin/mock-antigravity",
			Detail:     "Signed in as pilot@slaprf.app.",
		},
		{
			ID:         AIProviderClaude,
			Name:       "Claude Code",
			BinaryName: "claude",
			Installed:  true,
			LoggedIn:   true,
			Account:    "pilot@claude.ai",
			BinaryPath: "/mock/bin/mock-claude",
			Version:    "2.1.145",
			Detail:     "Signed in as pilot@claude.ai.",
		},
	}
	srv.aiMgr.cfg.Enabled = true
	srv.aiMgr.cfg.Provider = AIProviderAntigravity
	srv.aiMgr.cmdBuilder = func(_ context.Context, binary string, args []string, _ string) aiExecProcess {
		mu.Lock()
		recordedCalls = append(recordedCalls, struct {
			binary string
			args   []string
		}{binary: binary, args: append([]string(nil), args...)})
		mu.Unlock()

		if strings.Contains(binary, "antigravity") {
			return &fakeAIProcess{
				stdoutLines: []string{
					`{"event":"init","conversation_id":"agy-conv-42"}`,
					`{"event":"step_update","step_update":{"conversation_id":"agy-conv-42","step_index":1,"state":"ACTIVE","step_type":"tool","tool_name":"call_mcp_tool","tool_info":{"name":"call_mcp_tool","parameters":{"ServerName":"slaprf","ToolName":"race_manage_session","Arguments":{"action":"configure"}}}}}`,
					`{"event":"step_update","step_update":{"conversation_id":"agy-conv-42","step_index":1,"state":"DONE","step_type":"tool","tool_name":"call_mcp_tool","duration_seconds":0.24,"tool_info":{"name":"call_mcp_tool","parameters":{"ServerName":"slaprf","ToolName":"race_manage_session"}}}}`,
					`{"event":"step_update","step_update":{"conversation_id":"agy-conv-42","step_index":2,"state":"DONE","step_type":"agent_response","text_delta":"Created your 6-pilot Double Elimination race."}}`,
					`{"event":"result","result":{"conversation_id":"agy-conv-42","status":"SUCCESS","response":"Created your 6-pilot Double Elimination race."}}`,
				},
			}
		}

		return &fakeAIProcess{
			stdoutLines: []string{
				`{"type":"system","subtype":"init","session_id":"claude-sess-99"}`,
				`{"type":"assistant","session_id":"claude-sess-99","message":{"content":[{"type":"tool_use","id":"tu_1","name":"mcp__slaprf__practice_control_session","input":{"action":"start"}}]}}`,
				`{"type":"user","session_id":"claude-sess-99","message":{"content":[{"type":"tool_result","tool_use_id":"tu_1"}]}}`,
				`{"type":"assistant","session_id":"claude-sess-99","message":{"content":[{"type":"text","text":"Warmup practice started."}]}}`,
				`{"type":"result","subtype":"success","session_id":"claude-sess-99","is_error":false,"result":"Warmup practice started."}`,
			},
		}
	}
	srv.aiMgr.mu.Unlock()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. GET /v1/ai/status
	res, err := http.Get(ts.URL + "/v1/ai/status")
	if err != nil {
		t.Fatalf("GET /v1/ai/status: %v", err)
	}
	defer res.Body.Close()
	var st AIAssistantStatus
	if err := json.NewDecoder(res.Body).Decode(&st); err != nil {
		t.Fatalf("decode status: %v", err)
	}
	if !st.Supported || !st.Available || !st.Config.Enabled || st.Config.Provider != AIProviderAntigravity {
		t.Fatalf("unexpected initial status: %+v", st)
	}

	// 2. POST /v1/ai/chat (Turn 1 on Antigravity -> verifies `-p=<prompt>` is last flag and SSE events stream)
	chatRes1, err := http.Post(
		ts.URL+"/v1/ai/chat",
		"application/json",
		bytes.NewBufferString(`{"prompt":"Create a 6-pilot Double Elimination race"}`),
	)
	if err != nil {
		t.Fatalf("POST /v1/ai/chat turn 1: %v", err)
	}
	events1 := collectSSEEvents(t, chatRes1.Body)
	_ = chatRes1.Body.Close()

	var sawToolStart, sawToolDone, sawDone bool
	for _, ev := range events1 {
		switch ev.Type {
		case "tool_start":
			if ev.Tool == "race_manage_session" {
				sawToolStart = true
			}
		case "tool_done":
			if ev.Tool == "race_manage_session" {
				sawToolDone = true
			}
		case "done":
			if ev.ConversationID == "agy-conv-42" && strings.Contains(ev.Text, "Double Elimination") {
				sawDone = true
			}
		}
	}
	if !sawToolStart || !sawToolDone || !sawDone {
		t.Fatalf("missing expected Antigravity SSE events: %+v", events1)
	}

	// 3. POST /v1/ai/chat (Turn 2 on Antigravity -> verifies `--conversation agy-conv-42` is passed!)
	chatRes2, err := http.Post(
		ts.URL+"/v1/ai/chat",
		"application/json",
		bytes.NewBufferString(`{"prompt":"Now start Heat 1"}`),
	)
	if err != nil {
		t.Fatalf("POST /v1/ai/chat turn 2: %v", err)
	}
	_ = collectSSEEvents(t, chatRes2.Body)
	_ = chatRes2.Body.Close()

	mu.Lock()
	if len(recordedCalls) != 2 {
		t.Fatalf("expected 2 agy calls, got %d", len(recordedCalls))
	}
	firstArgs := recordedCalls[0].args
	if gotLast := firstArgs[len(firstArgs)-1]; gotLast != "-p=Create a 6-pilot Double Elimination race" {
		t.Fatalf("expected -p=<prompt> as final arg, got %q (all=%v)", gotLast, firstArgs)
	}
	secondArgs := strings.Join(recordedCalls[1].args, " ")
	if !strings.Contains(secondArgs, "--conversation agy-conv-42") {
		t.Fatalf("expected multi-turn --conversation agy-conv-42, got %q", secondArgs)
	}
	mu.Unlock()

	// 4. PUT /v1/ai/config -> switch to Claude Code & verify persistence
	putReq, _ := http.NewRequest(
		http.MethodPut,
		ts.URL+"/v1/ai/config",
		bytes.NewBufferString(`{"provider":"claude","speakReplies":false}`),
	)
	putReq.Header.Set("Content-Type", "application/json")
	putRes, err := http.DefaultClient.Do(putReq)
	if err != nil {
		t.Fatalf("PUT /v1/ai/config: %v", err)
	}
	var afterPut AIAssistantStatus
	_ = json.NewDecoder(putRes.Body).Decode(&afterPut)
	_ = putRes.Body.Close()
	if afterPut.Config.Provider != AIProviderClaude || afterPut.Config.SpeakReplies {
		t.Fatalf("unexpected updated config: %+v", afterPut.Config)
	}

	// 5. POST /v1/ai/chat on Claude Code -> verifies mcp__slaprf__ prefix stripping and session_id tracking
	chatRes3, err := http.Post(
		ts.URL+"/v1/ai/chat",
		"application/json",
		bytes.NewBufferString(`{"prompt":"Start warmup practice"}`),
	)
	if err != nil {
		t.Fatalf("POST /v1/ai/chat claude: %v", err)
	}
	events3 := collectSSEEvents(t, chatRes3.Body)
	_ = chatRes3.Body.Close()

	var sawClaudeTool, sawClaudeDone bool
	for _, ev := range events3 {
		if ev.Type == "tool_start" && ev.Tool == "practice_control_session" {
			sawClaudeTool = true
		}
		if ev.Type == "done" && ev.ConversationID == "claude-sess-99" && ev.Text == "Warmup practice started." {
			sawClaudeDone = true
		}
	}
	if !sawClaudeTool || !sawClaudeDone {
		t.Fatalf("missing expected Claude SSE events: %+v", events3)
	}

	// 6. POST /v1/ai:reset clears active conversation IDs
	resetRes, err := http.Post(ts.URL+"/v1/ai:reset", "application/json", nil)
	if err != nil {
		t.Fatalf("POST /v1/ai:reset: %v", err)
	}
	var afterReset AIAssistantStatus
	_ = json.NewDecoder(resetRes.Body).Decode(&afterReset)
	_ = resetRes.Body.Close()
	if afterReset.ActiveConversationID != "" {
		t.Fatalf("expected empty activeConversationId after reset, got %q", afterReset.ActiveConversationID)
	}

	// 7. POST /v1/ai/tts returns audio/mpeg bytes for isolated headset playback
	origTTS := SynthesizeConversationalTTSFunc
	SynthesizeConversationalTTSFunc = func(_ context.Context, text, _ string) ([]byte, error) {
		return []byte("ID3-FAKE-MP3:" + text), nil
	}
	t.Cleanup(func() {
		SynthesizeConversationalTTSFunc = origTTS
	})

	ttsRes, err := http.Post(
		ts.URL+"/v1/ai/tts",
		"application/json",
		bytes.NewBufferString(`{"text":"Switched to Run tab."}`),
	)
	if err != nil {
		t.Fatalf("POST /v1/ai/tts: %v", err)
	}
	ttsBytes, _ := io.ReadAll(ttsRes.Body)
	_ = ttsRes.Body.Close()
	if ttsRes.StatusCode != http.StatusOK || !strings.HasPrefix(ttsRes.Header.Get("Content-Type"), "audio/mpeg") {
		t.Fatalf("expected 200 audio/mpeg from /v1/ai/tts, got status=%d ct=%q", ttsRes.StatusCode, ttsRes.Header.Get("Content-Type"))
	}
	if string(ttsBytes) != "ID3-FAKE-MP3:Switched to Run tab." {
		t.Fatalf("unexpected /v1/ai/tts body: %q", string(ttsBytes))
	}

	// 8. Verify pure-Go Sec-MS-GEC v2 digest matches reference vector bit-for-bit
	const wantGEC = "973A9FF0FA5FFDDC-018934B0E77E8C809F2BB8DF9206C96D1D95D4846AE5D1406D3BB0C5EE3AC93B"
	if gotGEC := computeEdgeSecMSGECV2(1734156000); gotGEC != wantGEC {
		t.Fatalf("computeEdgeSecMSGECV2(1734156000) = %q, want %q", gotGEC, wantGEC)
	}
}

func TestPerProviderModelEffortSettingsAndClaudeDesktopDiscovery(t *testing.T) {
	// 1. Verify Claude Desktop (`Claude.app` / `claude-code/<ver>/...`) bundled binary discovery picks highest semver
	root := t.TempDir()
	binName := "claude"
	if runtime.GOOS == "windows" {
		binName = "claude.exe"
	}
	olderBin := filepath.Join(root, "2.1.90", "hash-old", "claude.app", "Contents", "MacOS", binName)
	newerBin := filepath.Join(root, "2.1.345", "e2e7c90ab5e3", "claude.app", "Contents", "MacOS", binName)
	for _, p := range []string{olderBin, newerBin} {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", p, err)
		}
		if err := os.WriteFile(p, []byte("#!/bin/sh\necho 2.1.345\n"), 0o755); err != nil {
			t.Fatalf("write %s: %v", p, err)
		}
	}
	if got := lookupClaudeDesktopBundledBinary(root); got != newerBin {
		t.Fatalf("lookupClaudeDesktopBundledBinary() = %q, want %q", got, newerBin)
	}

	// 2. Verify independent per-provider `providerSettings` (`gemini-4-neon` + `high` vs `claude-opus-5-5` + `max` + `fallbackModel: sonnet`)
	dbPath := filepath.Join(t.TempDir(), "ai-providers-test.db")
	srv := NewServer(Config{
		DBPath:   dbPath,
		StaticFS: fstest.MapFS{"index.html": {Data: []byte("<html></html>")}},
	})
	defer srv.Close()

	var mu sync.Mutex
	var lastArgs []string
	srv.aiMgr.mu.Lock()
	srv.aiMgr.providers = []AIProviderInfo{
		{
			ID:         AIProviderAntigravity,
			Name:       "Gemini",
			BinaryName: "agy",
			Installed:  true,
			LoggedIn:   true,
			Account:    "pilot@slaprf.app",
			BinaryPath: "/mock/bin/mock-agy",
			Models:     defaultGeminiModels(),
			Efforts:    []string{"low", "medium", "high", "xhigh"},
		},
		{
			ID:             AIProviderClaude,
			Name:           "Claude",
			BinaryName:     "claude",
			Installed:      true,
			LoggedIn:       true,
			Account:        "pilot@claude.ai",
			BinaryPath:     "/mock/bin/mock-claude",
			Models:         defaultClaudeModels(),
			Efforts:        []string{"low", "medium", "high", "xhigh", "max"},
			FallbackModels: defaultClaudeFallbackModels(),
		},
	}
	srv.aiMgr.cmdBuilder = func(_ context.Context, binary string, args []string, _ string) aiExecProcess {
		mu.Lock()
		lastArgs = append([]string{binary}, args...)
		mu.Unlock()
		if strings.Contains(binary, "agy") {
			return &fakeAIProcess{
				stdoutLines: []string{
					`{"event":"result","result":{"conversation_id":"agy-c1","status":"SUCCESS","response":"Gemini Neon done."}}`,
				},
			}
		}
		return &fakeAIProcess{
			stdoutLines: []string{
				`{"type":"result","subtype":"success","session_id":"claude-s1","is_error":false,"result":"Claude Opus done."}`,
			},
		}
	}
	srv.aiMgr.mu.Unlock()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	putReq, _ := http.NewRequest(
		http.MethodPut,
		ts.URL+"/v1/ai/config",
		bytes.NewBufferString(`{
			"enabled": true,
			"provider": "antigravity",
			"providerSettings": {
				"antigravity": {"model": "gemini-4-neon", "effort": "xhigh"},
				"claude": {"model": "claude-opus-5-5", "effort": "max", "fallbackModel": "sonnet"}
			}
		}`),
	)
	putReq.Header.Set("Content-Type", "application/json")
	putRes, err := http.DefaultClient.Do(putReq)
	if err != nil {
		t.Fatalf("PUT /v1/ai/config: %v", err)
	}
	var snap AIAssistantStatus
	_ = json.NewDecoder(putRes.Body).Decode(&snap)
	_ = putRes.Body.Close()

	if snap.Config.ProviderSettings[AIProviderAntigravity].Model != "gemini-4-neon" ||
		snap.Config.ProviderSettings[AIProviderClaude].Model != "claude-opus-5-5" ||
		snap.Config.ProviderSettings[AIProviderClaude].FallbackModel != "sonnet" {
		t.Fatalf("unexpected providerSettings: %+v", snap.Config.ProviderSettings)
	}

	// Run Gemini prompt -> passes `--model gemini-4-neon` and `--effort xhigh`
	r1, err := http.Post(ts.URL+"/v1/ai/chat", "application/json", bytes.NewBufferString(`{"prompt":"Check status"}`))
	if err != nil {
		t.Fatalf("POST /v1/ai/chat gemini: %v", err)
	}
	_ = collectSSEEvents(t, r1.Body)
	_ = r1.Body.Close()

	mu.Lock()
	agyJoined := strings.Join(lastArgs, " ")
	mu.Unlock()
	if !strings.Contains(agyJoined, "--model gemini-4-neon") || !strings.Contains(agyJoined, "--effort xhigh") {
		t.Fatalf("expected gemini-4-neon + xhigh in agy args, got %q", agyJoined)
	}

	// Run Claude prompt -> passes `--model claude-opus-5-5`, `--effort max`, and `--fallback-model sonnet` without overwriting Gemini!
	r2, err := http.Post(ts.URL+"/v1/ai/chat", "application/json", bytes.NewBufferString(`{"prompt":"Check status","provider":"claude"}`))
	if err != nil {
		t.Fatalf("POST /v1/ai/chat claude: %v", err)
	}
	_ = collectSSEEvents(t, r2.Body)
	_ = r2.Body.Close()

	mu.Lock()
	claudeJoined := strings.Join(lastArgs, " ")
	mu.Unlock()
	if !strings.Contains(claudeJoined, "--model claude-opus-5-5") ||
		!strings.Contains(claudeJoined, "--effort max") ||
		!strings.Contains(claudeJoined, "--fallback-model sonnet") {
		t.Fatalf("expected claude-opus-5-5 + max + fallback sonnet in claude args, got %q", claudeJoined)
	}
}

func TestCodexModelsCacheAndExecJSONStreaming(t *testing.T) {
	// 1. Verify probeCodexModels filters out `visibility: "hide"` entries and keeps visible slugs
	cacheFile := filepath.Join(t.TempDir(), "models_cache.json")
	if err := os.WriteFile(cacheFile, []byte(`{
		"models": [
			{"slug": "gpt-reserve", "display_name": "GPT-Reserve", "visibility": "hide"},
			{"slug": "gpt-6-luna", "display_name": "GPT-6-Luna", "visibility": "list"},
			{"slug": "gpt-5.6-luna", "display_name": "GPT-5.6-Luna", "visibility": "list"}
		]
	}`), 0o600); err != nil {
		t.Fatalf("write models_cache.json: %v", err)
	}
	models := probeCodexModels(cacheFile)
	if len(models) != 3 || models[1].ID != "gpt-6-luna" || models[2].ID != "gpt-5.6-luna" {
		t.Fatalf("unexpected codex models from cache: %+v", models)
	}

	// 2. Verify Codex `exec --json` Turn 1 + `exec resume <THREAD_ID> --json` Turn 2 streaming
	dbPath := filepath.Join(t.TempDir(), "ai-codex-test.db")
	srv := NewServer(Config{
		DBPath:   dbPath,
		StaticFS: fstest.MapFS{"index.html": {Data: []byte("<html></html>")}},
	})
	defer srv.Close()

	var mu sync.Mutex
	var calls [][]string
	srv.aiMgr.mu.Lock()
	srv.aiMgr.providers = []AIProviderInfo{
		{
			ID:         AIProviderCodex,
			Name:       "Codex",
			BinaryName: "codex",
			Installed:  true,
			LoggedIn:   true,
			Account:    "ChatGPT",
			BinaryPath: "/mock/bin/mock-codex",
			Models:     models,
			Efforts:    []string{"low", "medium", "high", "xhigh", "max"},
		},
	}
	srv.aiMgr.cfg.Enabled = true
	srv.aiMgr.cfg.Provider = AIProviderCodex
	ensureProviderSettingsMap(&srv.aiMgr.cfg)
	srv.aiMgr.cfg.ProviderSettings[AIProviderCodex] = AIProviderSettings{
		Model:  "gpt-6-luna",
		Effort: "medium",
	}
	srv.aiMgr.cmdBuilder = func(_ context.Context, binary string, args []string, _ string) aiExecProcess {
		mu.Lock()
		calls = append(calls, append([]string{binary}, args...))
		turn := len(calls)
		mu.Unlock()
		if turn == 1 {
			return &fakeAIProcess{
				stdoutLines: []string{
					`Reading additional input from stdin...`,
					`{"type":"thread.started","thread_id":"01a27400-1881-7303-99c7-37dd43c68f83"}`,
					`{"type":"turn.started"}`,
					`{"type":"item.started","item":{"id":"item_0","type":"mcp_tool_call","server":"slaprf","tool":"system_get_overview","arguments":{},"status":"in_progress"}}`,
					`{"type":"item.completed","item":{"id":"item_0","type":"mcp_tool_call","server":"slaprf","tool":"system_get_overview","status":"completed"}}`,
					`{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"2 timers are online."}}`,
					`{"type":"turn.completed"}`,
				},
			}
		}
		return &fakeAIProcess{
			stdoutLines: []string{
				`{"type":"thread.started","thread_id":"01a27400-1881-7303-99c7-37dd43c68f83"}`,
				`{"type":"turn.started"}`,
				`{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"Operating mode is practice."}}`,
				`{"type":"turn.completed"}`,
			},
		}
	}
	srv.aiMgr.mu.Unlock()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// Turn 1: `codex exec --json ... --model gpt-6-luna`
	r1, err := http.Post(ts.URL+"/v1/ai/chat", "application/json", bytes.NewBufferString(`{"prompt":"How many timers are online?"}`))
	if err != nil {
		t.Fatalf("POST /v1/ai/chat codex turn 1: %v", err)
	}
	evs1 := collectSSEEvents(t, r1.Body)
	_ = r1.Body.Close()

	var sawToolStart, sawToolDone, sawDone bool
	for _, ev := range evs1 {
		switch ev.Type {
		case "tool_start":
			if ev.Tool == "system_get_overview" && ev.Provider == "codex" {
				sawToolStart = true
			}
		case "tool_done":
			if ev.Tool == "system_get_overview" && ev.Provider == "codex" {
				sawToolDone = true
			}
		case "done":
			if ev.ConversationID == "01a27400-1881-7303-99c7-37dd43c68f83" && ev.Text == "2 timers are online." {
				sawDone = true
			}
		}
	}
	if !sawToolStart || !sawToolDone || !sawDone {
		t.Fatalf("missing expected Codex SSE events: %+v", evs1)
	}

	// Turn 2: verifies `codex exec resume ... 01a27400-1881-7303-99c7-37dd43c68f83`
	r2, err := http.Post(ts.URL+"/v1/ai/chat", "application/json", bytes.NewBufferString(`{"prompt":"What mode is active?"}`))
	if err != nil {
		t.Fatalf("POST /v1/ai/chat codex turn 2: %v", err)
	}
	_ = collectSSEEvents(t, r2.Body)
	_ = r2.Body.Close()

	mu.Lock()
	defer mu.Unlock()
	if len(calls) != 2 {
		t.Fatalf("expected 2 codex invocations, got %d", len(calls))
	}
	turn1Joined := strings.Join(calls[0], " ")
	if !strings.Contains(turn1Joined, "exec -C") || !strings.Contains(turn1Joined, "--model gpt-6-luna") || !strings.Contains(turn1Joined, `model_reasoning_effort="medium"`) {
		t.Fatalf("unexpected codex turn 1 args: %q", turn1Joined)
	}
	turn2Joined := strings.Join(calls[1], " ")
	if !strings.Contains(turn2Joined, "exec resume") || !strings.Contains(turn2Joined, "01a27400-1881-7303-99c7-37dd43c68f83") {
		t.Fatalf("unexpected codex turn 2 resume args: %q", turn2Joined)
	}
}

func TestAIAssistantProviderLogoutEndpoint(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "ai-logout-test.db")
	srv := NewServer(Config{
		DBPath:   dbPath,
		StaticFS: fstest.MapFS{"index.html": {Data: []byte("<html></html>")}},
	})
	defer srv.Close()

	var mu sync.Mutex
	var calls [][]string
	srv.aiMgr.mu.Lock()
	srv.aiMgr.providers = []AIProviderInfo{
		{
			ID:         AIProviderAntigravity,
			Name:       "Antigravity",
			BinaryName: "agy",
			Installed:  true,
			LoggedIn:   true,
			Account:    "pilot@slaprf.app",
			BinaryPath: "/mock/bin/mock-agy",
		},
		{
			ID:         AIProviderClaude,
			Name:       "Claude Code",
			BinaryName: "claude",
			Installed:  true,
			LoggedIn:   true,
			Account:    "pilot@claude.ai",
			BinaryPath: "/mock/bin/mock-claude",
		},
		{
			ID:         AIProviderCodex,
			Name:       "Codex",
			BinaryName: "codex",
			Installed:  true,
			LoggedIn:   true,
			Account:    "ChatGPT",
			BinaryPath: "/mock/bin/mock-codex",
		},
	}
	srv.aiMgr.cfg.Enabled = true
	srv.aiMgr.cfg.Provider = AIProviderClaude
	srv.aiMgr.cfg.ExplicitSave = false
	srv.aiMgr.convByProvider[AIProviderClaude] = "conv-claude-99"
	srv.aiMgr.lastLoginProbeAt = time.Now()
	srv.aiMgr.cmdBuilder = func(_ context.Context, binary string, args []string, _ string) aiExecProcess {
		mu.Lock()
		calls = append(calls, append([]string{binary}, args...))
		mu.Unlock()
		return &fakeAIProcess{stdoutLines: []string{"Logged out."}}
	}
	srv.aiMgr.mu.Unlock()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Sign out of Claude -> runs `claude auth logout`, keeps `config.provider == "claude"`, clears conversation ID, marks Claude loggedIn=false
	resp1, err := http.Post(ts.URL+"/v1/ai/providers/claude:logout", "application/json", nil)
	if err != nil {
		t.Fatalf("POST /v1/ai/providers/claude:logout: %v", err)
	}
	defer resp1.Body.Close()
	if resp1.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 OK from claude:logout, got %d", resp1.StatusCode)
	}
	var st1 AIAssistantStatus
	if err := json.NewDecoder(resp1.Body).Decode(&st1); err != nil {
		t.Fatalf("decode claude:logout status: %v", err)
	}
	if st1.Config.Provider != AIProviderClaude {
		t.Fatalf("expected selected provider to stay claude after logout, got %q", st1.Config.Provider)
	}
	if st1.ActiveConversationID != "" {
		t.Fatalf("expected activeConversationId cleared, got %q", st1.ActiveConversationID)
	}
	for _, p := range st1.Providers {
		if p.ID == AIProviderClaude && p.LoggedIn {
			t.Fatalf("expected claude loggedIn=false after logout, got %+v", p)
		}
	}

	// 2. Sign out of Codex -> runs `codex logout`
	resp2, err := http.Post(ts.URL+"/v1/ai/providers/codex:logout", "application/json", nil)
	if err != nil {
		t.Fatalf("POST /v1/ai/providers/codex:logout: %v", err)
	}
	_ = resp2.Body.Close()

	mu.Lock()
	defer mu.Unlock()
	if len(calls) != 2 {
		t.Fatalf("expected 2 logout CLI invocations, got %d", len(calls))
	}
	if strings.Join(calls[0], " ") != "/mock/bin/mock-claude auth logout" {
		t.Fatalf("unexpected claude logout args: %v", calls[0])
	}
	if strings.Join(calls[1], " ") != "/mock/bin/mock-codex logout" {
		t.Fatalf("unexpected codex logout args: %v", calls[1])
	}
}

func TestAIAssistantPersistentWarmWorkersAndPartialStreaming(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell worker mock")
	}
	tmp := t.TempDir()
	spawnCountFile := filepath.Join(tmp, "spawns.log")
	fakeClaudeScript := filepath.Join(tmp, "fake-warm-claude")
	script := `#!/bin/sh
echo "$$" >> "` + spawnCountFile + `"
turn=0
while IFS= read -r line; do
  case "$line" in
    *"\"type\":\"user\""*)
      turn=$((turn + 1))
      printf '{"type":"stream_event","session_id":"warm-sess-1","event":{"type":"message_start"}}\n'
      printf '{"type":"stream_event","session_id":"warm-sess-1","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Turn "}}}\n'
      printf '{"type":"stream_event","session_id":"warm-sess-1","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"%d ready."}}}\n' "$turn"
      printf '{"type":"assistant","session_id":"warm-sess-1","message":{"content":[{"type":"text","text":"Turn %d ready."}]}}\n' "$turn"
      printf '{"type":"result","subtype":"success","session_id":"warm-sess-1","is_error":false,"result":"Turn %d ready."}\n' "$turn"
      ;;
  esac
done
`
	if err := os.WriteFile(fakeClaudeScript, []byte(script), 0o755); err != nil {
		t.Fatalf("write fake-warm-claude: %v", err)
	}

	srv := NewServer(Config{
		DBPath:   filepath.Join(tmp, "warm-ai.db"),
		StaticFS: fstest.MapFS{"index.html": {Data: []byte("<html></html>")}},
	})
	defer srv.Close()

	srv.aiMgr.mu.Lock()
	srv.aiMgr.providers = []AIProviderInfo{
		{
			ID:         AIProviderClaude,
			Name:       "Claude",
			BinaryName: "claude",
			Installed:  true,
			LoggedIn:   true,
			Account:    "pilot@claude.ai",
			BinaryPath: fakeClaudeScript,
		},
	}
	srv.aiMgr.cfg.Enabled = true
	srv.aiMgr.cfg.Provider = AIProviderClaude
	srv.aiMgr.cfg.SpeakReplies = false
	srv.aiMgr.lastLoginProbeAt = time.Now()
	srv.aiMgr.mu.Unlock()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// Pre-warm endpoint boots the worker before Turn 1 even arrives
	pwResp, err := http.Post(ts.URL+"/v1/ai/prewarm", "application/json", nil)
	if err != nil {
		t.Fatalf("POST /v1/ai/prewarm: %v", err)
	}
	_ = pwResp.Body.Close()
	time.Sleep(80 * time.Millisecond)

	// Turn 1 + Turn 2 MUST reuse the exact same warm worker process without respawning, and must not duplicate partial + assistant text!
	for turnIdx, expected := range []string{"Turn 1 ready.", "Turn 2 ready."} {
		resp, cErr := http.Post(ts.URL+"/v1/ai/chat", "application/json", bytes.NewBufferString(`{"prompt":"Ping"}`))
		if cErr != nil {
			t.Fatalf("POST /v1/ai/chat turn %d: %v", turnIdx+1, cErr)
		}
		evs := collectSSEEvents(t, resp.Body)
		_ = resp.Body.Close()

		var deltas strings.Builder
		var doneText string
		for _, ev := range evs {
			if ev.Type == "delta" {
				deltas.WriteString(ev.Text)
			}
			if ev.Type == "done" {
				doneText = ev.Text
			}
		}
		if deltas.String() != expected || doneText != expected {
			t.Fatalf("turn %d expected %q (no duplicate partial+assistant text), got deltas=%q done=%q", turnIdx+1, expected, deltas.String(), doneText)
		}
	}

	rawSpawns, err := os.ReadFile(spawnCountFile)
	if err != nil {
		t.Fatalf("read spawns.log: %v", err)
	}
	pids := strings.Fields(string(rawSpawns))
	if len(pids) != 1 {
		t.Fatalf("expected exactly 1 warm worker process spawn across prewarm + 2 turns, got %d (%v)", len(pids), pids)
	}
}
