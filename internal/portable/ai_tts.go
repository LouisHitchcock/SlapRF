package portable

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"math/bits"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

const (
	edgeTrustedClientToken     = "6A5AA1D4EAFF4E9FB37E23D68491D6F4"
	edgeSecMSGECVersion        = "2-143.0.3650.75"
	defaultConversationalVoice = "en-US-AvaMultilingualNeural"
)

var (
	gecSha256Initial = [8]uint32{
		0x6A09E667, 0xBB67AE85, 0x3C6EF372, 0xA54FF53A,
		0x510E527F, 0x9B05688C, 0x1F83D9AB, 0x5BE0CD19,
	}
	gecSha256State = [8]uint32{
		0xFD9FBEA2, 0x91243CE7, 0xBE499094, 0xCD2E1E0A,
		0x6C006F49, 0x04BD35AB, 0xFEB0A7E4, 0x03EFFBD2,
	}
	gecSha256Schedule = [14]uint32{
		0xEB24BF9E, 0x1558691F, 0xA0C09EE2, 0x0CFA32BA,
		0xA622EE8C, 0xD1DD9491, 0xC0DD25A0, 0xF9E70AB6,
		0xF0C31573, 0x7058CE4E, 0x7188E606, 0x00E5AB33,
		0xD258B060, 0x72766564,
	}
	gecSha256RoundK = [64]uint32{
		0x428A2F98, 0x71374491, 0xB5C0FBCF, 0xE9B5DBA5,
		0x3956C25B, 0x59F111F1, 0x923F82A4, 0xAB1C5ED5,
		0xD807AA98, 0x12835B01, 0x243185BE, 0x550C7DC3,
		0x72BE5D74, 0x80DEB1FE, 0x9BDC06A7, 0xC19BF174,
		0xE49B69C1, 0xEFBE4786, 0x0FC19DC6, 0x240CA1CC,
		0x2DE92C6F, 0x4A7484AA, 0x5CB0A9DC, 0x76F988DA,
		0x983E5152, 0xA831C66D, 0xB00327C8, 0xBF597FC7,
		0xC6E00BF3, 0xD5A79147, 0x06CA6351, 0x14292967,
		0x27B70A85, 0x2E1B2138, 0x4D2C6DFC, 0x53380D13,
		0x650A7354, 0x766A0ABB, 0x81C2C92E, 0x92722C85,
		0xA2BFE8A1, 0xA81A664B, 0xC24B8B70, 0xC76C51A3,
		0xD192E819, 0xD6990624, 0xF40E3585, 0x106AA070,
		0x19A4C116, 0x1E376C08, 0x2748774C, 0x34B0BCB5,
		0x391C0CB3, 0x4ED8AA4A, 0x5B9CCA4F, 0x682E6FF3,
		0x748F82EE, 0x78A5636F, 0x84C87814, 0x8CC70208,
		0x90BEFFFA, 0xA4506CEB, 0xBEF9A3F7, 0xC67178F2,
	}
	gecCs64Coefficients = [14][2]uint32{
		{0xE82E91B1, 0xB32700D0},
		{0x44DE24C6, 0x88DFF51D},
		{0x3BEB65BC, 0x29514038},
		{0xC89C5933, 0xB328CBDF},
		{0x8D1EC211, 0xD405B4D5},
		{0x314EF5D5, 0x26E55F3C},
		{0xE92491B1, 0x607801C6},
		{0xF0A5B9D5, 0x82B2C1FB},
		{0x06064CF3, 0xFA51A3DA},
		{0xDA79FA60, 0x207CC464},
		{0xBED20560, 0x3C3C74F3},
		{0x89F9C9F8, 0xD2D14B61},
		{0x35FA38C6, 0xBB04A2C1},
		{0xCB49E3C6, 0xC5626167},
	}
)

const (
	gecSha256Adjustment       uint32 = 0xC9DC06A7
	gecSha256Sigma0Adjustment uint32 = 0x059C0B80
	gecSha256Sigma1Adjustment uint32 = 0x000B92C0
	gecCs64Factor             uint32 = 0x82893933
	gecCs64Adjustment0        uint32 = 0xF2F90B1A
	gecCs64Adjustment1        uint32 = 0x0B1A0000
)

type aiTTSCacheEntry struct {
	key string
	mp3 []byte
}

var (
	aiTTSCacheMu      sync.Mutex
	aiTTSCacheRing    []aiTTSCacheEntry
	edgeClockSkewMu   sync.RWMutex
	edgeClockSkewSecs float64

	warmEdgeMu      sync.Mutex
	warmEdgeConn    *websocket.Conn
	warmEdgeExpires time.Time
	warmEdgeDialing bool

	edgeWSHTTPClient = &http.Client{
		Transport: &http.Transport{
			Proxy: http.ProxyFromEnvironment,
			DialContext: (&net.Dialer{
				Timeout:   2500 * time.Millisecond,
				KeepAlive: 30 * time.Second,
			}).DialContext,
			ForceAttemptHTTP2:   false,
			TLSNextProto:        make(map[string]func(string, *tls.Conn) http.RoundTripper),
			TLSHandshakeTimeout: 2500 * time.Millisecond,
			MaxIdleConns:        8,
			MaxIdleConnsPerHost: 4,
			IdleConnTimeout:     60 * time.Second,
			TLSClientConfig: &tls.Config{
				MinVersion:         tls.VersionTLS12,
				ClientSessionCache: tls.NewLRUClientSessionCache(32),
			},
		},
	}

	// SynthesizeConversationalTTSFunc is overridable in tests so unit suites stay offline & hermetic.
	SynthesizeConversationalTTSFunc = synthesizeConversationalNeuralMP3
)

func lookupAITTSCache(key string) []byte {
	aiTTSCacheMu.Lock()
	defer aiTTSCacheMu.Unlock()
	for _, item := range aiTTSCacheRing {
		if item.key == key {
			cp := make([]byte, len(item.mp3))
			copy(cp, item.mp3)
			return cp
		}
	}
	return nil
}

func storeAITTSCache(key string, mp3 []byte) {
	if len(mp3) == 0 || len(mp3) > 512<<10 {
		return
	}
	cp := make([]byte, len(mp3))
	copy(cp, mp3)
	aiTTSCacheMu.Lock()
	defer aiTTSCacheMu.Unlock()
	if len(aiTTSCacheRing) >= 24 {
		aiTTSCacheRing = aiTTSCacheRing[1:]
	}
	aiTTSCacheRing = append(aiTTSCacheRing, aiTTSCacheEntry{key: key, mp3: cp})
}

func randomHexID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

func gecSigma0(x uint32) uint32 {
	return bits.RotateLeft32(x, -7) ^ bits.RotateLeft32(x, -18) ^ (x >> 3)
}

func gecSigma1(x uint32) uint32 {
	return bits.RotateLeft32(x, -17) ^ bits.RotateLeft32(x, -19) ^ (x >> 10)
}

func gecExpandSchedule(w *[64]uint32, first int) {
	for i := first; i < 64; i++ {
		w[i] = gecSigma1(w[i-2]) + w[i-7] + gecSigma0(w[i-15]) + w[i-16]
	}
}

func gecSha256Rounds(state [8]uint32, w *[64]uint32, firstRound int) [8]uint32 {
	a, b, c, d, e, f, g, h := state[0], state[1], state[2], state[3], state[4], state[5], state[6], state[7]
	for idx := firstRound; idx < 64; idx++ {
		k := gecSha256RoundK[idx]
		if firstRound == 14 && idx == 14 {
			k = gecSha256Adjustment
		}
		bigSigma1 := bits.RotateLeft32(e, -6) ^ bits.RotateLeft32(e, -11) ^ bits.RotateLeft32(e, -25)
		ch := g ^ (e & (f ^ g))
		t1 := h + bigSigma1 + ch + k + w[idx]
		bigSigma0 := bits.RotateLeft32(a, -2) ^ bits.RotateLeft32(a, -13) ^ bits.RotateLeft32(a, -22)
		maj := (a & b) | (c & (a | b))
		t2 := bigSigma0 + maj
		h = g
		g = f
		f = e
		e = d + t1
		d = c
		c = b
		b = a
		a = t1 + t2
	}
	return [8]uint32{a, b, c, d, e, f, g, h}
}

func gecSha256Init(salt7 []byte) [8]uint32 {
	var w [64]uint32
	w[14] = uint32(salt7[0])<<16 | uint32(salt7[1])<<8 | uint32(salt7[2])
	w[15] = binary.BigEndian.Uint32(salt7[3:7])
	for idx := 16; idx < 30; idx++ {
		val := gecSha256Schedule[idx-16]
		if idx-2 >= 14 {
			s1 := gecSigma1(w[idx-2])
			if idx == 16 {
				s1 ^= gecSha256Sigma1Adjustment
			}
			val += s1
		}
		if idx-7 >= 14 {
			val += w[idx-7]
		}
		if idx-15 >= 14 {
			s0 := gecSigma0(w[idx-15])
			if idx == 29 {
				s0 ^= gecSha256Sigma0Adjustment
			}
			val += s0
		}
		w[idx] = val
	}
	w[30] = gecSigma1(w[28]) + w[23] + gecSigma0(w[15]) + w[14] + gecSha256Adjustment - gecSha256RoundK[14]
	gecExpandSchedule(&w, 31)
	working := gecSha256Rounds(gecSha256State, &w, 14)
	var out [8]uint32
	for i := 0; i < 8; i++ {
		out[i] = gecSha256Initial[i] + working[i]
	}
	return out
}

func gecSha256Digest(data []byte) [32]byte {
	length := 57 + len(data)
	padZero := (55 - (length % 64) + 64) % 64
	padded := make([]byte, 0, len(data)-7+1+padZero+8)
	padded = append(padded, data[7:]...)
	padded = append(padded, 0x80)
	for i := 0; i < padZero; i++ {
		padded = append(padded, 0)
	}
	var bitLen [8]byte
	binary.BigEndian.PutUint64(bitLen[:], uint64(length)*8)
	padded = append(padded, bitLen[:]...)

	state := gecSha256Init(data[:7])
	for off := 0; off < len(padded); off += 64 {
		var w [64]uint32
		for i := 0; i < 16; i++ {
			w[i] = binary.BigEndian.Uint32(padded[off+i*4 : off+(i+1)*4])
		}
		gecExpandSchedule(&w, 16)
		working := gecSha256Rounds(state, &w, 0)
		for i := 0; i < 8; i++ {
			state[i] += working[i]
		}
	}
	var out [32]byte
	for i := 0; i < 8; i++ {
		binary.BigEndian.PutUint32(out[i*4:(i+1)*4], state[i])
	}
	return out
}

func gecWordsLE4Even(data []byte) []uint32 {
	rem := (4 - (len(data) % 4)) % 4
	padded := make([]byte, len(data)+rem)
	copy(padded, data)
	if len(padded) == 0 {
		return nil
	}
	n := len(padded) / 4
	words := make([]uint32, 0, n+1)
	for i := 0; i < n; i++ {
		words = append(words, binary.LittleEndian.Uint32(padded[i*4:(i+1)*4]))
	}
	if len(words)%2 == 1 {
		words = append(words, 0)
	}
	return words
}

func gecCs64Digest(data []byte, digest [32]byte) [8]byte {
	keyA := binary.LittleEndian.Uint32(digest[0:4]) | 1
	keyB := binary.LittleEndian.Uint32(digest[4:8]) | 1
	factors := [2]uint32{keyA * gecCs64Factor, keyB * gecCs64Factor}

	terms := make([]uint32, 0, 32)
	offsets := make([]uint32, 0, 32)
	for idx, pair := range gecCs64Coefficients {
		terms = append(terms, pair[0]*factors[idx%2])
		offsets = append(offsets, pair[1])
	}

	prefixed := make([]byte, 1+len(data))
	copy(prefixed[1:], data)
	for idx, word := range gecWordsLE4Even(prefixed) {
		k := keyA
		mul := uint32(0xEF0569FB)
		if idx%2 == 1 {
			k = keyB
			mul = 0xC31713DB
		}
		term := word * k
		offset := bits.RotateLeft32(word, 16) * mul
		if idx == 0 {
			term += gecCs64Adjustment0 * factors[0]
			offset += gecCs64Adjustment1
		}
		terms = append(terms, term)
		offsets = append(offsets, offset)
	}

	var swapAcc, swapLast, state, acc uint32
	for idx := 0; idx < len(terms); idx += 2 {
		x, y := terms[idx], terms[idx+1]
		t := bits.RotateLeft32(offsets[idx]+x, 16)
		q := t * 0x76F50F34
		swapAcc += bits.RotateLeft32(q, 16)*0xC3EFEA97 + q

		t = bits.RotateLeft32(offsets[idx+1]+y, 16)
		q = t * 0x1881CE3C
		swapLast = bits.RotateLeft32(q, 16)*0x35BD1EC9 + q
		swapAcc += swapLast

		state = state*keyA + x
		state = bits.RotateLeft32(state, 16) * 0xCF98B111
		state = bits.RotateLeft32(state, 16) * 0x87085B9F
		state = bits.RotateLeft32(state, 16) * 0x12CEB96D
		state = bits.RotateLeft32(state, 16) * 0x257E1D83
		acc += state

		t = state*keyB + y
		t = bits.RotateLeft32(t, 16) * 0xA27416F5
		t = bits.RotateLeft32(t, 16) * 0xD38396FF
		state = bits.RotateLeft32(bits.RotateLeft32(t, 16)*0x7C932B89, 16) * 0xBFA49F69
		acc += state
	}

	var out [8]byte
	binary.LittleEndian.PutUint32(out[0:4], swapLast^state)
	binary.LittleEndian.PutUint32(out[4:8], swapAcc^acc)
	return out
}

func computeEdgeSecMSGECV2(unixSecs float64) string {
	ticks := unixSecs + 11644473600
	ticks -= math.Mod(ticks, 300)
	ticks *= 1e7
	strToHash := []byte(fmt.Sprintf("%.0f%s", ticks, edgeTrustedClientToken))
	digest := gecSha256Digest(strToHash)
	cs64 := gecCs64Digest(strToHash, digest)
	return strings.ToUpper(hex.EncodeToString(cs64[:])) + "-" + strings.ToUpper(hex.EncodeToString(digest[:]))
}

func currentEdgeUnixSecs() float64 {
	edgeClockSkewMu.RLock()
	skew := edgeClockSkewSecs
	edgeClockSkewMu.RUnlock()
	return float64(time.Now().UTC().UnixNano())/1e9 + skew
}

func adjustEdgeClockSkewFromHeader(resp *http.Response) bool {
	if resp == nil {
		return false
	}
	dateHdr := strings.TrimSpace(resp.Header.Get("Date"))
	if dateHdr == "" {
		return false
	}
	srvTime, err := http.ParseTime(dateHdr)
	if err != nil {
		return false
	}
	nowSecs := float64(time.Now().UTC().UnixNano()) / 1e9
	srvSecs := float64(srvTime.UTC().UnixNano()) / 1e9
	edgeClockSkewMu.Lock()
	edgeClockSkewSecs = srvSecs - nowSecs
	edgeClockSkewMu.Unlock()
	return true
}

func escapeSSMLText(s string) string {
	repl := strings.NewReplacer(
		"&", "&amp;",
		"<", "&lt;",
		">", "&gt;",
		"\"", "&quot;",
		"'", "&apos;",
	)
	return repl.Replace(s)
}

func dialEdgeWebSocket(ctx context.Context) (*websocket.Conn, error) {
	for attempt := 0; attempt < 2; attempt++ {
		connID := randomHexID()
		gec := computeEdgeSecMSGECV2(currentEdgeUnixSecs())
		wsURL := fmt.Sprintf(
			"wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=%s&Sec-MS-GEC=%s&Sec-MS-GEC-Version=%s&ConnectionId=%s",
			edgeTrustedClientToken,
			gec,
			edgeSecMSGECVersion,
			connID,
		)

		hdr := http.Header{}
		hdr.Set("Origin", "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold")
		hdr.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0")
		hdr.Set("Accept-Language", "en-US,en;q=0.9")
		hdr.Set("Pragma", "no-cache")
		hdr.Set("Cache-Control", "no-cache")
		hdr.Set("Cookie", "muid="+strings.ToUpper(randomHexID())+";")

		conn, resp, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
			HTTPClient: edgeWSHTTPClient,
			HTTPHeader: hdr,
		})
		if err == nil {
			return conn, nil
		}
		if attempt == 0 && resp != nil && resp.StatusCode == http.StatusForbidden && adjustEdgeClockSkewFromHeader(resp) {
			continue
		}
		return nil, err
	}
	return nil, errors.New("edge TTS handshake failed")
}

func writeEdgeSpeechConfig(ctx context.Context, conn *websocket.Conn) error {
	ts := time.Now().UTC().Format("Mon Jan 02 2006 15:04:05 GMT+0000 (Coordinated Universal Time)")
	cfgMsg := "X-Timestamp:" + ts + "\r\n" +
		"Content-Type:application/json; charset=utf-8\r\n" +
		"Path:speech.config\r\n\r\n" +
		`{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}`
	return conn.Write(ctx, websocket.MessageText, []byte(cfgMsg))
}

func prewarmEdgeTTSSocketAsync() {
	warmEdgeMu.Lock()
	if warmEdgeDialing || (warmEdgeConn != nil && time.Now().Before(warmEdgeExpires)) {
		warmEdgeMu.Unlock()
		return
	}
	stale := warmEdgeConn
	warmEdgeConn = nil
	warmEdgeDialing = true
	warmEdgeMu.Unlock()

	if stale != nil {
		_ = stale.CloseNow()
	}

	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 4500*time.Millisecond)
		defer cancel()
		// Only pre-dial the TLS + WebSocket handshake; do NOT send `Path:speech.config` yet,
		// otherwise Bing closes the half-started turn after ~10s while the LLM is running tools!
		conn, err := dialEdgeWebSocket(ctx)
		if err == nil {
			conn.SetReadLimit(4 << 20)
		}

		warmEdgeMu.Lock()
		warmEdgeDialing = false
		if err == nil && conn != nil {
			if warmEdgeConn != nil {
				_ = warmEdgeConn.CloseNow()
			}
			warmEdgeConn = conn
			warmEdgeExpires = time.Now().Add(3200 * time.Millisecond)
		}
		warmEdgeMu.Unlock()
	}()
}

func acquireWarmEdgeSocket() *websocket.Conn {
	warmEdgeMu.Lock()
	conn := warmEdgeConn
	exp := warmEdgeExpires
	warmEdgeConn = nil
	warmEdgeMu.Unlock()

	if conn != nil && time.Now().Before(exp) {
		return conn
	}
	if conn != nil {
		_ = conn.CloseNow()
	}
	return nil
}

func synthesizeOnEdgeConn(ctx context.Context, conn *websocket.Conn, text, voice string, alreadyConfigured bool) ([]byte, error) {
	defer func() { _ = conn.CloseNow() }()
	conn.SetReadLimit(4 << 20)

	if !alreadyConfigured {
		if err := writeEdgeSpeechConfig(ctx, conn); err != nil {
			return nil, err
		}
	}

	ts := time.Now().UTC().Format("Mon Jan 02 2006 15:04:05 GMT+0000 (Coordinated Universal Time)")
	reqID := randomHexID()
	ssml := fmt.Sprintf(
		"<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'><voice name='%s'><prosody pitch='+0Hz' rate='+6%%' volume='+0%%'>%s</prosody></voice></speak>",
		escapeSSMLText(voice),
		escapeSSMLText(text),
	)
	ssmlMsg := "X-RequestId:" + reqID + "\r\n" +
		"Content-Type:application/ssml+xml\r\n" +
		"X-Timestamp:" + ts + "\r\n" +
		"Path:ssml\r\n\r\n" + ssml
	if err := conn.Write(ctx, websocket.MessageText, []byte(ssmlMsg)); err != nil {
		return nil, err
	}

	var audioBuf bytes.Buffer
	gotTurnEnd := false
	for {
		msgType, data, rErr := conn.Read(ctx)
		if rErr != nil {
			if websocket.CloseStatus(rErr) == websocket.StatusNormalClosure && audioBuf.Len() > 64 {
				break
			}
			return nil, rErr
		}
		if msgType == websocket.MessageBinary {
			if len(data) < 2 {
				continue
			}
			hdrLen := int(binary.BigEndian.Uint16(data[:2]))
			if 2+hdrLen > len(data) {
				continue
			}
			hdrStr := string(data[2 : 2+hdrLen])
			if strings.Contains(hdrStr, "Path:audio") {
				_, _ = audioBuf.Write(data[2+hdrLen:])
			}
		} else if msgType == websocket.MessageText {
			if strings.Contains(string(data), "Path:turn.end") {
				gotTurnEnd = true
				break
			}
		}
	}

	if !gotTurnEnd && audioBuf.Len() < 64 {
		return nil, errors.New("empty neural TTS audio stream")
	}
	_ = conn.Close(websocket.StatusNormalClosure, "")
	return audioBuf.Bytes(), nil
}

func synthesizeEdgeWebSocketMP3(ctx context.Context, text, voice string) ([]byte, error) {
	// 1. Fast path: try pre-warmed TLS+WebSocket connection with a tight sub-context
	// so an idle socket never stalls synthesis before falling through to TLS-resumed fresh dial.
	if warm := acquireWarmEdgeSocket(); warm != nil {
		prewarmEdgeTTSSocketAsync()
		warmCtx, warmCancel := context.WithTimeout(ctx, 1800*time.Millisecond)
		mp3, err := synthesizeOnEdgeConn(warmCtx, warm, text, voice, false)
		warmCancel()
		if err == nil {
			return mp3, nil
		}
	}

	// 2. Fresh HTTP/1.1 TLS-resumed socket path (bounded to 4s so offline/blocked networks fail over rapidly).
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	dialCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	conn, err := dialEdgeWebSocket(dialCtx)
	if err != nil {
		return nil, err
	}
	prewarmEdgeTTSSocketAsync()
	return synthesizeOnEdgeConn(dialCtx, conn, text, voice, false)
}

func synthesizeLocalEdgeCLIMP3(ctx context.Context, text, voice string) ([]byte, error) {
	binPath, err := exec.LookPath("edge-tts")
	var baseArgs []string
	if err != nil {
		if home, hErr := os.UserHomeDir(); hErr == nil {
			cand := filepath.Join(home, ".local", "bin", "edge-tts")
			if st, sErr := os.Stat(cand); sErr == nil && !st.IsDir() {
				binPath = cand
			} else if uvxCand := filepath.Join(home, ".local", "bin", "uvx"); func() bool {
				st2, sErr2 := os.Stat(uvxCand)
				return sErr2 == nil && !st2.IsDir()
			}() {
				binPath = uvxCand
				baseArgs = []string{"edge-tts"}
			}
		}
		if binPath == "" {
			if uvxPath, uErr := exec.LookPath("uvx"); uErr == nil {
				binPath = uvxPath
				baseArgs = []string{"edge-tts"}
			}
		}
	}
	if binPath == "" {
		return nil, errors.New("edge-tts binary not installed")
	}

	tmpDir, err := os.MkdirTemp("", "slaprf-aitts-*")
	if err != nil {
		return nil, err
	}
	defer func() { _ = os.RemoveAll(tmpDir) }()

	outMP3 := filepath.Join(tmpDir, "reply.mp3")
	args := append(baseArgs, "--voice", voice, "--rate", "+6%", "--text", text, "--write-media", outMP3)
	cCtx, cancel := context.WithTimeout(ctx, 7*time.Second)
	defer cancel()
	cmd := exec.CommandContext(cCtx, binPath, args...)
	if out, cErr := cmd.CombinedOutput(); cErr != nil {
		return nil, fmt.Errorf("edge-tts: %w (%s)", cErr, strings.TrimSpace(string(out)))
	}
	data, err := os.ReadFile(outMP3)
	if err != nil || len(data) < 64 {
		return nil, errors.New("empty edge-tts output")
	}
	return data, nil
}

func synthesizeConversationalNeuralMP3(ctx context.Context, text, voice string) ([]byte, error) {
	if strings.TrimSpace(voice) == "" {
		voice = defaultConversationalVoice
	}
	key := voice + "|" + text
	if cached := lookupAITTSCache(key); len(cached) > 0 {
		return cached, nil
	}

	mp3, err := synthesizeEdgeWebSocketMP3(ctx, text, voice)
	if err != nil {
		if fallback, fErr := synthesizeLocalEdgeCLIMP3(ctx, text, voice); fErr == nil {
			mp3 = fallback
			err = nil
		}
	}
	if err != nil {
		return nil, err
	}
	storeAITTSCache(key, mp3)
	return mp3, nil
}

func (s *Server) handleAITTS(w http.ResponseWriter, r *http.Request) {
	if !s.isAllowedOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	var req struct {
		Text  string `json:"text"`
		Voice string `json:"voice,omitempty"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&req); err != nil {
		writeJSONNoStore(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON body"})
		return
	}
	clean := strings.TrimSpace(req.Text)
	if clean == "" {
		writeJSONNoStore(w, http.StatusBadRequest, map[string]any{"error": "text is required"})
		return
	}
	if len(clean) > 600 {
		clean = clean[:600]
	}

	mp3, err := SynthesizeConversationalTTSFunc(r.Context(), clean, strings.TrimSpace(req.Voice))
	if err != nil {
		if s.appLog != nil {
			s.appLog.Warnf("[AI][TTS] Conversational neural TTS failed (len=%d): %v", len(clean), err)
		}
		writeJSONNoStore(w, http.StatusServiceUnavailable, map[string]any{
			"error": fmt.Sprintf("conversational TTS unavailable: %v", err),
		})
		return
	}

	w.Header().Set("Content-Type", "audio/mpeg")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(mp3)
}

func (s *Server) handleAITTSPrewarm(w http.ResponseWriter, r *http.Request) {
	if !s.isAllowedOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	if s.aiMgr != nil && s.aiMgr.snapshot(false).Config.SpeakReplies {
		prewarmEdgeTTSSocketAsync()
	}
	writeJSONNoStore(w, http.StatusOK, map[string]any{"ok": true})
}
