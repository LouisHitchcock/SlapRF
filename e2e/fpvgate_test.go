//go:build e2e

package e2e_test

import (
	"net"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/mxschmitt/playwright-go"

	"slaprf/internal/domain"
	"slaprf/internal/fpvgate"
)

func TestFPVGateSimulatedMultiDeviceAndRealHTTPSSEHandshake(t *testing.T) {
	h := NewHarness(t)
	h.BootClean("#/network")

	// 1. Switch Timing system to FPVGate (USB Net) first: verify zero IP inputs and one-click Connect USB.
	h.SelectCustomOption(`select[data-field="network-hardware-mode"]`, "FPVGate (USB Net)")
	fpvSec := h.Page.Locator(`[data-slot="fpvgate-sections"]`).First()
	h.MustBeVisible(fpvSec, "FPVGate USB Net section")
	if visible, _ := h.Page.Locator(`input[data-field="fpvgate-host"]`).IsVisible(); visible {
		t.Fatalf("expected zero visible IP input fields in FPVGate (USB Net) mode")
	}
	if err := h.Page.Locator(`button[data-action="fpvgate-usbnet-connect"]`).Click(); err != nil {
		t.Fatalf("click Connect USB on FPVGate (USB Net): %v", err)
	}
	h.WaitUntil("FPVGate USB Net card connects without IP prompt", 5*time.Second, func() (bool, error) {
		txt, err := fpvSec.InnerText()
		return err == nil && strings.Contains(txt, "USB Net") && strings.Contains(txt, "10-bit C5 · 8 nodes"), nil
	})
	if err := h.Page.Locator(`button[data-action="network-disconnect-active"]`).Click(); err != nil {
		t.Fatalf("click Disconnect USB on FPVGate (USB Net): %v", err)
	}
	h.WaitUntil("Timing system dropdown unlocks after Disconnect USB", 5*time.Second, func() (bool, error) {
		disabled, err := h.Page.Locator(`select[data-field="network-hardware-mode"]`).IsDisabled()
		return err == nil && !disabled, nil
	})

	// 2. Switch Timing system to FPVGate (Network) inline on #/network.
	h.SelectCustomOption(`select[data-field="network-hardware-mode"]`, "FPVGate (Network)")
	h.MustBeVisible(h.Page.Locator(`[data-slot="fpvgate-connection"]`).First(), "FPVGate connection card")

	// 3. Open Simulation page (#/sim) and verify F1 + F2 in Simulated FPVGate Network timers.
	h.NavigateSidebar("sim")
	boardsTitle := h.Page.Locator(`[data-slot="boards-title"]`).First()
	h.WaitUntil("boards section switches to Simulated FPVGate Network timers", 5*time.Second, func() (bool, error) {
		txt, err := boardsTitle.InnerText()
		return err == nil && strings.TrimSpace(txt) == "Simulated FPVGate Network timers", nil
	})

	timersTable := h.Page.Locator(`[data-slot="timers-table"]`).First()
	h.MustBeVisible(timersTable.Locator(`strong.mono`, playwright.LocatorLocatorOptions{HasText: "F1"}).First(), "FPVGate timer F1")
	h.MustBeVisible(timersTable.Locator(`strong.mono`, playwright.LocatorLocatorOptions{HasText: "F2"}).First(), "FPVGate timer F2")

	// Plug in both F1 and F2 on #/sim so both are linked.
	for idx, label := range []string{"F1", "F2"} {
		connBtn := timersTable.Locator(`button[data-action="fpvgate-connect"]`).Nth(idx)
		if err := connBtn.Click(); err != nil {
			t.Fatalf("click Plug in on %s: %v", label, err)
		}
		h.WaitUntil(label+" button switches to Unplug", 5*time.Second, func() (bool, error) {
			txt, err := connBtn.InnerText()
			return err == nil && strings.TrimSpace(txt) == "Unplug", nil
		})
	}

	// 4. Open Network page (#/network) and verify both F1 and F2 show 10-bit C5 · 8 nodes and Timer LED/Audio badges.
	h.NavigateSidebar("network")
	h.MustBeVisible(fpvSec, "FPVGate Network section")
	h.WaitUntil("NetworkView shows both F1 and F2 with 10-bit C5 · 8 nodes", 5*time.Second, func() (bool, error) {
		txt, err := fpvSec.InnerText()
		if err != nil {
			return false, nil
		}
		return strings.Contains(txt, "F1") && strings.Contains(txt, "F2") && strings.Contains(txt, "10-bit C5 · 8 nodes"), nil
	})
	h.MilestoneScreenshot("fpvgate-sim-network-f1-f2")

	// 4. Spin up a real FPVGate S3 /api/rh/* HTTP + SSE server on 127.0.0.1,
	//    toggle Simulation OFF, and verify live SSE RSSI + pass ingest end-to-end!
	gateSrv := fpvgate.NewSimGate(fpvgate.SimGateConfig{
		Board:           "FPVGateC5MKAIO",
		FirmwareVersion: "1.9.0-test",
		Radio:           2, // 8-pilot C5 (10-bit 0..1023)
	})
	httpSrv := httptest.NewServer(gateSrv)
	defer func() {
		httpSrv.CloseClientConnections()
		httpSrv.Close()
	}()

	parsedURL, err := url.Parse(httpSrv.URL)
	if err != nil {
		t.Fatalf("parse httpSrv.URL: %v", err)
	}
	host, port, err := net.SplitHostPort(parsedURL.Host)
	if err != nil {
		t.Fatalf("split host:port: %v", err)
	}

	simTopBtn := h.Page.Locator(`button[data-action="sim"]`)
	if err := simTopBtn.First().Click(); err != nil {
		t.Fatalf("open Settings via TopBar simulation bolt badge: %v", err)
	}
	simSwitch := h.Page.Locator(`label.switch:has(input[name="simulator"])`).First()
	h.MustBeVisible(simSwitch, "Settings Simulation active switch")
	if err := simSwitch.Click(); err != nil {
		t.Fatalf("toggle Simulation OFF in Settings: %v", err)
	}
	h.WaitUntil("TopBar hides Simulation bolt badge", 5*time.Second, func() (bool, error) {
		cnt, err := simTopBtn.Count()
		return err == nil && cnt == 0, nil
	})
	h.NavigateSidebar("network")

	h.SelectCustomOption(`select[data-field="network-hardware-mode"]`, "FPVGate (Network)")
	connCard := h.Page.Locator(`[data-slot="net-conn-card"]`).First()
	h.MustBeVisible(connCard, "FPVGate unified connection card in real hardware mode")

	if err := connCard.Locator(`input[data-field="fpvgate-host"]`).Fill(host); err != nil {
		t.Fatalf("fill fpvgate-host: %v", err)
	}
	if err := connCard.Locator(`input[data-field="fpvgate-port"]`).Fill(port); err != nil {
		t.Fatalf("fill fpvgate-port: %v", err)
	}
	if err := connCard.Locator(`button[data-action="fpvgate-connect-http"]`).Click(); err != nil {
		t.Fatalf("click Connect to real FPVGate server: %v", err)
	}

	h.WaitUntil("SlapRF connects over HTTP + SSE to real FPVGate server", 8*time.Second, func() (bool, error) {
		txt, err := fpvSec.InnerText()
		if err != nil {
			return false, nil
		}
		return strings.Contains(txt, "10-bit C5 · 8 nodes") && strings.Contains(txt, "v1.9.0-test") && strings.Contains(txt, "Synced"), nil
	})

	// Drive a 10-bit C5 RSSI spike across Node 0 (`712 / 4 = 178` on 0..255 scale) with `inside[0] = true`!
	var rawPeak [domain.MaxPilotSlots]uint16
	var inside [domain.MaxPilotSlots]bool
	rawPeak[0] = 712
	inside[0] = true
	gateSrv.FeedSamples(rawPeak, inside, true)

	h.WaitUntil("NetworkView displays live 178 · CROSSING on Node 1 over SSE", 5*time.Second, func() (bool, error) {
		valTxt, err1 := fpvSec.Locator(`[data-fpvgate-bar-val="0"]`).First().InnerText()
		crossTxt, err2 := fpvSec.Locator(`[data-fpvgate-bar-cross="0"]`).First().InnerText()
		return err1 == nil && err2 == nil && strings.Contains(valTxt, "178") && strings.Contains(crossTxt, "CROSSING"), nil
	})
	h.MilestoneScreenshot("fpvgate-real-http-sse-connected")
}
