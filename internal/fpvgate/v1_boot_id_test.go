package fpvgate

import (
	"encoding/json"
	"testing"
)

func TestV1BootIDWireFormats(t *testing.T) {
	// FPVGate sends a hex string, while older test gates send an integer.
	for _, wire := range []string{`"76c80580"`, `1992820096`} {
		t.Run(wire, func(t *testing.T) {
			var payload struct {
				Info      V1InfoResponse         `json:"info"`
				Clock     v1ClockResponse        `json:"clock"`
				Hello     v1HelloMessage         `json:"hello"`
				Pong      v1PongMessage          `json:"pong"`
				Batches   v1RssiBatchMessage     `json:"batches"`
				Edge      v1EdgeMessage          `json:"edge"`
				Replay    v1PassesReplayResponse `json:"replay"`
				Discovery udpDiscoverReply       `json:"discovery"`
			}
			frame := `{"bootId":` + wire + `}`
			replay := `{"bootId":` + wire + `,"passes":[` + frame + `]}`
			data := `{"info":` + frame + `,"clock":` + frame + `,"hello":` + frame +
				`,"pong":` + frame + `,"batches":` + frame + `,"edge":` + frame +
				`,"replay":` + replay + `,"discovery":` + frame + `}`
			if err := json.Unmarshal([]byte(data), &payload); err != nil {
				t.Fatal(err)
			}
			for _, id := range []v1BootID{payload.Info.BootID, payload.Clock.BootID,
				payload.Hello.BootID, payload.Pong.BootID, payload.Batches.BootID, payload.Edge.BootID,
				payload.Replay.BootID, payload.Replay.Passes[0].BootID, payload.Discovery.BootID} {
				if id != 0x76c80580 {
					t.Errorf("bootId = %#x, want 0x76c80580", id)
				}
			}
		})
	}
}

func TestV1BootIDRejectsInvalidHex(t *testing.T) {
	var id v1BootID
	if err := json.Unmarshal([]byte(`"not-a-boot-id"`), &id); err == nil {
		t.Fatal("expected invalid bootId to fail decoding")
	}
}
