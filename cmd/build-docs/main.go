// Command build-docs bundles the standalone Docs WebSerial Flasher (`docs-flasher.js` + `docs-flasher.css`),
// stages the compiled XIAO ESP32-C5 firmware `.bin` images into `docs-site/static/firmware/`,
// and optionally runs Hugo to emit static documentation HTML into `-out`.
package main

import (
	"archive/zip"
	"encoding/json"
	"encoding/xml"
	"flag"
	"fmt"
	"io"
	"log"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"

	"slaprf/internal/devbundle"
	"slaprf/internal/firmware"
	"slaprf/internal/gatecam"
	"slaprf/internal/specs"
	"slaprf/internal/tutorialspec"
)

const canonicalSiteOrigin = "https://slaprf.app"

func main() {
	webDir := flag.String("web", "./web", "Source web directory")
	docsDir := flag.String("docs", "./docs-site", "Hugo documentation source directory")
	outDir := flag.String("out", "", "Optional output directory for `hugo --destination` (e.g. ./_site/docs)")
	baseURL := flag.String("base-url", canonicalSiteOrigin+"/docs/", "Base URL passed to Hugo when -out is set")
	siteRoot := flag.String("site-root", "", "Optional site root directory (e.g. ./_site) where root robots.txt pointing to /docs/sitemap.xml is written")
	skipFirmware := flag.Bool("skip-firmware", false, "Omit duplicate firmware/*.bin inside -out when /firmware is already served at site root")
	flag.Parse()

	log.SetFlags(log.LstdFlags)

	jsDir := filepath.Join(*docsDir, "static", "js")
	fwDir := filepath.Join(*docsDir, "static", "firmware")
	modelsDir := filepath.Join(*docsDir, "static", "models")
	specsDir := filepath.Join(*docsDir, "static", "specs")
	dataDir := filepath.Join(*docsDir, "data")
	if err := os.MkdirAll(jsDir, 0o755); err != nil {
		log.Fatalf("[build-docs] mkdir %s: %v", jsDir, err)
	}
	if err := os.MkdirAll(specsDir, 0o755); err != nil {
		log.Fatalf("[build-docs] mkdir %s: %v", specsDir, err)
	}
	if err := os.WriteFile(filepath.Join(specsDir, "openapi.yaml"), []byte(specs.OpenAPIYAML), 0o644); err != nil {
		log.Fatalf("[build-docs] write openapi.yaml: %v", err)
	}
	if err := os.WriteFile(filepath.Join(specsDir, "asyncapi.yaml"), []byte(specs.AsyncAPIYAML), 0o644); err != nil {
		log.Fatalf("[build-docs] write asyncapi.yaml: %v", err)
	}
	if err := os.WriteFile(filepath.Join(specsDir, "SKILL.md"), []byte(specs.SkillMarkdown), 0o644); err != nil {
		log.Fatalf("[build-docs] write specs/SKILL.md: %v", err)
	}
	skillDocsDir := filepath.Join(*docsDir, "static", "skills", "slaprf")
	if err := os.MkdirAll(skillDocsDir, 0o755); err != nil {
		log.Fatalf("[build-docs] mkdir %s: %v", skillDocsDir, err)
	}
	if err := os.WriteFile(filepath.Join(skillDocsDir, "SKILL.md"), []byte(specs.SkillMarkdown), 0o644); err != nil {
		log.Fatalf("[build-docs] write skills/slaprf/SKILL.md: %v", err)
	}
	if err := os.MkdirAll(fwDir, 0o755); err != nil {
		log.Fatalf("[build-docs] mkdir %s: %v", fwDir, err)
	}
	_ = os.RemoveAll(modelsDir)
	if err := os.MkdirAll(modelsDir, 0o755); err != nil {
		log.Fatalf("[build-docs] mkdir %s: %v", modelsDir, err)
	}
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		log.Fatalf("[build-docs] mkdir %s: %v", dataDir, err)
	}
	tutorialsDir := filepath.Join(filepath.Dir(*webDir), "tutorials")
	tutorialsSrc := filepath.Join(*webDir, "src", "data", "tutorials.json")
	if _, err := os.Stat(filepath.Join(tutorialsDir, "catalog.json")); err == nil {
		if err := tutorialspec.SyncPublicCatalogs(tutorialsDir, tutorialsSrc, filepath.Join(dataDir, "tutorials.json")); err != nil {
			log.Fatalf("[build-docs] sync tutorials catalog from %s: %v", tutorialsDir, err)
		}
	} else if _, err := os.Stat(tutorialsSrc); err == nil {
		mustCopy(tutorialsSrc, filepath.Join(dataDir, "tutorials.json"))
	}

	flasherJS, err := devbundle.BundleDocsFlasher(*webDir)
	if err != nil {
		log.Fatalf("[build-docs] bundle docs_flasher.ts failed: %v", err)
	}
	jsPath := filepath.Join(jsDir, "docs-flasher.js")
	if err := os.WriteFile(jsPath, flasherJS, 0o644); err != nil {
		log.Fatalf("[build-docs] write %s: %v", jsPath, err)
	}
	log.Printf("[build-docs] Bundled %s (%d bytes)", jsPath, len(flasherJS))

	voiceTesterJS, err := devbundle.BundleDocsVoiceTester(*webDir)
	if err != nil {
		log.Fatalf("[build-docs] bundle docs_voice_tester.ts failed: %v", err)
	}
	vtJSPath := filepath.Join(jsDir, "docs-voice-tester.js")
	if err := os.WriteFile(vtJSPath, voiceTesterJS, 0o644); err != nil {
		log.Fatalf("[build-docs] write %s: %v", vtJSPath, err)
	}
	log.Printf("[build-docs] Bundled %s (%d bytes)", vtJSPath, len(voiceTesterJS))

	caseViewerJS, err := devbundle.BundleDocsCaseViewer(*webDir)
	if err != nil {
		log.Fatalf("[build-docs] bundle docs_case_viewer.ts failed: %v", err)
	}
	cvJSPath := filepath.Join(jsDir, "docs-case-viewer.js")
	if err := os.WriteFile(cvJSPath, caseViewerJS, 0o644); err != nil {
		log.Fatalf("[build-docs] write %s: %v", cvJSPath, err)
	}
	log.Printf("[build-docs] Bundled %s (%d bytes)", cvJSPath, len(caseViewerJS))

	gatecamViewerJS, err := devbundle.BundleDocsGateCamViewer(*webDir)
	if err != nil {
		log.Fatalf("[build-docs] bundle docs_gatecam_viewer.ts failed: %v", err)
	}
	gcJSPath := filepath.Join(jsDir, "docs-gatecam-viewer.js")
	if err := os.WriteFile(gcJSPath, gatecamViewerJS, 0o644); err != nil {
		log.Fatalf("[build-docs] write %s: %v", gcJSPath, err)
	}
	log.Printf("[build-docs] Bundled %s (%d bytes)", gcJSPath, len(gatecamViewerJS))

	dspChartJS, err := devbundle.BundleDocsDspChart(*webDir)
	if err != nil {
		log.Fatalf("[build-docs] bundle docs_dsp_chart.ts failed: %v", err)
	}
	dspJSPath := filepath.Join(jsDir, "docs-dsp-chart.js")
	if err := os.WriteFile(dspJSPath, dspChartJS, 0o644); err != nil {
		log.Fatalf("[build-docs] write %s: %v", dspJSPath, err)
	}
	log.Printf("[build-docs] Bundled %s (%d bytes)", dspJSPath, len(dspChartJS))

	stageGateCamBenchmarks(filepath.Dir(*webDir), *docsDir, dataDir)

	caseModels, _ := filepath.Glob(filepath.Join(filepath.Dir(*webDir), "cases", "*", "slaprf-case-*.3mf"))
	previewModels, _ := filepath.Glob(filepath.Join(filepath.Dir(*webDir), "cases", "*", "preview", "slaprf-case-*.3mf"))
	for _, srcModel := range append(caseModels, previewModels...) {
		name := filepath.Base(srcModel)
		mustCopy(srcModel, filepath.Join(modelsDir, name))
		log.Printf("[build-docs] Staged 3D model %s", name)
	}

	flasherCSS := buildShadowFlasherCSS(*webDir, *docsDir)
	cssPath := filepath.Join(jsDir, "docs-flasher.css")
	if err := os.WriteFile(cssPath, []byte(flasherCSS), 0o644); err != nil {
		log.Fatalf("[build-docs] write %s: %v", cssPath, err)
	}
	log.Printf("[build-docs] Built %s (%d bytes)", cssPath, len(flasherCSS))

	if !*skipFirmware {
		usbSrc := filepath.Join(*webDir, "firmware", firmware.ImageName)
		usbDst := filepath.Join(fwDir, firmware.ImageName)
		if _, err := os.Stat(usbSrc); err == nil {
			mustCopy(usbSrc, usbDst)
			log.Printf("[build-docs] Staged %s", firmware.ImageName)
		} else {
			if err := os.WriteFile(usbDst, firmware.SyntheticBase(), 0o644); err != nil {
				log.Fatalf("[build-docs] write placeholder %s: %v", usbDst, err)
			}
			log.Printf("[build-docs] Staged synthetic placeholder %s", firmware.ImageName)
		}

		for _, optName := range firmware.OptionalImageNames() {
			optSrc := filepath.Join(*webDir, "firmware", optName)
			if _, err := os.Stat(optSrc); err == nil {
				mustCopy(optSrc, filepath.Join(fwDir, optName))
				log.Printf("[build-docs] Staged %s", optName)
			}
		}
	}

	if *outDir != "" {
		absOut, err := filepath.Abs(*outDir)
		if err != nil {
			absOut = *outDir
		}
		cmd := exec.Command("hugo", "--source", *docsDir, "--destination", absOut, "--baseURL", *baseURL)
		cmd.Stdout = os.Stdout
		cmd.Stderr = os.Stderr
		if err := cmd.Run(); err != nil {
			log.Fatalf("[build-docs] hugo build failed: %v", err)
		}
		if *skipFirmware {
			_ = os.RemoveAll(filepath.Join(absOut, "firmware"))
		}
		for _, unwanted := range []string{
			"site.webmanifest",
			"favicon.ico",
			"favicon-16x16.png",
			"favicon-32x32.png",
			"apple-touch-icon.png",
			"android-chrome-192x192.png",
			"android-chrome-512x512.png",
			filepath.Join("images", "logo.svg"),
		} {
			_ = os.Remove(filepath.Join(absOut, unwanted))
		}
		_ = os.Remove(filepath.Join(absOut, "categories"))
		_ = os.Remove(filepath.Join(absOut, "tags"))
		log.Printf("[build-docs] Built Hugo docs into %s", absOut)

		if strings.TrimSpace(*siteRoot) != "" {
			urlCount, err := WriteRootRobotsTXT(*siteRoot, filepath.Join(absOut, "sitemap.xml"), canonicalSiteOrigin)
			if err != nil {
				log.Fatalf("[build-docs] write root robots.txt: %v", err)
			}
			log.Printf("[build-docs] Wrote %s/robots.txt -> /docs/sitemap.xml (%d docs URLs)", *siteRoot, urlCount)
		}
	}
}

type sitemapURLSet struct {
	XMLName xml.Name       `xml:"http://www.sitemaps.org/schemas/sitemap/0.9 urlset"`
	URLs    []sitemapEntry `xml:"url"`
}

type sitemapEntry struct {
	Loc     string `xml:"loc"`
	LastMod string `xml:"lastmod,omitempty"`
}

// WriteRootRobotsTXT validates Hugo's `<docs>/sitemap.xml` (ensuring only `/docs/` URLs are indexed),
// removes any legacy `<siteRoot>/sitemap.xml`, and writes `<siteRoot>/robots.txt` pointing solely to `/docs/sitemap.xml`.
func WriteRootRobotsTXT(siteRoot, docsSitemapPath, origin string) (int, error) {
	origin = strings.TrimRight(strings.TrimSpace(origin), "/")
	if err := os.MkdirAll(siteRoot, 0o755); err != nil {
		return 0, err
	}
	_ = os.Remove(filepath.Join(siteRoot, "sitemap.xml"))

	raw, err := os.ReadFile(docsSitemapPath)
	if err != nil {
		return 0, fmt.Errorf("read %s: %w", docsSitemapPath, err)
	}
	var parsed sitemapURLSet
	if err := xml.Unmarshal(raw, &parsed); err != nil {
		return 0, fmt.Errorf("parse %s: %w", docsSitemapPath, err)
	}
	docsPrefix := origin + "/docs/"
	count := 0
	for _, e := range parsed.URLs {
		loc := strings.TrimSpace(e.Loc)
		if loc == "" {
			continue
		}
		if !strings.HasPrefix(loc, docsPrefix) {
			return 0, fmt.Errorf("docs sitemap entry %q is outside %s", loc, docsPrefix)
		}
		count++
	}
	if count == 0 {
		return 0, fmt.Errorf("docs sitemap %s contains 0 URLs", docsSitemapPath)
	}

	robots := fmt.Sprintf("User-agent: *\nAllow: /\nDisallow: /preview/\n\nSitemap: %s/docs/sitemap.xml\n", origin)
	if err := os.WriteFile(filepath.Join(siteRoot, "robots.txt"), []byte(robots), 0o644); err != nil {
		return 0, err
	}
	return count, nil
}

func buildShadowFlasherCSS(webDir, docsDir string) string {
	appStyleFiles := []string{"tokens.css", "base.css", "components.css", "layout.css", "views.css"}
	var sb strings.Builder
	for _, name := range appStyleFiles {
		raw, err := os.ReadFile(filepath.Join(webDir, "styles", name))
		if err != nil {
			log.Fatalf("[build-docs] read style %s: %v", name, err)
		}
		s := string(raw)
		s = strings.ReplaceAll(s, ":root {", ":host, .docs-flasher-theme-root {")
		s = strings.ReplaceAll(s, `html[data-theme="light"]`, `.docs-flasher-theme-root[data-theme="light"]`)
		sb.WriteString(s)
		sb.WriteString("\n")
	}

	modalCSSPath := filepath.Join(docsDir, "assets", "css", "docs-flasher-modal.css")
	modalCSS, err := os.ReadFile(modalCSSPath)
	if err != nil {
		log.Fatalf("[build-docs] read modal style %s: %v", modalCSSPath, err)
	}
	sb.Write(modalCSS)
	sb.WriteString("\n")
	return sb.String()
}

func mustCopy(src, dst string) {
	in, err := os.Open(src)
	if err != nil {
		log.Fatalf("open %s: %v", src, err)
	}
	defer in.Close()
	out, err := os.Create(dst)
	if err != nil {
		log.Fatalf("create %s: %v", dst, err)
	}
	defer out.Close()
	if _, err := io.Copy(out, in); err != nil {
		log.Fatalf("copy %s -> %s: %v", src, dst, err)
	}
}

type benchmarkDatasetEntry struct {
	Label     string `json:"label"`
	Src       string `json:"src"`
	Simulated bool   `json:"simulated"`
}

type publishedFieldRunSummary struct {
	File             string  `json:"file"`
	Label            string  `json:"label"`
	Src              string  `json:"src"`
	FPS              int     `json:"fps"`
	ValidPasses      int     `json:"validPasses"`
	LapCount         int     `json:"lapCount"`
	MeanLapDeltaMs   float64 `json:"meanLapDeltaMs"`
	StdLapDeltaMs    float64 `json:"stdLapDeltaMs"`
	P95AbsLapDeltaMs float64 `json:"p95AbsLapDeltaMs"`
	MaxAbsLapDeltaMs float64 `json:"maxAbsLapDeltaMs"`
	MeanBiasMs       float64 `json:"meanBiasMs"`
	StdBiasMs        float64 `json:"stdBiasMs"`
	ReleaseTag       string  `json:"releaseTag,omitempty"`
	TimerLabel       string  `json:"timerLabel,omitempty"`
}

func stageGateCamBenchmarks(repoRoot, docsDir, dataDir string) {
	benchOutDir := filepath.Join(docsDir, "static", "benchmarks")
	_ = os.RemoveAll(benchOutDir)
	if err := os.MkdirAll(benchOutDir, 0o755); err != nil {
		log.Fatalf("[build-docs] mkdir %s: %v", benchOutDir, err)
	}

	customLabels := make(map[string]string)
	manifestPath := filepath.Join(repoRoot, "benchmarks", "manifest.json")
	if raw, err := os.ReadFile(manifestPath); err == nil {
		_ = json.Unmarshal(raw, &customLabels)
	}

	var datasets []benchmarkDatasetEntry
	var fieldRuns []publishedFieldRunSummary
	fieldZips, _ := filepath.Glob(filepath.Join(repoRoot, "benchmarks", "*.zip"))
	sort.Strings(fieldZips)
	for _, srcZip := range fieldZips {
		base := filepath.Base(srcZip)
		mustCopy(srcZip, filepath.Join(benchOutDir, base))
		label := customLabels[base]
		if strings.TrimSpace(label) == "" {
			label = humanizeBenchmarkName(base)
		}
		datasets = append(datasets, benchmarkDatasetEntry{
			Label:     label,
			Src:       "benchmarks/" + base,
			Simulated: false,
		})
		if summary, ok := parseFieldRunSummary(srcZip, base, label); ok {
			fieldRuns = append(fieldRuns, summary)
		}
		log.Printf("[build-docs] Staged field benchmark %s (%q)", base, label)
	}

	remotePath := filepath.Join(repoRoot, "benchmarks", "remote_runs.json")
	if rawRemote, rErr := os.ReadFile(remotePath); rErr == nil {
		var remoteRuns []publishedFieldRunSummary
		if uErr := json.Unmarshal(rawRemote, &remoteRuns); uErr != nil {
			log.Fatalf("[build-docs] parse %s: %v", remotePath, uErr)
		}
		for _, rr := range remoteRuns {
			if strings.TrimSpace(rr.Src) == "" || strings.TrimSpace(rr.Label) == "" {
				continue
			}
			if strings.TrimSpace(rr.File) == "" {
				rr.File = filepath.Base(rr.Src)
			}
			fieldRuns = append(fieldRuns, rr)
			datasets = append(datasets, benchmarkDatasetEntry{
				Label:     rr.Label,
				Src:       rr.Src,
				Simulated: false,
			})
			log.Printf("[build-docs] Registered remote field benchmark %s -> %s", rr.Label, rr.Src)
		}
	}

	// Only fall back to generating the synthetic demo walkthrough if no real field runs are registered yet.
	if len(datasets) == 0 {
		simBytes, err := gatecam.GenerateSimulatedWalkthroughZIP()
		if err != nil {
			log.Fatalf("[build-docs] generate simulated GateCam walkthrough: %v", err)
		}
		const simName = "gatecam-simulated-walkthrough.zip"
		if err := os.WriteFile(filepath.Join(benchOutDir, simName), simBytes, 0o644); err != nil {
			log.Fatalf("[build-docs] write %s: %v", simName, err)
		}
		datasets = append(datasets, benchmarkDatasetEntry{
			Label:     "Demo Pack (Simulated 120 FPS)",
			Src:       "benchmarks/" + simName,
			Simulated: true,
		})
		log.Printf("[build-docs] Generated %s (%d bytes)", simName, len(simBytes))
	}

	manifestJSON, err := json.MarshalIndent(map[string]any{
		"fieldRuns": fieldRuns,
		"datasets":  datasets,
	}, "", "  ")
	if err != nil {
		log.Fatalf("[build-docs] marshal benchmarks.json: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dataDir, "benchmarks.json"), append(manifestJSON, '\n'), 0o644); err != nil {
		log.Fatalf("[build-docs] write benchmarks.json: %v", err)
	}
}

func parseFieldRunSummary(zipPath, baseName, label string) (publishedFieldRunSummary, bool) {
	zr, err := zip.OpenReader(zipPath)
	if err != nil {
		return publishedFieldRunSummary{}, false
	}
	defer zr.Close()

	for _, f := range zr.File {
		if f.Name != "gatecam-report.json" {
			continue
		}
		rc, oErr := f.Open()
		if oErr != nil {
			return publishedFieldRunSummary{}, false
		}
		raw, _ := io.ReadAll(io.LimitReader(rc, 8<<20))
		_ = rc.Close()

		var rep struct {
			Camera struct {
				TargetFPS int `json:"targetFps"`
			} `json:"camera"`
			CamInfo struct {
				ActualFPS float64 `json:"actualFps"`
			} `json:"camInfo"`
			Provenance gatecam.SlapRFProvenance `json:"provenance"`
			Sync       struct {
				Provenance gatecam.SlapRFProvenance `json:"provenance"`
			} `json:"sync"`
			Stats gatecam.SessionStats `json:"stats"`
		}
		if json.Unmarshal(raw, &rep) != nil {
			return publishedFieldRunSummary{}, false
		}
		fps := int(math.Round(rep.CamInfo.ActualFPS))
		if fps <= 0 {
			fps = rep.Camera.TargetFPS
		}
		if fps <= 0 {
			fps = 120
		}
		prov := rep.Provenance
		if prov.ReleaseTag == "" {
			prov = rep.Sync.Provenance
		}
		return publishedFieldRunSummary{
			File:             baseName,
			Label:            label,
			Src:              "benchmarks/" + baseName,
			FPS:              fps,
			ValidPasses:      rep.Stats.ValidPasses,
			LapCount:         rep.Stats.LapCount,
			MeanLapDeltaMs:   rep.Stats.MeanLapDeltaMs,
			StdLapDeltaMs:    rep.Stats.StdLapDeltaMs,
			P95AbsLapDeltaMs: rep.Stats.P95AbsLapDeltaMs,
			MaxAbsLapDeltaMs: rep.Stats.MaxAbsLapDeltaMs,
			MeanBiasMs:       rep.Stats.MeanBiasMs,
			StdBiasMs:        rep.Stats.StdBiasMs,
			ReleaseTag:       prov.ReleaseTag,
			TimerLabel:       prov.TimerLabel,
		}, true
	}
	return publishedFieldRunSummary{}, false
}

func humanizeBenchmarkName(filename string) string {
	stem := strings.TrimSuffix(filename, filepath.Ext(filename))
	parts := strings.FieldsFunc(stem, func(r rune) bool { return r == '-' || r == '_' })
	for i, p := range parts {
		low := strings.ToLower(p)
		switch low {
		case "fps":
			parts[i] = "FPS"
		case "poe":
			parts[i] = "PoE"
		case "ble":
			parts[i] = "BLE"
		case "usb":
			parts[i] = "USB"
		case "rf":
			parts[i] = "RF"
		default:
			if len(p) > 0 {
				parts[i] = strings.ToUpper(p[:1]) + p[1:]
			}
		}
	}
	if len(parts) == 0 {
		return filename
	}
	return strings.Join(parts, " ")
}
