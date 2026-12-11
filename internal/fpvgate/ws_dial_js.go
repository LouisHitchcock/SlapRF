//go:build js

package fpvgate

import (
	"context"
	"net/http"

	"github.com/coder/websocket"
)

func dialV1WebSocket(ctx context.Context, wsURL string, _ *http.Client) (*websocket.Conn, error) {
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	return conn, err
}
