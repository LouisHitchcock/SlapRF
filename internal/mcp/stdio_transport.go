package mcp

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"
)

// ServeStdio runs the MCP server over newline-delimited JSON-RPC `stdio` (`in` -> `out`),
// including asynchronous server-to-client resource/log notifications.
func (s *Server) ServeStdio(ctx context.Context, in io.Reader, out io.Writer) error {
	sess := s.getOrCreateSession("stdio-" + generateSessionID()[:8])
	defer s.deleteSession(sess.id)

	notifCh, cleanup := sess.addSink()
	defer cleanup()

	var writeMu sync.Mutex
	writeLine := func(raw []byte) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		if _, err := out.Write(append(bytes.TrimRight(raw, "\r\n"), '\n')); err != nil {
			return err
		}
		return nil
	}

	subCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	go func() {
		for {
			select {
			case <-subCtx.Done():
				return
			case payload, ok := <-notifCh:
				if !ok {
					return
				}
				_ = writeLine(payload)
			}
		}
	}()

	scanner := bufio.NewScanner(in)
	scanner.Buffer(make([]byte, 64*1024), 8*1024*1024)
	for scanner.Scan() {
		select {
		case <-subCtx.Done():
			return subCtx.Err()
		default:
		}
		line := bytes.TrimSpace(scanner.Bytes())
		if len(line) == 0 {
			continue
		}
		if line[0] == '[' {
			var batch []rpcMessage
			if err := json.Unmarshal(line, &batch); err != nil {
				errBytes, _ := json.Marshal(rpcResponse{
					JSONRPC: jsonrpcVersion,
					ID:      json.RawMessage("null"),
					Error:   &rpcError{Code: errCodeParseError, Message: "invalid JSON-RPC batch"},
				})
				_ = writeLine(errBytes)
				continue
			}
			var responses []rpcResponse
			for _, m := range batch {
				if resp := s.handleMessage(subCtx, sess, m); resp != nil {
					responses = append(responses, *resp)
				}
			}
			if len(responses) > 0 {
				if outBytes, err := json.Marshal(responses); err == nil {
					_ = writeLine(outBytes)
				}
			}
			continue
		}

		var msg rpcMessage
		if err := json.Unmarshal(line, &msg); err != nil {
			errBytes, _ := json.Marshal(rpcResponse{
				JSONRPC: jsonrpcVersion,
				ID:      json.RawMessage("null"),
				Error:   &rpcError{Code: errCodeParseError, Message: "invalid JSON-RPC message"},
			})
			_ = writeLine(errBytes)
			continue
		}
		if resp := s.handleMessage(subCtx, sess, msg); resp != nil {
			if outBytes, err := json.Marshal(resp); err == nil {
				_ = writeLine(outBytes)
			}
		}
	}
	return scanner.Err()
}

// ProbeLiveServer checks whether a SlapRF Portable / Android server is reachable at `baseURL`
// (for example `http://127.0.0.1:8090`).
func ProbeLiveServer(ctx context.Context, baseURL string, basicAuth string) bool {
	clean := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if clean == "" {
		return false
	}
	pCtx, cancel := context.WithTimeout(ctx, 250*time.Millisecond)
	defer cancel()
	req, err := http.NewRequestWithContext(pCtx, http.MethodGet, clean+"/v1/capabilities", nil)
	if err != nil {
		return false
	}
	applyBasicAuthHeader(req, basicAuth)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return false
	}
	var caps struct {
		Portable bool `json:"portable"`
	}
	if json.NewDecoder(io.LimitReader(resp.Body, 8192)).Decode(&caps) != nil {
		return false
	}
	return caps.Portable
}

// BridgeStdioToHTTP proxies newline-delimited `stdio` JSON-RPC messages to a live SlapRF server's
// Streamable HTTP `/mcp` endpoint (avoiding `bbolt` lock contention and keeping connected browser
// tabs in sync), while forwarding server-pushed SSE notifications back over `stdio`.
func BridgeStdioToHTTP(ctx context.Context, baseURL string, basicAuth string, in io.Reader, out io.Writer) error {
	mcpURL := strings.TrimRight(strings.TrimSpace(baseURL), "/") + "/mcp"
	hc := &http.Client{Timeout: 65 * time.Second}

	var writeMu sync.Mutex
	writeLine := func(raw []byte) error {
		trimmed := bytes.TrimSpace(raw)
		if len(trimmed) == 0 {
			return nil
		}
		writeMu.Lock()
		defer writeMu.Unlock()
		_, err := out.Write(append(trimmed, '\n'))
		return err
	}

	subCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	var sessMu sync.Mutex
	var sessionID string
	sseStarted := false

	startSSE := func(sid string) {
		go func() {
			sseClient := &http.Client{}
			req, err := http.NewRequestWithContext(subCtx, http.MethodGet, mcpURL, nil)
			if err != nil {
				return
			}
			req.Header.Set("Accept", "text/event-stream")
			req.Header.Set(SessionHeader, sid)
			applyBasicAuthHeader(req, basicAuth)
			resp, err := sseClient.Do(req)
			if err != nil {
				return
			}
			defer resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				return
			}
			sc := bufio.NewScanner(resp.Body)
			sc.Buffer(make([]byte, 32*1024), 2*1024*1024)
			var dataLines []string
			for sc.Scan() {
				line := sc.Text()
				if line == "" {
					if len(dataLines) > 0 {
						joined := strings.Join(dataLines, "\n")
						dataLines = dataLines[:0]
						_ = writeLine([]byte(joined))
					}
					continue
				}
				if strings.HasPrefix(line, "data:") {
					dataLines = append(dataLines, strings.TrimSpace(strings.TrimPrefix(line, "data:")))
				}
			}
		}()
	}

	defer func() {
		sessMu.Lock()
		sid := sessionID
		sessMu.Unlock()
		if sid != "" {
			dCtx, dCancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
			defer dCancel()
			if req, err := http.NewRequestWithContext(dCtx, http.MethodDelete, mcpURL, nil); err == nil {
				req.Header.Set(SessionHeader, sid)
				applyBasicAuthHeader(req, basicAuth)
				if resp, rErr := hc.Do(req); rErr == nil {
					_ = resp.Body.Close()
				}
			}
		}
	}()

	scanner := bufio.NewScanner(in)
	scanner.Buffer(make([]byte, 64*1024), 8*1024*1024)
	for scanner.Scan() {
		line := bytes.TrimSpace(scanner.Bytes())
		if len(line) == 0 {
			continue
		}
		req, err := http.NewRequestWithContext(subCtx, http.MethodPost, mcpURL, bytes.NewReader(line))
		if err != nil {
			continue
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		applyBasicAuthHeader(req, basicAuth)
		sessMu.Lock()
		if sessionID != "" {
			req.Header.Set(SessionHeader, sessionID)
		}
		sessMu.Unlock()

		resp, err := hc.Do(req)
		if err != nil {
			errResp, _ := json.Marshal(rpcResponse{
				JSONRPC: jsonrpcVersion,
				ID:      extractMessageID(line),
				Error:   &rpcError{Code: errCodeInternal, Message: fmt.Sprintf("MCP HTTP bridge failed: %v", err)},
			})
			_ = writeLine(errResp)
			continue
		}
		respBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
		_ = resp.Body.Close()

		if gotSID := strings.TrimSpace(resp.Header.Get(SessionHeader)); gotSID != "" {
			sessMu.Lock()
			sessionID = gotSID
			if !sseStarted {
				sseStarted = true
				startSSE(gotSID)
			}
			sessMu.Unlock()
		}

		if resp.StatusCode == http.StatusAccepted || len(bytes.TrimSpace(respBytes)) == 0 {
			continue
		}
		if resp.StatusCode >= 400 && !bytes.Contains(respBytes, []byte(`"jsonrpc"`)) {
			errResp, _ := json.Marshal(rpcResponse{
				JSONRPC: jsonrpcVersion,
				ID:      extractMessageID(line),
				Error:   &rpcError{Code: errCodeInternal, Message: extractAPIError(respBytes, resp.StatusCode)},
			})
			_ = writeLine(errResp)
			continue
		}
		_ = writeLine(respBytes)
	}
	return scanner.Err()
}

func applyBasicAuthHeader(req *http.Request, basicAuth string) {
	clean := strings.TrimSpace(basicAuth)
	if clean == "" {
		return
	}
	if strings.HasPrefix(strings.ToLower(clean), "basic ") {
		req.Header.Set("Authorization", clean)
		return
	}
	req.Header.Set("Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte(clean)))
}

func extractMessageID(raw []byte) json.RawMessage {
	var probe struct {
		ID json.RawMessage `json:"id"`
	}
	if json.Unmarshal(raw, &probe) == nil && len(bytes.TrimSpace(probe.ID)) > 0 {
		return probe.ID
	}
	return json.RawMessage("null")
}
