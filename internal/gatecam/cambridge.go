package gatecam

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"os"
	"os/exec"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// DefaultCamBridgePort is the TCP HTTP + UDP LAN discovery port for `slaprf-cam-bridge`.
	DefaultCamBridgePort = 5485

	camBridgeBurstMagic = "GCB1"
)

// CamBridgeDevice describes a `slaprf-cam-bridge` node discovered on the LAN via UDP `:5485`.
type CamBridgeDevice struct {
	Type          string `json:"t"`
	Version       int    `json:"ver"`
	Hostname      string `json:"hostname"`
	Host          string `json:"host"`
	Port          int    `json:"port"`
	Endpoint      string `json:"endpoint"`
	DeviceName    string `json:"deviceName"`
	DevicePath    string `json:"devicePath,omitempty"`
	GlobalShutter bool   `json:"globalShutter"`
	Active        bool   `json:"active"`
	ActualFPS     int    `json:"actualFps"`
	CaptureWidth  int    `json:"captureWidth,omitempty"`
	CaptureHeight int    `json:"captureHeight,omitempty"`
	SupportedFPS  []int  `json:"supportedFps,omitempty"`
}

// CamBridgeServer exposes a local `CameraProvider` (typically `V4L2CameraProvider` on a Beelink/SBC
// at the start gate) over `TCP :5485` (clock sync, live preview, config, and burst extraction) plus
// `UDP :5485` (`DISCOVER?`) for zero-config LAN and direct-Ethernet discovery.
type CamBridgeServer struct {
	cam      CameraProvider
	hostname string
	tcpPort  int

	mu             sync.Mutex
	lastActivityAt time.Time
	manualIdle     bool
	extractMu      sync.Mutex

	udpConn  *net.UDPConn
	stopCh   chan struct{}
	stopOnce sync.Once
}

// NewCamBridgeServer creates a network camera bridge wrapping `cam`.
func NewCamBridgeServer(cam CameraProvider, tcpPort int) *CamBridgeServer {
	if tcpPort <= 0 {
		tcpPort = DefaultCamBridgePort
	}
	host, _ := os.Hostname()
	if host == "" {
		host = "gatecam-bridge"
	}
	s := &CamBridgeServer{
		cam:            cam,
		hostname:       host,
		tcpPort:        tcpPort,
		lastActivityAt: time.Now(),
		stopCh:         make(chan struct{}),
	}
	return s
}

// StartUDPResponder binds `0.0.0.0:<udpPort>` to answer `DISCOVER?` broadcast/unicast probes.
func (s *CamBridgeServer) StartUDPResponder(udpPort int) error {
	if udpPort <= 0 {
		udpPort = s.tcpPort
	}
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4zero, Port: udpPort})
	if err != nil {
		return err
	}
	s.udpConn = conn
	go s.udpLoop(conn)
	return nil
}

func (s *CamBridgeServer) Close() {
	s.stopOnce.Do(func() {
		close(s.stopCh)
		if s.udpConn != nil {
			_ = s.udpConn.Close()
		}
		if lc, ok := s.cam.(interface{ SetStreaming(bool) }); ok {
			lc.SetStreaming(false)
		}
	})
}

func (s *CamBridgeServer) touchActivity() {
	s.mu.Lock()
	wasManualIdle := s.manualIdle
	s.lastActivityAt = time.Now()
	s.mu.Unlock()
	if !wasManualIdle {
		if lc, ok := s.cam.(interface{ SetStreaming(bool) }); ok {
			lc.SetStreaming(true)
		}
	}
}

// StartIdleWatchdog automatically pauses the underlying USB V4L2 camera after `idleTimeout`
// with zero client polls so the camera cools down when SlapRF closes or disables GateCam.
func (s *CamBridgeServer) StartIdleWatchdog(idleTimeout time.Duration) {
	if idleTimeout <= 0 {
		idleTimeout = 45 * time.Second
	}
	go func() {
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-s.stopCh:
				return
			case <-ticker.C:
				s.mu.Lock()
				idle := time.Since(s.lastActivityAt) > idleTimeout
				s.mu.Unlock()
				if idle {
					if lc, ok := s.cam.(interface{ SetStreaming(bool) }); ok {
						lc.SetStreaming(false)
					}
				}
			}
		}
	}()
}

func (s *CamBridgeServer) buildDiscoveryPayload() CamBridgeDevice {
	st := s.cam.Status()
	devName := st.DeviceName
	if devName == "" {
		if devs := DiscoverV4L2Devices(); len(devs) > 0 {
			devName = devs[0].Card
		}
	}
	sup := st.SupportedFPS
	if len(sup) == 0 {
		if devs := DiscoverV4L2Devices(); len(devs) > 0 {
			sup = devs[0].SupportedFPS
		}
	}
	return CamBridgeDevice{
		Type:          "cambridge",
		Version:       1,
		Hostname:      s.hostname,
		Port:          s.tcpPort,
		DeviceName:    devName,
		DevicePath:    st.DevicePath,
		GlobalShutter: st.GlobalShutter,
		Active:        st.Active,
		ActualFPS:     int(math.Round(st.ActualFPS)),
		CaptureWidth:  st.CaptureWidth,
		CaptureHeight: st.CaptureHeight,
		SupportedFPS:  sup,
	}
}

func (s *CamBridgeServer) udpLoop(conn *net.UDPConn) {
	buf := make([]byte, 1024)
	for {
		n, addr, err := conn.ReadFromUDP(buf)
		if err != nil {
			select {
			case <-s.stopCh:
				return
			default:
				continue
			}
		}
		cmd := strings.ToUpper(strings.TrimSpace(string(buf[:n])))
		if cmd == "DISCOVER?" || cmd == "SLAPRF_CAMBRIDGE?" || cmd == "STATUS?" {
			b, err := json.Marshal(s.buildDiscoveryPayload())
			if err == nil {
				_, _ = conn.WriteToUDP(b, addr)
			}
		}
	}
}

// Handler returns the HTTP mux serving `/v1/cambridge/*`.
func (s *CamBridgeServer) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/cambridge/discover", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, s.buildDiscoveryPayload())
	})
	mux.HandleFunc("GET /v1/cambridge/clock", func(w http.ResponseWriter, _ *http.Request) {
		s.touchActivity()
		writeJSON(w, http.StatusOK, map[string]int64{
			"sensorClockNs": s.cam.CurrentSensorClockNs(),
		})
	})
	mux.HandleFunc("GET /v1/cambridge/status", func(w http.ResponseWriter, _ *http.Request) {
		s.touchActivity()
		st := s.cam.Status()
		writeJSON(w, http.StatusOK, map[string]any{
			"hostname":      s.hostname,
			"sensorClockNs": s.cam.CurrentSensorClockNs(),
			"status":        st,
		})
	})
	mux.HandleFunc("PUT /v1/cambridge/active", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Active bool `json:"active"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 1024)).Decode(&body); err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		s.mu.Lock()
		s.manualIdle = !body.Active
		if body.Active {
			s.lastActivityAt = time.Now()
		}
		s.mu.Unlock()
		if lc, ok := s.cam.(interface{ SetStreaming(bool) }); ok {
			lc.SetStreaming(body.Active)
		}
		writeJSON(w, http.StatusOK, s.cam.Status())
	})
	mux.HandleFunc("PUT /v1/cambridge/config", func(w http.ResponseWriter, r *http.Request) {
		var cfg CameraConfig
		if err := json.NewDecoder(io.LimitReader(r.Body, 8192)).Decode(&cfg); err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		s.mu.Lock()
		s.manualIdle = false
		s.lastActivityAt = time.Now()
		s.mu.Unlock()
		if lc, ok := s.cam.(interface{ SetStreaming(bool) }); ok {
			lc.SetStreaming(true)
		}
		st, err := s.cam.Configure(cfg)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, st)
	})
	mux.HandleFunc("GET /v1/cambridge/preview.jpg", func(w http.ResponseWriter, _ *http.Request) {
		s.touchActivity()
		jpg, tsNs, err := s.cam.LatestPreviewJPEG()
		if err != nil || len(jpg) == 0 {
			http.Error(w, "preview unavailable", http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "image/jpeg")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Sensor-Timestamp-Ns", strconv.FormatInt(tsNs, 10))
		_, _ = w.Write(jpg)
	})
	mux.HandleFunc("POST /v1/cambridge/extract", func(w http.ResponseWriter, r *http.Request) {
		s.touchActivity()
		var req LookbackRequest
		if err := json.NewDecoder(io.LimitReader(r.Body, 32768)).Decode(&req); err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		s.extractMu.Lock()
		frames, err := s.cam.ExtractAndAnalyzeBurst(req)
		s.extractMu.Unlock()
		if err != nil {
			writeErr(w, http.StatusUnprocessableEntity, err.Error())
			return
		}
		bin, err := encodeBurstBinary(frames)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		w.Header().Set("Content-Type", "application/x-slaprf-burst")
		w.Header().Set("Content-Length", strconv.Itoa(len(bin)))
		_, _ = w.Write(bin)
	})
	return withCORS(mux)
}

func encodeBurstBinary(frames []FrameObservation) ([]byte, error) {
	metaBytes, err := json.Marshal(frames)
	if err != nil {
		return nil, err
	}
	total := 8 + len(metaBytes)
	for i := range frames {
		total += 8 + len(frames[i].JPEG) + len(frames[i].MaskJPEG)
	}
	buf := bytes.NewBuffer(make([]byte, 0, total))
	buf.WriteString(camBridgeBurstMagic)
	var len4 [4]byte
	binary.LittleEndian.PutUint32(len4[:], uint32(len(metaBytes)))
	buf.Write(len4[:])
	buf.Write(metaBytes)
	for i := range frames {
		binary.LittleEndian.PutUint32(len4[:], uint32(len(frames[i].JPEG)))
		buf.Write(len4[:])
		buf.Write(frames[i].JPEG)
		binary.LittleEndian.PutUint32(len4[:], uint32(len(frames[i].MaskJPEG)))
		buf.Write(len4[:])
		buf.Write(frames[i].MaskJPEG)
	}
	return buf.Bytes(), nil
}

func decodeBurstBinary(data []byte) ([]FrameObservation, error) {
	if len(data) < 8 || string(data[:4]) != camBridgeBurstMagic {
		return nil, errors.New("invalid cambridge burst frame magic")
	}
	metaLen := int(binary.LittleEndian.Uint32(data[4:8]))
	pos := 8
	if metaLen < 0 || pos+metaLen > len(data) {
		return nil, errors.New("truncated cambridge burst metadata")
	}
	var frames []FrameObservation
	if err := json.Unmarshal(data[pos:pos+metaLen], &frames); err != nil {
		return nil, err
	}
	pos += metaLen
	for i := range frames {
		if pos+4 > len(data) {
			return nil, errors.New("truncated cambridge JPEG length")
		}
		jLen := int(binary.LittleEndian.Uint32(data[pos : pos+4]))
		pos += 4
		if jLen < 0 || pos+jLen > len(data) {
			return nil, errors.New("truncated cambridge JPEG payload")
		}
		if jLen > 0 {
			cp := make([]byte, jLen)
			copy(cp, data[pos:pos+jLen])
			frames[i].JPEG = cp
			pos += jLen
		}
		if pos+4 > len(data) {
			return nil, errors.New("truncated cambridge mask length")
		}
		mLen := int(binary.LittleEndian.Uint32(data[pos : pos+4]))
		pos += 4
		if mLen < 0 || pos+mLen > len(data) {
			return nil, errors.New("truncated cambridge mask payload")
		}
		if mLen > 0 {
			cp := make([]byte, mLen)
			copy(cp, data[pos:pos+mLen])
			frames[i].MaskJPEG = cp
			pos += mLen
		}
	}
	return frames, nil
}

// DiscoverCamBridges broadcasts `DISCOVER?` on UDP `:5485` (plus local ARP neighbors for
// link-local direct Ethernet cables or broadcast-filtered Wi-Fi) and returns discovered bridges.
func DiscoverCamBridges(ctx context.Context, port int) []CamBridgeDevice {
	if port <= 0 {
		port = DefaultCamBridgePort
	}
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4zero, Port: 0})
	if err != nil {
		return nil
	}
	defer conn.Close()

	targets := collectCamBridgeTargets(port)
	payload := []byte("DISCOVER?\n")
	byEndpoint := make(map[string]CamBridgeDevice)
	rttByEndpoint := make(map[string]time.Duration)

	collectReplies := func(waveStart time.Time, wait time.Duration) {
		dl := time.Now().Add(wait)
		if ctxDl, ok := ctx.Deadline(); ok && ctxDl.Before(dl) {
			dl = ctxDl
		}
		_ = conn.SetReadDeadline(dl)
		buf := make([]byte, 2048)
		for {
			n, src, rErr := conn.ReadFromUDP(buf)
			if rErr != nil {
				break
			}
			rtt := time.Since(waveStart)
			var dev CamBridgeDevice
			if json.Unmarshal(buf[:n], &dev) != nil || dev.Type != "cambridge" {
				continue
			}
			host := src.IP.String()
			p := dev.Port
			if p <= 0 {
				p = port
			}
			ep := net.JoinHostPort(host, strconv.Itoa(p))
			dev.Host = host
			dev.Port = p
			dev.Endpoint = ep
			byEndpoint[ep] = dev
			if prev, ok := rttByEndpoint[ep]; !ok || rtt < prev {
				rttByEndpoint[ep] = rtt
			}
		}
	}

	// Wave 1: Fast broadcast + known ARP neighbors, reading immediately so sub-ms Gigabit Ethernet wins RTT over Wi-Fi
	for wave := 0; wave < 2; wave++ {
		waveStart := time.Now()
		for _, dst := range targets {
			_, _ = conn.WriteToUDP(payload, &dst)
		}
		wait := 45 * time.Millisecond
		if wave == 1 {
			wait = 95 * time.Millisecond
		}
		collectReplies(waveStart, wait)
	}

	// Wave 2: Fallback paced /24 unicast sweep when Wi-Fi AP blocks broadcast or ARP cache is cold (e.g. macOS wake)
	if len(byEndpoint) == 0 && ctx.Err() == nil {
		waveStart := time.Now()
		unicast := collectSubnetUnicastTargets(port)
		for i, dst := range unicast {
			_, _ = conn.WriteToUDP(payload, &dst)
			if (i+1)%32 == 0 {
				time.Sleep(3 * time.Millisecond)
			}
		}
		collectReplies(waveStart, 180*time.Millisecond)
	}

	out := make([]CamBridgeDevice, 0, len(byEndpoint))
	for _, d := range byEndpoint {
		out = append(out, d)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Active != out[j].Active {
			return out[i].Active
		}
		ri := rttByEndpoint[out[i].Endpoint]
		rj := rttByEndpoint[out[j].Endpoint]
		if ri != rj {
			return ri < rj
		}
		return out[i].Endpoint < out[j].Endpoint
	})
	return out
}

func collectCamBridgeTargets(port int) []net.UDPAddr {
	seen := make(map[string]struct{})
	var out []net.UDPAddr
	add := func(ip net.IP) {
		ip4 := ip.To4()
		if ip4 == nil {
			return
		}
		s := ip4.String()
		if _, ok := seen[s]; ok {
			return
		}
		seen[s] = struct{}{}
		out = append(out, net.UDPAddr{IP: append(net.IP(nil), ip4...), Port: port})
	}

	add(net.IPv4bcast)
	add(net.IPv4(127, 0, 0, 1))

	ifaces, _ := net.Interfaces()
	for _, ifi := range ifaces {
		if ifi.Flags&net.FlagUp == 0 {
			continue
		}
		addrs, _ := ifi.Addrs()
		for _, a := range addrs {
			ipNet, ok := a.(*net.IPNet)
			if !ok {
				continue
			}
			ip4 := ipNet.IP.To4()
			mask := ipNet.Mask
			if ip4 == nil || len(mask) != 4 {
				continue
			}
			bcast := net.IPv4(
				ip4[0]|^mask[0],
				ip4[1]|^mask[1],
				ip4[2]|^mask[2],
				ip4[3]|^mask[3],
			)
			add(bcast)
		}
	}

	// Include known ARP unicast neighbors (Linux /proc/net/arp or macOS/Windows `arp -an`)
	// so Link-Local AutoIP (`169.254.x.x`) direct Ethernet cables and broadcast-isolated Wi-Fi APs work immediately.
	if arpData, err := os.ReadFile("/proc/net/arp"); err == nil {
		for idx, line := range strings.Split(string(arpData), "\n") {
			if idx == 0 {
				continue
			}
			fields := strings.Fields(line)
			if len(fields) >= 4 && fields[2] != "0x0" {
				if ip := net.ParseIP(fields[0]); ip != nil {
					add(ip)
				}
			}
		}
	} else if runtime.GOOS == "darwin" || runtime.GOOS == "windows" {
		arpCtx, cancel := context.WithTimeout(context.Background(), 90*time.Millisecond)
		raw, aErr := exec.CommandContext(arpCtx, "arp", "-an").Output()
		cancel()
		if aErr == nil {
			for _, line := range strings.Split(string(raw), "\n") {
				if lIdx := strings.IndexByte(line, '('); lIdx >= 0 {
					if rIdx := strings.IndexByte(line[lIdx+1:], ')'); rIdx > 0 {
						if ip := net.ParseIP(line[lIdx+1 : lIdx+1+rIdx]); ip != nil {
							add(ip)
						}
					}
				}
			}
		}
	}

	return out
}

func collectSubnetUnicastTargets(port int) []net.UDPAddr {
	var out []net.UDPAddr
	seen := make(map[string]struct{})
	ifaces, _ := net.Interfaces()
	for _, ifi := range ifaces {
		if ifi.Flags&net.FlagUp == 0 || ifi.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, _ := ifi.Addrs()
		for _, a := range addrs {
			ipNet, ok := a.(*net.IPNet)
			if !ok {
				continue
			}
			ip4 := ipNet.IP.To4()
			if ip4 == nil || ip4.IsLinkLocalUnicast() || ip4[0] == 100 {
				continue
			}
			ones, bits := ipNet.Mask.Size()
			if bits != 32 || ones < 22 {
				continue
			}
			for host := 1; host <= 254; host++ {
				if byte(host) == ip4[3] {
					continue
				}
				cand := net.IPv4(ip4[0], ip4[1], ip4[2], byte(host))
				s := cand.String()
				if _, dup := seen[s]; dup {
					continue
				}
				seen[s] = struct{}{}
				out = append(out, net.UDPAddr{IP: cand, Port: port})
			}
		}
	}
	return out
}

type clockSyncSample struct {
	rttNs    int64
	offsetNs int64 // remoteSensorClockNs - localMonoNs
	at       time.Time
}

// BridgeCameraProvider implements `CameraProvider` against a remote `slaprf-cam-bridge` (`:5485`)
// over Ethernet or Wi-Fi, maintaining a continuous Cristian min-RTT clock lock (`< 0.3 ms` on GbE).
type BridgeCameraProvider struct {
	bootTime   time.Time
	httpClient *http.Client
	extractCli *http.Client

	mu             sync.RWMutex
	cfg            CameraConfig
	streaming      bool
	endpoint       string
	remoteHost     string
	remoteStatus   CameraStatus
	clockLocked    bool
	offsetNs       int64 // remoteSensorNs - localMonoNs
	minRTTNs       int64
	samples        []clockSyncSample
	lastStatusPoll time.Time
	lastPreview    []byte
	lastPrevTs     int64
	lastPrevAt     time.Time
	failCount      int

	wakeCh   chan struct{}
	stopCh   chan struct{}
	stopOnce sync.Once
}

// NewBridgeCameraProvider creates a network camera bridge client.
func NewBridgeCameraProvider(initialCfg CameraConfig, startStreaming bool) *BridgeCameraProvider {
	p := &BridgeCameraProvider{
		bootTime: time.Now(),
		httpClient: &http.Client{
			Timeout: 2500 * time.Millisecond,
		},
		extractCli: &http.Client{
			Timeout: 12 * time.Second,
		},
		cfg:       initialCfg,
		streaming: startStreaming,
		endpoint:  normalizeBridgeEndpoint(initialCfg.BridgeEndpoint),
		wakeCh:    make(chan struct{}, 1),
		stopCh:    make(chan struct{}),
	}
	go p.syncLoop()
	return p
}

func normalizeBridgeEndpoint(raw string) string {
	s := strings.TrimSpace(raw)
	s = strings.TrimPrefix(s, "http://")
	s = strings.TrimPrefix(s, "https://")
	s = strings.TrimRight(s, "/")
	if s == "" {
		return ""
	}
	if _, _, err := net.SplitHostPort(s); err != nil {
		return net.JoinHostPort(s, strconv.Itoa(DefaultCamBridgePort))
	}
	return s
}

func (p *BridgeCameraProvider) localMonoNs() int64 {
	return time.Since(p.bootTime).Nanoseconds()
}

func (p *BridgeCameraProvider) Close() {
	p.stopOnce.Do(func() {
		close(p.stopCh)
	})
}

func (p *BridgeCameraProvider) SetStreaming(active bool) {
	p.mu.Lock()
	changed := p.streaming != active
	p.streaming = active
	if !active {
		p.lastPreview = nil
		p.lastPrevTs = 0
		p.lastPrevAt = time.Time{}
	}
	ep := p.endpoint
	p.mu.Unlock()

	if !active && ep != "" {
		go p.sendRemoteActive(ep, false)
	}
	if changed {
		select {
		case p.wakeCh <- struct{}{}:
		default:
		}
	}
}

func (p *BridgeCameraProvider) CurrentSensorClockNs() int64 {
	local := p.localMonoNs()
	p.mu.RLock()
	locked := p.clockLocked
	off := p.offsetNs
	p.mu.RUnlock()
	if locked {
		return local + off
	}
	return local
}

func (p *BridgeCameraProvider) Status() CameraStatus {
	p.mu.RLock()
	st := p.remoteStatus
	ep := p.endpoint
	host := p.remoteHost
	locked := p.clockLocked
	rttNs := p.minRTTNs
	streaming := p.streaming
	p.mu.RUnlock()

	st.SourceMode = "network"
	st.Simulated = false
	if ep != "" {
		st.DevicePath = ep
	}
	if host != "" && st.DeviceName != "" && !strings.Contains(st.DeviceName, host) {
		st.DeviceName = host + " · " + st.DeviceName
	} else if st.DeviceName == "" && host != "" {
		st.DeviceName = host
	}
	if locked {
		st.BridgeRTTMs = round2(float64(rttNs) / 1e6)
	}
	if st.Active && streaming && locked {
		// Advance NewestSensorNs smoothly between status polls so post-RF wait sees live progress
		estNow := p.CurrentSensorClockNs() - 6_000_000
		if estNow > st.NewestSensorNs {
			st.NewestSensorNs = estNow
		}
	}
	if st.FrameWidth <= 0 {
		st.FrameWidth = 640
		st.FrameHeight = 360
	}
	if len(st.SupportedFPS) == 0 {
		st.SupportedFPS = []int{60, 120, 200}
	}
	return st
}

func (p *BridgeCameraProvider) Configure(cfg CameraConfig) (CameraStatus, error) {
	ep := normalizeBridgeEndpoint(cfg.BridgeEndpoint)
	p.mu.Lock()
	if ep != "" && ep != p.endpoint {
		p.endpoint = ep
		p.clockLocked = false
		p.samples = nil
		p.lastPreview = nil
		p.lastPrevTs = 0
		p.lastPrevAt = time.Time{}
	} else if ep == "" && cfg.BridgeEndpoint == "" {
		// Keep discovered endpoint if empty, or rediscover if none
		ep = p.endpoint
	}
	p.cfg = cfg
	streaming := p.streaming
	p.mu.Unlock()

	if ep == "" {
		ep = p.discoverFirstEndpoint()
	}
	if ep == "" {
		st := p.Status()
		st.Active = false
		st.LastError = "no network camera bridge (:5485) found on LAN"
		return st, nil
	}

	if streaming {
		b, _ := json.Marshal(cfg)
		req, err := http.NewRequest(http.MethodPut, "http://"+ep+"/v1/cambridge/config", bytes.NewReader(b))
		if err == nil {
			req.Header.Set("Content-Type", "application/json")
			if resp, rErr := p.httpClient.Do(req); rErr == nil {
				defer resp.Body.Close()
				if resp.StatusCode == http.StatusOK {
					var remoteSt CameraStatus
					if json.NewDecoder(resp.Body).Decode(&remoteSt) == nil {
						p.mu.Lock()
						p.remoteStatus = remoteSt
						p.mu.Unlock()
					}
				}
			}
		}
		p.probeClockAndStatus(ep)
	}
	return p.Status(), nil
}

func (p *BridgeCameraProvider) TriggerFocusLock(_, _ float64) error {
	return nil
}

func (p *BridgeCameraProvider) LatestPreviewJPEG() ([]byte, int64, error) {
	p.mu.RLock()
	ep := p.endpoint
	streaming := p.streaming
	remoteActive := p.remoteStatus.Active
	lastPrevAt := p.lastPrevAt
	var cached []byte
	if streaming && remoteActive && len(p.lastPreview) > 0 && !lastPrevAt.IsZero() && time.Since(lastPrevAt) <= 1800*time.Millisecond {
		cached = append([]byte(nil), p.lastPreview...)
	}
	cachedTs := p.lastPrevTs
	p.mu.RUnlock()
	if ep == "" {
		if len(cached) > 0 {
			return cached, cachedTs, nil
		}
		return nil, 0, errors.New("no network camera bridge connected")
	}
	resp, err := p.httpClient.Get("http://" + ep + "/v1/cambridge/preview.jpg")
	if err != nil {
		if len(cached) > 0 {
			return cached, cachedTs, nil
		}
		return nil, 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		if len(cached) > 0 {
			return cached, cachedTs, nil
		}
		return nil, 0, fmt.Errorf("bridge preview HTTP %d", resp.StatusCode)
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		if len(cached) > 0 {
			return cached, cachedTs, nil
		}
		return nil, 0, err
	}
	tsNs, _ := strconv.ParseInt(resp.Header.Get("X-Sensor-Timestamp-Ns"), 10, 64)
	if tsNs <= 0 {
		tsNs = p.CurrentSensorClockNs()
	}
	if len(b) > 64 {
		p.mu.Lock()
		p.lastPreview = append(p.lastPreview[:0], b...)
		p.lastPrevTs = tsNs
		p.lastPrevAt = time.Now()
		p.mu.Unlock()
	}
	return b, tsNs, nil
}

func (p *BridgeCameraProvider) ExtractAndAnalyzeBurst(req LookbackRequest) ([]FrameObservation, error) {
	p.mu.RLock()
	ep := p.endpoint
	p.mu.RUnlock()
	if ep == "" {
		return nil, errors.New("no network camera bridge connected")
	}
	body, err := json.Marshal(req)
	if err != nil {
		return nil, err
	}
	httpReq, err := http.NewRequest(http.MethodPost, "http://"+ep+"/v1/cambridge/extract", bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	resp, err := p.extractCli.Do(httpReq)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 96<<20))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("bridge extract HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	return decodeBurstBinary(raw)
}

func (p *BridgeCameraProvider) sendRemoteActive(ep string, active bool) {
	b, _ := json.Marshal(map[string]bool{"active": active})
	req, err := http.NewRequest(http.MethodPut, "http://"+ep+"/v1/cambridge/active", bytes.NewReader(b))
	if err != nil {
		return
	}
	req.Header.Set("Content-Type", "application/json")
	if resp, err := p.httpClient.Do(req); err == nil {
		_ = resp.Body.Close()
	}
}

func (p *BridgeCameraProvider) discoverFirstEndpoint() string {
	ctx, cancel := context.WithTimeout(context.Background(), 550*time.Millisecond)
	defer cancel()
	devs := DiscoverCamBridges(ctx, DefaultCamBridgePort)
	if len(devs) == 0 {
		return ""
	}
	p.mu.Lock()
	if p.endpoint == "" {
		p.endpoint = devs[0].Endpoint
		p.remoteHost = devs[0].Hostname
	}
	ep := p.endpoint
	p.mu.Unlock()
	return ep
}

func (p *BridgeCameraProvider) syncLoop() {
	for {
		select {
		case <-p.stopCh:
			return
		default:
		}

		p.mu.RLock()
		want := p.streaming
		ep := p.endpoint
		cfg := p.cfg
		p.mu.RUnlock()

		if !want {
			p.mu.Lock()
			p.remoteStatus.Active = false
			p.mu.Unlock()
			select {
			case <-p.stopCh:
				return
			case <-p.wakeCh:
				continue
			}
		}

		if ep == "" {
			ep = p.discoverFirstEndpoint()
			if ep == "" {
				p.mu.Lock()
				p.remoteStatus = CameraStatus{
					Active:     false,
					SourceMode: "network",
					LastError:  "searching LAN for camera bridge (:5485)...",
				}
				p.mu.Unlock()
				select {
				case <-p.stopCh:
					return
				case <-p.wakeCh:
				case <-time.After(2 * time.Second):
				}
				continue
			}
			// Push initial config when first discovered
			_, _ = p.Configure(cfg)
		}

		p.probeClockAndStatus(ep)

		select {
		case <-p.stopCh:
			return
		case <-p.wakeCh:
		case <-time.After(1500 * time.Millisecond):
		}
	}
}

func (p *BridgeCameraProvider) HasEndpoint() bool {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.endpoint != ""
}

func (p *BridgeCameraProvider) probeClockAndStatus(ep string) {
	// 1. Run up to 3 rapid Cristian min-RTT clock probes
	okProbe := 0
	for i := 0; i < 3; i++ {
		t0 := p.localMonoNs()
		resp, err := p.httpClient.Get("http://" + ep + "/v1/cambridge/clock")
		t1 := p.localMonoNs()
		if err != nil {
			continue
		}
		var payload struct {
			SensorClockNs int64 `json:"sensorClockNs"`
		}
		err = json.NewDecoder(resp.Body).Decode(&payload)
		_ = resp.Body.Close()
		if err != nil || payload.SensorClockNs <= 0 {
			continue
		}
		rtt := t1 - t0
		if rtt < 0 {
			continue
		}
		midLocal := t0 + rtt/2
		off := payload.SensorClockNs - midLocal
		p.recordClockSample(rtt, off)
		okProbe++
	}
	if okProbe == 0 {
		p.mu.Lock()
		p.failCount++
		if p.failCount >= 2 {
			p.lastPreview = nil
			p.lastPrevTs = 0
			p.lastPrevAt = time.Time{}
		}
		if p.failCount >= 3 {
			p.remoteStatus.Active = false
			p.remoteStatus.LastError = fmt.Sprintf("bridge %s unreachable", ep)
			if strings.TrimSpace(p.cfg.BridgeEndpoint) == "" {
				// Auto-discovered bridge moved subnets (e.g. home Wi-Fi -> direct field Ethernet); trigger immediate rediscovery.
				p.endpoint = ""
				p.clockLocked = false
				p.samples = nil
				p.failCount = 0
			}
		}
		p.mu.Unlock()
		return
	}

	// 2. Fetch remote CameraStatus
	resp, err := p.httpClient.Get("http://" + ep + "/v1/cambridge/status")
	if err != nil {
		return
	}
	defer resp.Body.Close()
	var stResp struct {
		Hostname string       `json:"hostname"`
		Status   CameraStatus `json:"status"`
	}
	if json.NewDecoder(resp.Body).Decode(&stResp) == nil {
		p.mu.Lock()
		p.failCount = 0
		if stResp.Hostname != "" {
			p.remoteHost = stResp.Hostname
		}
		if !stResp.Status.Active && stResp.Status.LastError != "" {
			p.lastPreview = nil
			p.lastPrevTs = 0
			p.lastPrevAt = time.Time{}
		}
		p.remoteStatus = stResp.Status
		p.lastStatusPoll = time.Now()
		p.mu.Unlock()
	}
}

func (p *BridgeCameraProvider) recordClockSample(rttNs, offsetNs int64) {
	now := time.Now()
	p.mu.Lock()
	defer p.mu.Unlock()

	cutoff := now.Add(-20 * time.Second)
	kept := p.samples[:0]
	for _, s := range p.samples {
		if s.at.After(cutoff) {
			kept = append(kept, s)
		}
	}
	kept = append(kept, clockSyncSample{rttNs: rttNs, offsetNs: offsetNs, at: now})
	if len(kept) > 24 {
		kept = kept[len(kept)-24:]
	}
	p.samples = kept

	best := kept[0]
	for _, s := range kept[1:] {
		if s.rttNs < best.rttNs {
			best = s
		}
	}
	p.offsetNs = best.offsetNs
	p.minRTTNs = best.rttNs
	p.clockLocked = true
}
