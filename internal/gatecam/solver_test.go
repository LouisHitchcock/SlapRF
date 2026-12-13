package gatecam_test

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"slaprf/internal/gatecam"
	"slaprf/internal/portable"
)

func TestSolveLookbackSubFrameAndRollingShutterAccuracy(t *testing.T) {
	// Tilted gate line from (0.45, 0.15) to (0.55, 0.85), forward flight Left -> Right (+1)
	gate := gatecam.GateLine{
		P1X:               0.45,
		P1Y:               0.15,
		P2X:               0.55,
		P2Y:               0.85,
		DirSign:           1,
		BandHalfWidthNorm: 0.20,
	}
	const w = 640.0
	const h = 360.0
	p1x, p1y, tx, ty, segLen, nx, ny := gatecam.GateNormalPx(gate, w, h)
	crossX := p1x + 0.65*segLen*tx
	crossY := p1y + 0.65*segLen*ty

	// True optical crossing happens at sensor exposure-midpoint 1_000_000 us; RF reports 1_003_700 us (+3.70 ms bias)
	const trueCamUs = uint64(1_000_000)
	const rfUs = uint64(1_003_700)
	const clockOffsetUs = int64(250_000) // serverUs = sensorUs + 250_000
	const skewNs = int64(10_000_000)     // 10 ms rolling shutter
	const expNs = int64(500_000)         // 0.5 ms shutter
	const fps = 120
	const periodNs = int64(1_000_000_000 / fps)
	const speedPxPerSec = 2600.0

	trueSensorMidNs := (int64(trueCamUs) - clockOffsetUs) * 1000
	startSensorNs := trueSensorMidNs - 200_000_000
	endSensorNs := trueSensorMidNs + 200_000_000

	var obs []gatecam.FrameObservation
	for idx, tNs := 0, startSensorNs; tNs <= endSensorNs; idx, tNs = idx+1, tNs+periodNs {
		rowNorm := crossY / h
		midNs := tNs + int64(math.Round(rowNorm*float64(skewNs))) + expNs/2
		dtSec := float64(midNs-trueSensorMidNs) / 1e9
		dPx := dtSec * speedPxPerSec
		f := gatecam.FrameObservation{
			Index:                idx,
			SensorTimestampNs:    tNs,
			ExposureTimeNs:       expNs,
			RollingShutterSkewNs: skewNs,
			FrameWidth:           int(w),
			FrameHeight:          int(h),
		}
		if math.Abs(dPx) <= 95 {
			f.HasBlob = true
			f.BlobCX = (crossX + dPx*nx) / w
			f.BlobCY = (crossY + dPx*ny) / h
			f.BlobAreaPx = 420
			f.FlowVX = (speedPxPerSec / fps) * nx
			f.FlowVY = (speedPxPerSec / fps) * ny
		}
		obs = append(obs, f)
	}

	rec := &gatecam.PassRecord{
		GateID:            1,
		SlotIndex:         1,
		Callsign:          "VORTEX",
		RFTimestampUs:     rfUs,
		EstimatedSpeedMph: 60.0,
	}
	gatecam.SolveLookback(rec, obs, gate, clockOffsetUs, true)

	if rec.Status != gatecam.PassStatusAuto || rec.GateBiasMs == nil {
		t.Fatalf("expected AUTO solve, got status=%s", rec.Status)
	}
	// Expected bias is +3.70 ms; verify sub-millisecond solver accuracy (< 0.4 ms error)
	if math.Abs(*rec.GateBiasMs-3.70) > 0.40 {
		t.Fatalf("expected GateBiasMs ~ +3.70 ms, got %+.2f ms (camTs=%d want=%d)", *rec.GateBiasMs, rec.CamTimestampUs, trueCamUs)
	}

	// Verify reverse-direction blob is rejected (not falsely matched)
	reverseGate := gate
	reverseGate.DirSign = -1
	revRec := &gatecam.PassRecord{RFTimestampUs: rfUs}
	gatecam.SolveLookback(revRec, obs, reverseGate, clockOffsetUs, true)
	if revRec.Status != gatecam.PassStatusNeedsManual {
		t.Fatalf("expected reverse-direction pass to require manual review, got %s", revRec.Status)
	}
}

func TestSolveLookbackFullFrameEntryToExitAndOcclusionBridge(t *testing.T) {
	gate := gatecam.DefaultGateLine()
	const w = 640.0
	const h = 360.0
	const rfUs = uint64(5_000_000)
	// Delayed crossing (+380 ms after t_RF, like an early RF multipath bump) spanning x=0.04 -> x=0.96
	const trueCamUs = uint64(5_380_000)
	const periodNs = int64(1_000_000_000 / 240)
	const speedPxPerSec = 1800.0

	var frames []gatecam.FrameObservation
	startNs := int64(4_800_000) * 1000
	endNs := int64(5_800_000) * 1000
	for idx, tNs := 0, startNs; tNs <= endNs; idx, tNs = idx+1, tNs+periodNs {
		dtSec := float64(tNs/1000-int64(trueCamUs)) / 1e6
		cxPx := 320.0 + dtSec*speedPxPerSec
		cyPx := 180.0
		f := gatecam.FrameObservation{
			Index:             idx,
			SensorTimestampNs: tNs,
			FrameWidth:        640,
			FrameHeight:       360,
		}
		// Distracting larger static/fluttering clutter blob at far corner on every frame
		clutter := gatecam.BlobCandidate{CX: 0.92, CY: 0.08, BoxX: 0.89, BoxY: 0.05, BoxW: 0.06, BoxH: 0.06, AreaPx: 900}
		f.Candidates = append(f.Candidates, clutter)
		f.HasBlob = true
		f.BlobCX = clutter.CX
		f.BlobCY = clutter.CY
		f.BlobAreaPx = clutter.AreaPx

		// Simulate 2-frame gate-post occlusion at cxPx in [335..352] while drone flies x=16..624
		occluded := cxPx >= 335 && cxPx <= 352
		if cxPx >= 16 && cxPx <= 624 && !occluded {
			drone := gatecam.BlobCandidate{
				CX:     cxPx / w,
				CY:     cyPx / h,
				BoxX:   (cxPx - 12) / w,
				BoxY:   (cyPx - 8) / h,
				BoxW:   24.0 / w,
				BoxH:   16.0 / h,
				AreaPx: 180,
			}
			f.Candidates = append(f.Candidates, drone)
		}
		frames = append(frames, f)
	}

	rec := &gatecam.PassRecord{GateID: 1, SlotIndex: 9, Callsign: "OneEye", RFTimestampUs: rfUs}
	gatecam.SolveLookback(rec, frames, gate, 0, false)
	if rec.Status != gatecam.PassStatusAuto || rec.GateBiasMs == nil {
		t.Fatalf("expected AUTO solve on delayed pass with clutter, got status=%s", rec.Status)
	}
	// rfUs - trueCamUs = -380 ms
	if math.Abs(*rec.GateBiasMs-(-380.0)) > 1.5 {
		t.Fatalf("expected GateBiasMs ~ -380.0 ms, got %+.2f ms", *rec.GateBiasMs)
	}
	var trackCxs []float64
	for _, f := range rec.Frames {
		if f.OnTrack {
			trackCxs = append(trackCxs, f.BlobCX)
		}
	}
	if len(trackCxs) < 75 || trackCxs[0] > 0.06 || trackCxs[len(trackCxs)-1] < 0.94 {
		t.Fatalf("expected continuous full-frame OnTrack trajectory (0.04..0.96), got count=%d first=%.2f last=%.2f",
			len(trackCxs), trackCxs[0], trackCxs[len(trackCxs)-1])
	}
}

func TestSolveLookbackRejectsRandomGrainSpecklesInEmptyRoom(t *testing.T) {
	// Reproduces Run #4 Pass #1: empty room at ISO 744 where two unrelated sensor grain speckles
	// appear 2 frames apart (fr#16 area=22 at cx=0.602, d=-64.8 px; fr#18 area=75 at cx=0.371, d=+83.4 px —
	// jumping 148 px in 2 frames at -755 ms from t_RF). Must classify as NEEDS_MANUAL with 0 OnTrack frames.
	gate := gatecam.GateLine{
		P1X:               0.50,
		P1Y:               0.14,
		P2X:               0.504,
		P2Y:               0.95,
		DirSign:           -1,
		BandHalfWidthNorm: 0.18,
	}
	const rfUs = uint64(20_970_405_510)
	const periodNs = int64(1_000_000_000 / 240)
	startNs := int64(rfUs-858_000) * 1000

	frames := make([]gatecam.FrameObservation, 85)
	for i := range frames {
		frames[i] = gatecam.FrameObservation{
			Index:             i,
			SensorTimestampNs: startNs + int64(i)*periodNs,
			FrameWidth:        640,
			FrameHeight:       360,
		}
	}
	frames[16].HasBlob = true
	frames[16].BlobCX = 0.602
	frames[16].BlobCY = 0.44
	frames[16].BlobAreaPx = 22
	frames[16].Candidates = []gatecam.BlobCandidate{{CX: 0.602, CY: 0.44, BoxX: 0.59, BoxY: 0.43, BoxW: 0.02, BoxH: 0.02, AreaPx: 22}}

	frames[18].HasBlob = true
	frames[18].BlobCX = 0.371
	frames[18].BlobCY = 0.51
	frames[18].BlobAreaPx = 75
	frames[18].Candidates = []gatecam.BlobCandidate{{CX: 0.371, CY: 0.51, BoxX: 0.36, BoxY: 0.49, BoxW: 0.03, BoxH: 0.03, AreaPx: 75}}

	rec := &gatecam.PassRecord{GateID: 1, SlotIndex: 9, Callsign: "OneEye", RFTimestampUs: rfUs}
	gatecam.SolveLookback(rec, frames, gate, 0, false)

	if rec.Status != gatecam.PassStatusNeedsManual || rec.GateBiasMs != nil {
		t.Fatalf("expected NEEDS_MANUAL with nil bias on random grain speckles, got status=%s bias=%v", rec.Status, rec.GateBiasMs)
	}
	for _, f := range rec.Frames {
		if f.OnTrack {
			t.Fatalf("expected 0 OnTrack frames on random grain speckles, got frame #%d OnTrack=true", f.Index)
		}
	}
}

func TestServerLiveSlapRFIntegrationPinAndExportZIP(t *testing.T) {
	tmp := t.TempDir()
	slapSrv := portable.NewServer(portable.Config{
		Version: "0.0.16-test",
		DBPath:  filepath.Join(tmp, "slaprf.db"),
		LogPath: filepath.Join(tmp, "slaprf.log"),
	})
	slapHTTP := httptest.NewServer(slapSrv.Handler())
	defer func() {
		slapHTTP.Close()
		slapSrv.Close()
	}()

	simCam := gatecam.NewSimCameraProvider()
	simCam.SetSimulatedOpticalOffsetNs(-4_000_000) // RF is +4.0 ms after optical crossing
	gcSrv := gatecam.NewServer(gatecam.Config{
		Version:     "dev-test",
		DataDir:     filepath.Join(tmp, "gatecam"),
		DefaultLink: slapHTTP.URL,
		Camera:      simCam,
	})
	gcHTTP := httptest.NewServer(gcSrv.Handler())
	defer func() {
		gcHTTP.Close()
		gcSrv.Close()
	}()

	// Wait up to 2 s for GateCam to lock onto SlapRF's clock and open /v1/ws/stream
	deadline := time.Now().Add(2500 * time.Millisecond)
	locked := false
	for time.Now().Before(deadline) {
		resp, err := http.Get(gcHTTP.URL + "/v1/gatecam/state")
		if err == nil {
			var snap struct {
				Sync gatecam.SyncStatus `json:"sync"`
			}
			_ = json.NewDecoder(resp.Body).Decode(&snap)
			_ = resp.Body.Close()
			if snap.Sync.Connected && snap.Sync.ClockLocked {
				locked = true
				break
			}
		}
		time.Sleep(40 * time.Millisecond)
	}
	if !locked {
		t.Fatalf("GateCam did not establish clock lock + WS stream to SlapRF within timeout")
	}

	// Simulate two passes 3 seconds apart (or via dev:simulatePass) and verify bias + lap stats + pin + ZIP export
	for i := 0; i < 2; i++ {
		if i == 1 {
			// Advance simulated pass timestamp check via a real 1.6s wait so RecomputeLapsAndStats pairs them as a lap (>1.5s)
			time.Sleep(1550 * time.Millisecond)
		}
		resp, err := http.Post(gcHTTP.URL+"/v1/gatecam/dev:simulatePass", "application/json", bytes.NewReader([]byte(`{}`)))
		if err != nil || resp.StatusCode != http.StatusOK {
			t.Fatalf("dev:simulatePass #%d failed: err=%v resp=%v", i+1, err, resp)
		}
		_ = resp.Body.Close()
	}

	// Verify stats show 2 valid passes and 1 paired lap
	stResp, err := http.Get(gcHTTP.URL + "/v1/gatecam/passes")
	if err != nil {
		t.Fatalf("GET passes: %v", err)
	}
	var listOut struct {
		Passes []gatecam.PassSummary `json:"passes"`
		Stats  gatecam.SessionStats  `json:"stats"`
	}
	if err := json.NewDecoder(stResp.Body).Decode(&listOut); err != nil {
		t.Fatalf("decode passes: %v", err)
	}
	_ = stResp.Body.Close()
	if listOut.Stats.ValidPasses != 2 || listOut.Stats.LapCount != 1 {
		t.Fatalf("expected 2 valid passes and 1 paired lap, got stats=%+v", listOut.Stats)
	}

	// Test manual frame pin and restoreAuto on pass #1
	pinResp, err := http.Post(gcHTTP.URL+"/v1/gatecam/passes/1:pin", "application/json", bytes.NewReader([]byte(`{"frameIdx":20}`)))
	if err != nil || pinResp.StatusCode != http.StatusOK {
		t.Fatalf("pin pass #1 failed: err=%v resp=%v", err, pinResp)
	}
	_ = pinResp.Body.Close()

	restoreResp, err := http.Post(gcHTTP.URL+"/v1/gatecam/passes/1:restoreAuto", "application/json", bytes.NewReader([]byte(`{}`)))
	if err != nil || restoreResp.StatusCode != http.StatusOK {
		t.Fatalf("restoreAuto pass #1 failed: err=%v resp=%v", err, restoreResp)
	}
	_ = restoreResp.Body.Close()

	// Verify /v1/gatecam/export.zip contains report.json, passes.csv, and crossing JPEGs
	zipResp, err := http.Get(gcHTTP.URL + "/v1/gatecam/export.zip")
	if err != nil || zipResp.StatusCode != http.StatusOK {
		t.Fatalf("GET export.zip failed: err=%v resp=%v", err, zipResp)
	}
	zipBytes, _ := io.ReadAll(zipResp.Body)
	_ = zipResp.Body.Close()

	zr, err := zip.NewReader(bytes.NewReader(zipBytes), int64(len(zipBytes)))
	if err != nil {
		t.Fatalf("open export.zip: %v", err)
	}
	filesByName := make(map[string][]byte)
	jpgCount := 0
	for _, f := range zr.File {
		rc, oErr := f.Open()
		if oErr != nil {
			t.Fatalf("open %s in zip: %v", f.Name, oErr)
		}
		data, _ := io.ReadAll(rc)
		_ = rc.Close()
		filesByName[f.Name] = data
		if filepath.Ext(f.Name) == ".jpg" {
			jpgCount++
		}
	}
	if filesByName["gatecam-report.json"] == nil || filesByName["gatecam-passes.csv"] == nil || filesByName["SHA256SUMS"] == nil || jpgCount < 2 {
		t.Fatalf("unexpected ZIP contents: count=%d jpgCount=%d", len(filesByName), jpgCount)
	}
	verifyZIPSHA256Sums(t, filesByName)

	var report struct {
		SchemaVersion  int                      `json:"schemaVersion"`
		Provenance     gatecam.SlapRFProvenance `json:"provenance"`
		Stats          gatecam.SessionStats     `json:"stats"`
		EvidencePasses []gatecam.EvidencePass   `json:"evidencePasses"`
	}
	if err := json.Unmarshal(filesByName["gatecam-report.json"], &report); err != nil {
		t.Fatalf("decode gatecam-report.json: %v", err)
	}
	if report.SchemaVersion != 1 || report.Provenance.TimingHardwareMode == "" || len(report.Stats.LapHistogram) == 0 {
		t.Fatalf("missing report provenance or lapHistogram: %+v", report)
	}
	if len(report.EvidencePasses) != 2 || len(report.EvidencePasses[0].Frames) < 5 {
		t.Fatalf("expected 2 evidencePasses with bracketing frames, got %d passes", len(report.EvidencePasses))
	}
	for _, ep := range report.EvidencePasses {
		if ep.CrossingThumbFile == "" || filesByName[ep.CrossingThumbFile] == nil {
			t.Fatalf("missing crossingThumbFile %q in ZIP", ep.CrossingThumbFile)
		}
		for _, fr := range ep.Frames {
			if fr.FrameFile == "" || filesByName[fr.FrameFile] == nil {
				t.Fatalf("missing frameFile %q in ZIP", fr.FrameFile)
			}
		}
	}

	// Test permanent single-pass deletion (DELETE /v1/gatecam/passes/1)
	delReq, err := http.NewRequest(http.MethodDelete, gcHTTP.URL+"/v1/gatecam/passes/1", nil)
	if err != nil {
		t.Fatalf("new DELETE request: %v", err)
	}
	delResp, err := http.DefaultClient.Do(delReq)
	if err != nil || delResp.StatusCode != http.StatusOK {
		t.Fatalf("DELETE pass #1 failed: err=%v resp=%v", err, delResp)
	}
	var afterDel struct {
		Passes []gatecam.PassSummary `json:"passes"`
		Stats  gatecam.SessionStats  `json:"stats"`
	}
	if err := json.NewDecoder(delResp.Body).Decode(&afterDel); err != nil {
		t.Fatalf("decode DELETE response: %v", err)
	}
	_ = delResp.Body.Close()
	if len(afterDel.Passes) != 1 || afterDel.Passes[0].PassID != 2 || afterDel.Stats.TotalPasses != 1 || afterDel.Stats.LapCount != 0 {
		t.Fatalf("unexpected state after deleting pass #1: passes=%+v stats=%+v", afterDel.Passes, afterDel.Stats)
	}
	goneResp, err := http.Get(gcHTTP.URL + "/v1/gatecam/passes/1")
	if err != nil {
		t.Fatalf("GET deleted pass #1: %v", err)
	}
	_ = goneResp.Body.Close()
	if goneResp.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 after deleting pass #1, got %d", goneResp.StatusCode)
	}
}

func TestDiskBackedKeyframesSurviveRAMBurstEviction(t *testing.T) {
	tmp := t.TempDir()
	simCam := gatecam.NewSimCameraProvider()
	gcSrv := gatecam.NewServer(gatecam.Config{
		Version:     "dev-evict",
		DataDir:     filepath.Join(tmp, "gatecam"),
		DefaultLink: "http://127.0.0.1:1", // offline is fine for dev:simulatePass
		Camera:      simCam,
	})
	gcHTTP := httptest.NewServer(gcSrv.Handler())
	defer func() {
		gcHTTP.Close()
		gcSrv.Close()
	}()

	// Trigger 43 passes (> maxRetainedFullBurstPasses = 40) so passes 1..3 evict RAM JPEGs
	for i := 0; i < 43; i++ {
		resp, err := http.Post(gcHTTP.URL+"/v1/gatecam/dev:simulatePass", "application/json", bytes.NewReader([]byte(`{}`)))
		if err != nil || resp.StatusCode != http.StatusOK {
			t.Fatalf("dev:simulatePass #%d failed: err=%v resp=%v", i+1, err, resp)
		}
		_ = resp.Body.Close()
	}

	// Pass #1 must have FramesPurged == true in RAM yet still serve its crossing frame JPEG from disk
	p1Resp, err := http.Get(gcHTTP.URL + "/v1/gatecam/passes/1")
	if err != nil || p1Resp.StatusCode != http.StatusOK {
		t.Fatalf("GET pass #1: err=%v resp=%v", err, p1Resp)
	}
	var p1 gatecam.PassRecord
	_ = json.NewDecoder(p1Resp.Body).Decode(&p1)
	_ = p1Resp.Body.Close()
	if !p1.FramesPurged {
		t.Fatalf("expected pass #1 FramesPurged=true after 43 passes")
	}

	frURL := fmt.Sprintf("%s/v1/gatecam/passes/1/frames/%d.jpg", gcHTTP.URL, p1.CrossingFrameIdx)
	frResp, err := http.Get(frURL)
	if err != nil || frResp.StatusCode != http.StatusOK {
		t.Fatalf("expected evicted pass #1 crossing frame JPEG from disk, got err=%v resp=%v", err, frResp)
	}
	frBytes, _ := io.ReadAll(frResp.Body)
	_ = frResp.Body.Close()
	if len(frBytes) < 200 {
		t.Fatalf("expected valid JPEG from disk, got %d bytes", len(frBytes))
	}

	zipBytes, err := gcSrv.BuildVerificationZIP()
	if err != nil {
		t.Fatalf("BuildVerificationZIP: %v", err)
	}
	zr, err := zip.NewReader(bytes.NewReader(zipBytes), int64(len(zipBytes)))
	if err != nil {
		t.Fatalf("open zip: %v", err)
	}
	filesByName := make(map[string][]byte)
	for _, f := range zr.File {
		rc, _ := f.Open()
		filesByName[f.Name], _ = io.ReadAll(rc)
		_ = rc.Close()
	}
	verifyZIPSHA256Sums(t, filesByName)
	wantFrame := fmt.Sprintf("passes/pass_001_frame_%03d.jpg", p1.CrossingFrameIdx)
	if len(filesByName[wantFrame]) == 0 {
		t.Fatalf("expected evicted pass #1 keyframe %s in export.zip", wantFrame)
	}
}

func TestGenerateSimulatedWalkthroughZIP(t *testing.T) {
	z1, err := gatecam.GenerateSimulatedWalkthroughZIP()
	if err != nil {
		t.Fatalf("GenerateSimulatedWalkthroughZIP: %v", err)
	}
	z2, err := gatecam.GenerateSimulatedWalkthroughZIP()
	if err != nil {
		t.Fatalf("second GenerateSimulatedWalkthroughZIP: %v", err)
	}
	if !bytes.Equal(z1, z2) {
		t.Fatalf("expected deterministic byte-identical walkthrough ZIP")
	}
	zr, err := zip.NewReader(bytes.NewReader(z1), int64(len(z1)))
	if err != nil {
		t.Fatalf("open walkthrough zip: %v", err)
	}
	filesByName := make(map[string][]byte)
	for _, f := range zr.File {
		rc, _ := f.Open()
		filesByName[f.Name], _ = io.ReadAll(rc)
		_ = rc.Close()
	}
	verifyZIPSHA256Sums(t, filesByName)
	var rep struct {
		CamInfo        gatecam.CameraStatus   `json:"camInfo"`
		Stats          gatecam.SessionStats   `json:"stats"`
		EvidencePasses []gatecam.EvidencePass `json:"evidencePasses"`
	}
	if err := json.Unmarshal(filesByName["gatecam-report.json"], &rep); err != nil {
		t.Fatalf("unmarshal report: %v", err)
	}
	if !rep.CamInfo.Simulated {
		t.Fatalf("walkthrough bundle must be explicitly marked camInfo.simulated=true")
	}
	if len(rep.EvidencePasses) != 11 || rep.Stats.LapCount != 10 {
		t.Fatalf("expected 11 passes and 10 paired laps, got passes=%d laps=%d", len(rep.EvidencePasses), rep.Stats.LapCount)
	}
	if len(rep.EvidencePasses[0].RSSITrace) < 200 {
		t.Fatalf("expected full 5.0s RSSITrace (>=200 samples at 50 Hz) on walkthrough passes, got %d samples", len(rep.EvidencePasses[0].RSSITrace))
	}
}

func verifyZIPSHA256Sums(t *testing.T, filesByName map[string][]byte) {
	t.Helper()
	raw := string(filesByName["SHA256SUMS"])
	lines := strings.Split(strings.TrimSpace(raw), "\n")
	if len(lines) != len(filesByName)-1 {
		t.Fatalf("SHA256SUMS line count %d != expected %d", len(lines), len(filesByName)-1)
	}
	for _, line := range lines {
		parts := strings.SplitN(line, "  ", 2)
		if len(parts) != 2 {
			t.Fatalf("malformed SHA256SUMS line %q", line)
		}
		wantHex, name := parts[0], parts[1]
		data, ok := filesByName[name]
		if !ok {
			t.Fatalf("SHA256SUMS references missing file %q", name)
		}
		sum := sha256.Sum256(data)
		gotHex := hex.EncodeToString(sum[:])
		if gotHex != wantHex {
			t.Fatalf("SHA-256 mismatch for %s: got %s want %s", name, gotHex, wantHex)
		}
	}
}

func TestBundleWebSPA(t *testing.T) {
	js, err := gatecam.BundleWebSPA(filepath.Join("..", "..", "tools", "gatecam", "web"), true)
	if err != nil {
		t.Fatalf("BundleWebSPA failed: %v", err)
	}
	if len(js) < 1024 {
		t.Fatalf("expected non-trivial JS bundle, got %d bytes", len(js))
	}
}

func TestGatePostOcclusionCrossingLinksCleanly(t *testing.T) {
	// Reproduces real 240 FPS side-view gate pass where the vertical gate post at x=0.50 occludes
	// the middle of a TinyWhoop flying Right -> Left (DirSign = -1), causing a ~63 px single-frame
	// centroid jump from cx=0.545 (d=-28.8 px) to cx=0.445 (d=+35.2 px) across the post.
	gate := gatecam.GateLine{
		P1X:               0.50,
		P1Y:               0.14,
		P2X:               0.50,
		P2Y:               0.92,
		DirSign:           -1,
		BandHalfWidthNorm: 0.18,
		Locked:            true,
	}
	cxs := []float64{
		0.98, 0.95, 0.91, 0.87, 0.83, 0.79, 0.75, 0.71, 0.67, 0.63,
		0.59, 0.56, 0.55, 0.545, // tail partially visible on right of post
		0.445, 0.435, 0.415, 0.38, 0.34, 0.30, 0.26, 0.22, 0.18, 0.14, 0.08, 0.03,
	}
	frames := make([]gatecam.FrameObservation, len(cxs))
	baseNs := int64(10_000_000_000)
	for i, cx := range cxs {
		area := 1800
		if cx > 0.43 && cx < 0.57 {
			area = 540
		}
		frames[i] = gatecam.FrameObservation{
			Index:             i,
			SensorTimestampNs: baseNs + int64(i)*4_166_667,
			ExposureTimeNs:    4_000_000,
			FrameWidth:        640,
			FrameHeight:       360,
			SensorRotDeg:      90,
			HasBlob:           true,
			BlobCX:            cx,
			BlobCY:            0.44,
			BlobBoxX:          cx - 0.03,
			BlobBoxY:          0.41,
			BlobBoxW:          0.06,
			BlobBoxH:          0.06,
			BlobAreaPx:        area,
		}
	}
	var rec gatecam.PassRecord
	rec.RFTimestampUs = uint64((baseNs + 14*4_166_667) / 1000)
	gatecam.SolveLookback(&rec, frames, gate, 0, false)
	if rec.Status != gatecam.PassStatusAuto {
		t.Fatalf("expected AUTO status across gate-post occlusion, got %s (conf=%.2f)", rec.Status, rec.Confidence)
	}
	onTrack := 0
	for _, f := range rec.Frames {
		if f.OnTrack {
			onTrack++
		}
	}
	if onTrack < 20 {
		t.Fatalf("expected full entry-to-exit trajectory (>=20 frames onTrack), got %d", onTrack)
	}
	if rec.GateBiasMs == nil || *rec.GateBiasMs < -12 || *rec.GateBiasMs > 12 {
		t.Fatalf("expected tight sub-frame crossing bias near 0 ms, got %v", rec.GateBiasMs)
	}
}

func TestRetrackFromManualPinReconstructsTrajectoryAcrossWideOcclusion(t *testing.T) {
	gate := gatecam.DefaultGateLine()
	const n = 40
	frames := make([]gatecam.FrameObservation, n)
	baseNs := int64(2_000_000_000)

	// Simulate an outdoor fabric arch gate where the wide near-side banner occludes frames 14..22
	// AND a stationary wind-fluttering fabric flag sits at x = 0.43, y = 0.18 across all frames.
	for i := 0; i < n; i++ {
		cx := 0.14 + float64(i)*0.020 // crosses x = 0.50 at frame 18
		var cands []gatecam.BlobCandidate
		// Stationary wind-fluttering gate banner corner (large area, ~0 forward advance)
		cands = append(cands, gatecam.BlobCandidate{
			CX:     0.43 + 0.002*float64(i%3),
			CY:     0.17,
			BoxX:   0.40,
			BoxY:   0.13,
			BoxW:   0.06,
			BoxH:   0.08,
			AreaPx: 380,
		})
		// Drone visible before sleeve (0..13) and after emerging from sleeve (23..39)
		if i <= 13 || i >= 23 {
			cands = append(cands, gatecam.BlobCandidate{
				CX:     cx,
				CY:     0.46,
				BoxX:   cx - 0.022,
				BoxY:   0.435,
				BoxW:   0.044,
				BoxH:   0.050,
				AreaPx: 96,
			})
		}
		frames[i] = gatecam.FrameObservation{
			Index:             i,
			SensorTimestampNs: baseNs + int64(i)*5_000_000,
			ExposureTimeNs:    1_000_000,
			FrameWidth:        640,
			FrameHeight:       360,
			FrameTimestampUs:  uint64((baseNs + int64(i)*5_000_000 + 500_000) / 1000),
			HasBlob:           true,
			BlobCX:            cands[0].CX,
			BlobCY:            cands[0].CY,
			BlobAreaPx:        cands[0].AreaPx,
			Candidates:        cands,
		}
	}

	rec := &gatecam.PassRecord{
		PassID:        1,
		GateID:        1,
		SlotIndex:     1,
		Callsign:      "ONEEYE",
		RFTimestampUs: frames[18].FrameTimestampUs - 50000,
		Status:        gatecam.PassStatusNeedsManual,
		AutoStatus:    gatecam.PassStatusNeedsManual,
		GateSnapshot:  gate,
		Frames:        frames,
	}

	// 1-click manual pin at frame 18 (even while occluded behind fabric pillar, with fluttering flag present!)
	gatecam.RetrackFromManualPin(rec, nil, 18, nil, nil, 0, false)
	if rec.Status != gatecam.PassStatusManual || rec.CrossingFrameIdx != 18 {
		t.Fatalf("expected MANUAL status at frame 18, got status=%s idx=%d", rec.Status, rec.CrossingFrameIdx)
	}
	onTrack := 0
	for _, f := range rec.Frames {
		if f.OnTrack {
			onTrack++
			if f.BlobCY < 0.30 {
				t.Fatalf("expected tracker to ignore fluttering flag at y=0.17, got y=%.2f", f.BlobCY)
			}
		}
	}
	if onTrack < 30 {
		t.Fatalf("expected full entry-to-exit trajectory (>=30 frames onTrack), got %d", onTrack)
	}
}
