package mcp

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

const SessionHeader = "Mcp-Session-Id"

// ServeHTTP implements the MCP Streamable HTTP transport (`POST /mcp`, `GET /mcp` SSE, `DELETE /mcp`).
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodPost:
		s.handleHTTPPost(w, r)
	case http.MethodGet:
		s.handleHTTPGetSSE(w, r)
	case http.MethodDelete:
		s.handleHTTPDelete(w, r)
	default:
		w.Header().Set("Allow", "GET, POST, DELETE, OPTIONS")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

func (s *Server) handleHTTPPost(w http.ResponseWriter, r *http.Request) {
	rawBody, err := io.ReadAll(io.LimitReader(r.Body, 8<<20))
	if err != nil {
		writeRPCErrorHTTP(w, http.StatusBadRequest, json.RawMessage("null"), errCodeParseError, "failed to read request body")
		return
	}
	trimmed := bytes.TrimSpace(rawBody)
	if len(trimmed) == 0 {
		writeRPCErrorHTTP(w, http.StatusBadRequest, json.RawMessage("null"), errCodeParseError, "empty request body")
		return
	}

	reqSessID := strings.TrimSpace(r.Header.Get(SessionHeader))
	var sess *session
	if reqSessID != "" {
		sess = s.getOrCreateSession(reqSessID)
	}

	// Batch JSON-RPC array vs. single JSON-RPC object
	if trimmed[0] == '[' {
		var batch []rpcMessage
		if uErr := json.Unmarshal(trimmed, &batch); uErr != nil || len(batch) == 0 {
			writeRPCErrorHTTP(w, http.StatusBadRequest, json.RawMessage("null"), errCodeParseError, "invalid JSON-RPC batch")
			return
		}
		for _, m := range batch {
			if m.Method == "initialize" && sess == nil {
				sess = s.getOrCreateSession("")
			}
		}
		var responses []rpcResponse
		for _, m := range batch {
			if resp := s.handleMessage(r.Context(), sess, m); resp != nil {
				responses = append(responses, *resp)
			}
		}
		if sess != nil {
			w.Header().Set(SessionHeader, sess.id)
		}
		if len(responses) == 0 {
			w.WriteHeader(http.StatusAccepted)
			return
		}
		writeJSONHTTP(w, http.StatusOK, responses)
		return
	}

	var msg rpcMessage
	if uErr := json.Unmarshal(trimmed, &msg); uErr != nil {
		writeRPCErrorHTTP(w, http.StatusBadRequest, json.RawMessage("null"), errCodeParseError, "invalid JSON-RPC payload")
		return
	}
	if msg.Method == "initialize" && sess == nil {
		sess = s.getOrCreateSession("")
	}

	resp := s.handleMessage(r.Context(), sess, msg)
	if sess != nil {
		w.Header().Set(SessionHeader, sess.id)
	}
	if resp == nil {
		w.WriteHeader(http.StatusAccepted)
		return
	}
	writeJSONHTTP(w, http.StatusOK, resp)
}

func (s *Server) handleHTTPGetSSE(w http.ResponseWriter, r *http.Request) {
	accept := strings.ToLower(r.Header.Get("Accept"))
	if accept != "" && !strings.Contains(accept, "text/event-stream") && !strings.Contains(accept, "*/*") {
		http.Error(w, "Accept: text/event-stream required for GET /mcp", http.StatusNotAcceptable)
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}

	sessID := strings.TrimSpace(r.Header.Get(SessionHeader))
	if sessID == "" {
		sessID = strings.TrimSpace(r.URL.Query().Get("sessionId"))
	}
	sess := s.getOrCreateSession(sessID)

	ch, cleanup := sess.addSink()
	defer cleanup()

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache, no-store")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.Header().Set(SessionHeader, sess.id)
	w.WriteHeader(http.StatusOK)
	_, _ = fmt.Fprintf(w, ": slaprf-mcp session=%s\n\n", sess.id)
	flusher.Flush()

	keepalive := time.NewTicker(20 * time.Second)
	defer keepalive.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-s.stopCh:
			return
		case payload, open := <-ch:
			if !open {
				return
			}
			_, wErr := fmt.Fprintf(w, "event: message\ndata: %s\n\n", payload)
			if wErr != nil {
				return
			}
			flusher.Flush()
		case <-keepalive.C:
			if _, wErr := io.WriteString(w, ": keepalive\n\n"); wErr != nil {
				return
			}
			flusher.Flush()
		}
	}
}

func (s *Server) handleHTTPDelete(w http.ResponseWriter, r *http.Request) {
	sessID := strings.TrimSpace(r.Header.Get(SessionHeader))
	if sessID == "" {
		http.Error(w, "missing Mcp-Session-Id header", http.StatusBadRequest)
		return
	}
	if !s.deleteSession(sessID) {
		http.Error(w, "unknown session", http.StatusNotFound)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func writeRPCErrorHTTP(w http.ResponseWriter, httpStatus int, id json.RawMessage, code int, msg string) {
	writeJSONHTTP(w, httpStatus, rpcResponse{
		JSONRPC: jsonrpcVersion,
		ID:      id,
		Error:   &rpcError{Code: code, Message: msg},
	})
}

func writeJSONHTTP(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
