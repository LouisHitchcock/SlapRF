package fpvgate

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	// DiscoveryUDPPort is the FPVGate v1.9.1+ local subnet UDP discovery port.
	DiscoveryUDPPort = 39491
	// DiscoveryUDPPayload is the ASCII probe payload accepted by FPVGate v1.9.1+ on UDP port 39491.
	DiscoveryUDPPayload = "FPVGATE_DISCOVER_V1"
)

// DiscoveredDevice describes a reachable FPVGate S3 / C5MK AIO timer found via UDP 39491, USB-NCM, Gate AP, mDNS, or LAN.
type DiscoveredDevice struct {
	Host            string   `json:"host"`
	Port            int      `json:"port"`
	FirmwareVersion string   `json:"firmwareVersion,omitempty"`
	Board           string   `json:"board,omitempty"`
	Radio           int      `json:"radio,omitempty"`
	NodeCount       int      `json:"nodeCount,omitempty"`
	RawMax          int      `json:"rawMax,omitempty"`
	SchemaVersion   int      `json:"schemaVersion,omitempty"`
	UID             string   `json:"uid,omitempty"`
	GateID          string   `json:"gateId,omitempty"`
	GateName        string   `json:"gateName,omitempty"`
	BootID          int64    `json:"bootId,omitempty"`
	WSPath          string   `json:"wsPath,omitempty"`
	Capabilities    []string `json:"capabilities,omitempty"`
}

type udpDiscoverReply struct {
	UID       string   `json:"uid"`
	GateID    string   `json:"gateId"`
	TimerID   string   `json:"timerId"`
	GateName  string   `json:"gateName"`
	TimerName string   `json:"timerName"`
	Version   string   `json:"version"`
	Board     string   `json:"board"`
	NodesMax  int      `json:"nodesMax"`
	RawMax    int      `json:"rawMax"`
	BootID    v1BootID `json:"bootId"`
	HTTPPort  int      `json:"httpPort"`
	WSPath    string   `json:"wsPath"`
}

// ProbeInfo queries `GET /api/v1/info` (FPVGate v1.9.1+) with seamless fallback to
// `GET /api/rh/info` (FPVGate v1.9.0) and returns a DiscoveredDevice if it responds as an FPVGate timer.
func ProbeInfo(ctx context.Context, client *http.Client, host string, port int) (DiscoveredDevice, bool) {
	if port <= 0 {
		port = DefaultPort
	}
	baseURL := NormalizeBaseURL(fmt.Sprintf("%s:%d", host, port), port)
	if baseURL == "" {
		return DiscoveredDevice{}, false
	}

	// 1. Try FPVGate v1.9.1+ Timing API v1 (`GET /api/v1/info`) when `SLAPRF_FPVGATE_V1=1` is enabled.
	if ExperimentalV1Enabled() {
		if reqV1, err := http.NewRequestWithContext(ctx, http.MethodGet, baseURL+"/api/v1/info", nil); err == nil {
			if resp, err := client.Do(reqV1); err == nil {
				var v1 V1InfoResponse
				decErr := json.NewDecoder(io.LimitReader(resp.Body, 16384)).Decode(&v1)
				_ = resp.Body.Close()
				if resp.StatusCode == http.StatusOK && decErr == nil && (v1.SchemaVersion > 0 || v1.Version != "" || v1.Board != "" || len(v1.Slots) > 0) {
					radioID := v1.Radio.ID
					if radioID == 0 {
						if strings.EqualFold(v1.Radio.Type, "c5") || v1.Radio.RawMax == 1023 || v1.Radio.NodesMax > 1 {
							radioID = FPVGateRadioC5
						} else {
							radioID = 1
						}
					}
					nc := v1.Radio.NodesMax
					if nc <= 0 {
						nc = len(v1.Slots)
					}
					if nc <= 0 {
						if radioID == FPVGateRadioC5 {
							nc = 8
						} else {
							nc = 1
						}
					}
					wsPath := ""
					for _, capName := range v1.Capabilities {
						if strings.EqualFold(capName, "ws") {
							wsPath = "/api/v1/ws"
							break
						}
					}
					schemaVer := v1.SchemaVersion
					if schemaVer <= 0 {
						schemaVer = 1
					}
					return DiscoveredDevice{
						Host:            host,
						Port:            port,
						FirmwareVersion: strings.TrimSpace(v1.Version),
						Board:           strings.TrimSpace(v1.Board),
						Radio:           radioID,
						NodeCount:       nc,
						RawMax:          v1.Radio.RawMax,
						SchemaVersion:   schemaVer,
						UID:             strings.TrimSpace(v1.UID),
						GateID:          strings.TrimSpace(v1.GateID),
						GateName:        strings.TrimSpace(v1.GateName),
						BootID:          int64(v1.BootID),
						WSPath:          wsPath,
						Capabilities:    append([]string(nil), v1.Capabilities...),
					}, true
				}
			}
		}
	}

	// 2. Fall back to FPVGate v1.9.0 legacy `/api/rh/info`.
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, baseURL+"/api/rh/info", nil)
	if err != nil {
		return DiscoveredDevice{}, false
	}
	resp, err := client.Do(req)
	if err != nil {
		return DiscoveredDevice{}, false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return DiscoveredDevice{}, false
	}
	var info InfoResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, 8192)).Decode(&info); err != nil {
		return DiscoveredDevice{}, false
	}
	if info.Version == "" && info.Board == "" && len(info.Nodes) == 0 {
		return DiscoveredDevice{}, false
	}
	nc := len(info.Nodes)
	if nc <= 0 {
		if info.Radio == FPVGateRadioC5 {
			nc = 8
		} else {
			nc = 1
		}
	}
	return DiscoveredDevice{
		Host:            host,
		Port:            port,
		FirmwareVersion: strings.TrimSpace(info.Version),
		Board:           strings.TrimSpace(info.Board),
		Radio:           info.Radio,
		NodeCount:       nc,
		RawMax:          info.RawMax,
	}, true
}

// DiscoverUDP broadcasts `FPVGATE_DISCOVER_V1` to `targets` (e.g. `255.255.255.255:39491` and directed
// subnet broadcast addresses) and collects FPVGate v1.9.1+ UDP discovery responses for up to `wait`.
func DiscoverUDP(ctx context.Context, targets []string, wait time.Duration) []DiscoveredDevice {
	if wait <= 0 {
		wait = 260 * time.Millisecond
	}
	if len(targets) == 0 {
		targets = []string{fmt.Sprintf("255.255.255.255:%d", DiscoveryUDPPort)}
	}
	conn, err := net.ListenPacket("udp4", ":0")
	if err != nil {
		return nil
	}
	defer conn.Close()

	payload := []byte(DiscoveryUDPPayload)
	sentAny := false
	for _, tgt := range targets {
		addr, resolveErr := net.ResolveUDPAddr("udp4", tgt)
		if resolveErr != nil {
			continue
		}
		if _, wErr := conn.WriteTo(payload, addr); wErr == nil {
			sentAny = true
		}
	}
	if !sentAny {
		return nil
	}

	deadline := time.Now().Add(wait)
	if ctxDeadline, ok := ctx.Deadline(); ok && ctxDeadline.Before(deadline) {
		deadline = ctxDeadline
	}
	_ = conn.SetReadDeadline(deadline)

	seen := make(map[string]struct{})
	var out []DiscoveredDevice
	buf := make([]byte, 2048)

	for {
		if ctx.Err() != nil {
			break
		}
		n, raddr, readErr := conn.ReadFrom(buf)
		if readErr != nil {
			break
		}
		udpAddr, ok := raddr.(*net.UDPAddr)
		if !ok || udpAddr.IP == nil {
			continue
		}
		host := udpAddr.IP.String()
		var rep udpDiscoverReply
		if err := json.Unmarshal(buf[:n], &rep); err != nil {
			continue
		}
		gateID := strings.TrimSpace(rep.GateID)
		if gateID == "" {
			gateID = strings.TrimSpace(rep.TimerID)
		}
		gateName := strings.TrimSpace(rep.GateName)
		if gateName == "" {
			gateName = strings.TrimSpace(rep.TimerName)
		}
		if rep.UID == "" && gateID == "" && gateName == "" && rep.HTTPPort == 0 && rep.WSPath == "" {
			continue
		}
		httpPort := rep.HTTPPort
		if httpPort <= 0 {
			httpPort = DefaultPort
		}
		key := fmt.Sprintf("%s:%d", host, httpPort)
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		radio := 0
		if rep.RawMax == 1023 || rep.NodesMax > 1 {
			radio = FPVGateRadioC5
		} else if rep.NodesMax == 1 {
			radio = 1
		}
		out = append(out, DiscoveredDevice{
			Host:            host,
			Port:            httpPort,
			FirmwareVersion: strings.TrimSpace(rep.Version),
			Board:           strings.TrimSpace(rep.Board),
			Radio:           radio,
			NodeCount:       rep.NodesMax,
			RawMax:          rep.RawMax,
			SchemaVersion:   1,
			UID:             strings.TrimSpace(rep.UID),
			GateID:          gateID,
			GateName:        gateName,
			BootID:          int64(rep.BootID),
			WSPath:          strings.TrimSpace(rep.WSPath),
		})
	}
	return out
}

func mergeDiscoveredDevice(base, extra DiscoveredDevice) DiscoveredDevice {
	if base.FirmwareVersion == "" {
		base.FirmwareVersion = extra.FirmwareVersion
	}
	if base.Board == "" {
		base.Board = extra.Board
	}
	if base.Radio == 0 {
		base.Radio = extra.Radio
	}
	if base.NodeCount == 0 {
		base.NodeCount = extra.NodeCount
	}
	if base.RawMax == 0 {
		base.RawMax = extra.RawMax
	}
	if base.SchemaVersion == 0 {
		base.SchemaVersion = extra.SchemaVersion
	}
	if base.UID == "" {
		base.UID = extra.UID
	}
	if base.GateID == "" {
		base.GateID = extra.GateID
	}
	if base.GateName == "" {
		base.GateName = extra.GateName
	}
	if base.BootID == 0 {
		base.BootID = extra.BootID
	}
	if base.WSPath == "" {
		base.WSPath = extra.WSPath
	}
	if len(base.Capabilities) == 0 && len(extra.Capabilities) > 0 {
		base.Capabilities = append([]string(nil), extra.Capabilities...)
	}
	return base
}

// DiscoverLAN broadcasts FPVGate v1.9.1+ UDP discovery (`FPVGATE_DISCOVER_V1` on port 39491) and
// concurrently probes priority FPVGate network addresses (`192.168.4.1` Gate Wi-Fi AP, `192.168.8.1`
// Ethernet fallback, `fpvgate.local` mDNS) alongside active private `/24` LAN interfaces on `port`
// (default 80), skipping the dedicated `192.168.7.0/24` USB-NCM interface handled by `fpvgate_usbnet`.
func DiscoverLAN(ctx context.Context, port int) []DiscoveredDevice {
	if port <= 0 {
		port = DefaultPort
	}

	seenCandidate := make(map[string]struct{})
	var candidates []string
	addCandidate := func(h string) {
		if h == "" {
			return
		}
		if _, ok := seenCandidate[h]; ok {
			return
		}
		seenCandidate[h] = struct{}{}
		candidates = append(candidates, h)
	}

	// Priority well-known FPVGate S3 Wi-Fi AP, Ethernet DHCP-fallback, and mDNS endpoints first
	addCandidate(DefaultGateAPAddress)
	addCandidate(DefaultEthFallbackAddress)
	addCandidate(DefaultMDNSHostname)

	type subnetPrefix struct {
		prefix    string
		selfOctet int
	}
	var subnets []subnetPrefix
	udpTargets := []string{
		fmt.Sprintf("255.255.255.255:%d", DiscoveryUDPPort),
		fmt.Sprintf("192.168.4.255:%d", DiscoveryUDPPort),
		fmt.Sprintf("192.168.8.255:%d", DiscoveryUDPPort),
	}
	seenUDPTarget := map[string]bool{
		udpTargets[0]: true,
		udpTargets[1]: true,
		udpTargets[2]: true,
	}

	ifaces, _ := net.Interfaces()
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, _ := iface.Addrs()
		for _, a := range addrs {
			ipNet, ok := a.(*net.IPNet)
			if !ok || ipNet.IP == nil {
				continue
			}
			ip4 := ipNet.IP.To4()
			if ip4 == nil || !ip4.IsPrivate() {
				continue
			}
			// Skip S3 USB-C RNDIS/NCM private subnet (`192.168.7.0/24`), which has its own `FPVGate (USB Net)` mode.
			if ip4[0] == 192 && ip4[1] == 168 && ip4[2] == 7 {
				continue
			}
			ones, bits := ipNet.Mask.Size()
			if bits != 32 || ones < 16 {
				continue
			}
			if len(ipNet.Mask) == 4 {
				bcast := net.IPv4(
					ip4[0]|^ipNet.Mask[0],
					ip4[1]|^ipNet.Mask[1],
					ip4[2]|^ipNet.Mask[2],
					ip4[3]|^ipNet.Mask[3],
				)
				tgt := fmt.Sprintf("%s:%d", bcast.String(), DiscoveryUDPPort)
				if !seenUDPTarget[tgt] {
					seenUDPTarget[tgt] = true
					udpTargets = append(udpTargets, tgt)
				}
			}
			subnets = append(subnets, subnetPrefix{
				prefix:    fmt.Sprintf("%d.%d.%d.", ip4[0], ip4[1], ip4[2]),
				selfOctet: int(ip4[3]),
			})
		}
	}

	httpClient := &http.Client{
		Timeout: 650 * time.Millisecond,
		Transport: &http.Transport{
			DialContext: (&net.Dialer{
				Timeout: 350 * time.Millisecond,
			}).DialContext,
			DisableKeepAlives: true,
		},
	}

	var mu sync.Mutex
	foundByIP := make(map[string]DiscoveredDevice)
	recordFound := func(dev DiscoveredDevice) {
		canonical := dev.Host
		if ips, err := net.LookupIP(dev.Host); err == nil {
			for _, ip := range ips {
				if ip4 := ip.To4(); ip4 != nil {
					canonical = ip4.String()
					break
				}
			}
		}
		// Skip USB-NCM subnet if resolved via mDNS during LAN scan
		if strings.HasPrefix(canonical, "192.168.7.") {
			return
		}
		key := fmt.Sprintf("%s:%d", canonical, dev.Port)
		mu.Lock()
		if existing, ok := foundByIP[key]; ok {
			foundByIP[key] = mergeDiscoveredDevice(existing, dev)
		} else {
			foundByIP[key] = dev
		}
		mu.Unlock()
	}

	// Fast-path (when `SLAPRF_FPVGATE_V1=1` is enabled): send UDP `FPVGATE_DISCOVER_V1` broadcast (`260 ms`).
	var udpWG sync.WaitGroup
	if ExperimentalV1Enabled() {
		udpWG.Add(1)
		go func() {
			defer udpWG.Done()
			udpDevs := DiscoverUDP(ctx, udpTargets, 260*time.Millisecond)
			for _, uDev := range udpDevs {
				if ctx.Err() != nil {
					return
				}
				if probed, ok := ProbeInfo(ctx, httpClient, uDev.Host, uDev.Port); ok {
					recordFound(mergeDiscoveredDevice(probed, uDev))
				} else {
					if uDev.NodeCount <= 0 {
						uDev.NodeCount = 8
					}
					recordFound(uDev)
				}
			}
		}()
	}

	// Interleave host octets round-robin across all active interfaces so a slow Wi-Fi `/24`
	// never starves a secondary wired PoE Ethernet adapter before the discovery deadline expires.
	for hostOctet := 1; hostOctet <= 254; hostOctet++ {
		for _, sn := range subnets {
			if hostOctet == sn.selfOctet {
				continue
			}
			addCandidate(fmt.Sprintf("%s%d", sn.prefix, hostOctet))
		}
	}

	const workers = 48
	ch := make(chan string, len(candidates))
	for _, c := range candidates {
		ch <- c
	}
	close(ch)

	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for host := range ch {
				if ctx.Err() != nil {
					return
				}
				dev, ok := ProbeInfo(ctx, httpClient, host, port)
				if !ok {
					continue
				}
				recordFound(dev)
			}
		}()
	}
	wg.Wait()
	udpWG.Wait()

	found := make([]DiscoveredDevice, 0, len(foundByIP))
	for _, dev := range foundByIP {
		found = append(found, dev)
	}
	sort.Slice(found, func(i, j int) bool {
		if found[i].Host != found[j].Host {
			return found[i].Host < found[j].Host
		}
		return found[i].Port < found[j].Port
	})
	return found
}
