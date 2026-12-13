package gatecam

import (
	"bytes"
	"image"
	"image/color"
	"image/jpeg"
	"math"
	"runtime"
	"sort"
	"sync"
)

// CapturedMJPGFrame holds one raw MJPG (or pre-decoded 640xH NV12) frame and its kernel/hardware
// sensor capture metadata sliced from a circular ring buffer for retrospective crossing analysis.
type CapturedMJPGFrame struct {
	JPEG                 []byte
	NV12                 []byte // Optional bi-planar Y + UV (macOS AVFoundation 420f zero-decode fast path)
	NV12Width            int
	NV12Height           int
	EncodeNV12JPEG       func(nv12 []byte, w, h int) []byte
	SensorTimestampNs    int64
	ExposureTimeNs       int64
	RollingShutterSkewNs int64
	CaptureWidth         int
	CaptureHeight        int
}

type rawMotionBlob struct {
	cx640   float64
	cy640   float64
	bx640   float64
	by640   float64
	bw640   float64
	bh640   float64
	area640 int
}

// AnalyzeMJPGBurst runs multi-core pure-Go JPEG luma extraction, zero-warmup temporal-median
// background subtraction (with per-pixel outdoor shimmer rejection), morphological open/close,
// connected-component blob extraction, and smart entry-to-exit span trimming on a burst of MJPG frames.
func AnalyzeMJPGBurst(rawFrames []CapturedMJPGFrame, req LookbackRequest) ([]FrameObservation, error) {
	n := len(rawFrames)
	if n == 0 {
		return nil, nil
	}

	const gridW = 320
	srcW := rawFrames[0].CaptureWidth
	srcH := rawFrames[0].CaptureHeight
	if srcW <= 0 || srcH <= 0 {
		if cfg, err := jpeg.DecodeConfig(bytes.NewReader(rawFrames[0].JPEG)); err == nil && cfg.Width > 0 && cfg.Height > 0 {
			srcW = cfg.Width
			srcH = cfg.Height
		} else {
			srcW = 1280
			srcH = 720
		}
	}
	gridH := (gridW*srcH + srcW/2) / srcW
	if gridH < 120 {
		gridH = 180
	}
	refW := 640
	refH := gridH * 2
	pixels := gridW * gridH

	// 1. Decode all MJPG frames in parallel across CPU cores directly into 320xH 8-bit YCbCr planes.
	planes := make([][]uint8, n)
	workers := runtime.NumCPU()
	if workers < 2 {
		workers = 2
	}
	if workers > n {
		workers = n
	}

	var idxMu sync.Mutex
	nextIdx := 0
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				idxMu.Lock()
				i := nextIdx
				nextIdx++
				idxMu.Unlock()
				if i >= n {
					return
				}
				var ycbcr []uint8
				var err error
				rf := &rawFrames[i]
				if len(rf.NV12) >= rf.NV12Width*rf.NV12Height && rf.NV12Width > 0 && rf.NV12Height > 0 {
					ycbcr = downsampleNV12ToYCbCrGrid(rf.NV12, rf.NV12Width, rf.NV12Height, gridW, gridH)
				} else {
					ycbcr, err = decodeJPEGToYCbCrGrid(rf.JPEG, gridW, gridH)
				}
				if err == nil && len(ycbcr) == pixels*3 {
					planes[i] = ycbcr
				}
			}
		}()
	}
	wg.Wait()

	// Collect valid decoded frame indices (guarding against any truncated USB frame)
	validFrames := make([]CapturedMJPGFrame, 0, n)
	validPlanes := make([][]uint8, 0, n)
	for i := 0; i < n; i++ {
		if len(planes[i]) == pixels*3 {
			validFrames = append(validFrames, rawFrames[i])
			validPlanes = append(validPlanes, planes[i])
		}
	}
	n = len(validFrames)
	if n == 0 {
		return nil, nil
	}

	frameBlobs, fgMasks := segmentYCbCrMotionBlobs(validPlanes, gridW, gridH, refW, refH, req.Sensitivity, false)

	// 4. Find nearest frame to t_RF and trim to smart entry-to-exit active flight span.
	rfSensorNs := req.RFSensorNs
	if rfSensorNs <= 0 {
		rfSensorNs = (req.StartSensorNs + req.EndSensorNs) / 2
	}
	rfIdx := 0
	bestRfDiff := int64(math.MaxInt64)
	tsSlice := make([]int64, n)
	for i := 0; i < n; i++ {
		tsSlice[i] = validFrames[i].SensorTimestampNs
		d := tsSlice[i] - rfSensorNs
		if d < 0 {
			d = -d
		}
		if d < bestRfDiff {
			bestRfDiff = d
			rfIdx = i
		}
	}

	keepStart, keepEnd := findSmartActiveSpanGo(
		frameBlobs,
		tsSlice,
		rfIdx,
		req.Gate,
		float64(refW),
		float64(refH),
	)

	keptCount := keepEnd - keepStart + 1
	if keptCount < 1 {
		keptCount = 1
	}
	out := make([]FrameObservation, 0, keptCount)
	wNorm := float64(refW)
	hNorm := float64(refH)

	for k := keepStart; k <= keepEnd; k++ {
		outIdx := k - keepStart
		src := validFrames[k]
		jpgBytes := src.JPEG
		if len(jpgBytes) == 0 && len(src.NV12) > 0 && src.EncodeNV12JPEG != nil {
			jpgBytes = src.EncodeNV12JPEG(src.NV12, src.NV12Width, src.NV12Height)
		}
		obs := FrameObservation{
			Index:                outIdx,
			SensorTimestampNs:    src.SensorTimestampNs,
			ExposureTimeNs:       src.ExposureTimeNs,
			RollingShutterSkewNs: src.RollingShutterSkewNs,
			FrameWidth:           refW,
			FrameHeight:          refH,
			JPEG:                 jpgBytes,
		}
		if len(fgMasks[k]) == pixels {
			obs.MaskJPEG = encodeGrayMaskJPEG(fgMasks[k], gridW, gridH)
		}

		cands := frameBlobs[k]
		if len(cands) > 0 {
			p := cands[0]
			obs.HasBlob = true
			obs.BlobCX = round4(p.cx640 / wNorm)
			obs.BlobCY = round4(p.cy640 / hNorm)
			obs.BlobBoxX = round4(p.bx640 / wNorm)
			obs.BlobBoxY = round4(p.by640 / hNorm)
			obs.BlobBoxW = round4(p.bw640 / wNorm)
			obs.BlobBoxH = round4(p.bh640 / hNorm)
			obs.BlobAreaPx = p.area640

			obs.Candidates = make([]BlobCandidate, len(cands))
			for ci, rb := range cands {
				obs.Candidates[ci] = BlobCandidate{
					CX:     round4(rb.cx640 / wNorm),
					CY:     round4(rb.cy640 / hNorm),
					BoxX:   round4(rb.bx640 / wNorm),
					BoxY:   round4(rb.by640 / hNorm),
					BoxW:   round4(rb.bw640 / wNorm),
					BoxH:   round4(rb.bh640 / hNorm),
					AreaPx: rb.area640,
				}
			}
		}
		out = append(out, obs)
	}

	return out, nil
}

// ExtractMotionCandidatesFromJPEGs decodes stored pass frame JPEGs (allowing nil entries for purged frames)
// and extracts sensitive YCbCr + temporal-difference foreground motion candidates in normalized [0..1] coordinates.
func ExtractMotionCandidatesFromJPEGs(jpegs [][]byte, sensitivity float64) [][]BlobCandidate {
	total := len(jpegs)
	if total == 0 {
		return nil
	}
	const gridW = 320
	srcW, srcH := 640, 360
	for _, jb := range jpegs {
		if len(jb) > 0 {
			if cfg, err := jpeg.DecodeConfig(bytes.NewReader(jb)); err == nil && cfg.Width > 0 && cfg.Height > 0 {
				srcW, srcH = cfg.Width, cfg.Height
				break
			}
		}
	}
	gridH := (gridW*srcH + srcW/2) / srcW
	if gridH < 120 {
		gridH = 180
	}
	refW := 640
	refH := gridH * 2
	pixels := gridW * gridH

	validMap := make([]int, 0, total)
	validPlanes := make([][]uint8, 0, total)
	for i, jb := range jpegs {
		if len(jb) == 0 {
			continue
		}
		if pl, err := decodeJPEGToYCbCrGrid(jb, gridW, gridH); err == nil && len(pl) == pixels*3 {
			validMap = append(validMap, i)
			validPlanes = append(validPlanes, pl)
		}
	}
	out := make([][]BlobCandidate, total)
	if len(validPlanes) < 3 {
		return out
	}

	rawBlobs, _ := segmentYCbCrMotionBlobs(validPlanes, gridW, gridH, refW, refH, sensitivity, true)
	wNorm := float64(refW)
	hNorm := float64(refH)
	for vi, origIdx := range validMap {
		rbs := rawBlobs[vi]
		if len(rbs) == 0 {
			continue
		}
		cands := make([]BlobCandidate, len(rbs))
		for ci, rb := range rbs {
			cands[ci] = BlobCandidate{
				CX:     round4(rb.cx640 / wNorm),
				CY:     round4(rb.cy640 / hNorm),
				BoxX:   round4(rb.bx640 / wNorm),
				BoxY:   round4(rb.by640 / hNorm),
				BoxW:   round4(rb.bw640 / wNorm),
				BoxH:   round4(rb.bh640 / hNorm),
				AreaPx: rb.area640,
			}
		}
		out[origIdx] = cands
	}
	return out
}

func ycbcrColorDiff(y, cb, cr, my, mcb, mcr uint8) int {
	dy := int(y) - int(my)
	if dy < 0 {
		dy = -dy
	}
	dcb := int(cb) - int(mcb)
	if dcb < 0 {
		dcb = -dcb
	}
	dcr := int(cr) - int(mcr)
	if dcr < 0 {
		dcr = -dcr
	}
	cMax := dcb
	if dcr > cMax {
		cMax = dcr
	}
	return dy + (cMax*5)/4
}

func segmentYCbCrMotionBlobs(
	validPlanes [][]uint8,
	gridW, gridH, refW, refH int,
	sensitivity float64,
	requireTemporalMotion bool,
) ([][]rawMotionBlob, [][]uint8) {
	n := len(validPlanes)
	pixels := gridW * gridH
	if n == 0 {
		return nil, nil
	}

	const maxBgSamples = 17
	sampleCount := maxBgSamples
	if n < sampleCount {
		sampleCount = n
	}
	sampleIdxs := make([]int, sampleCount)
	if sampleCount == 1 {
		sampleIdxs[0] = 0
	} else {
		for s := 0; s < sampleCount; s++ {
			sampleIdxs[s] = s * (n - 1) / (sampleCount - 1)
		}
	}

	bgY := make([]uint8, pixels)
	bgCb := make([]uint8, pixels)
	bgCr := make([]uint8, pixels)
	pixThresh := make([]uint8, pixels)

	sens := sensitivity
	if sens <= 0 {
		sens = 16.0
	}
	baseDelta := int(math.Round(10.0 + sens*0.55))
	if baseDelta < 8 {
		baseDelta = 8
	} else if baseDelta > 44 {
		baseDelta = 44
	}
	motionFloor := baseDelta - 3
	if motionFloor < 7 {
		motionFloor = 7
	}

	var valsY, valsCb, valsCr, devs [maxBgSamples]uint8
	mid := sampleCount / 2
	cbOff := pixels
	crOff := pixels * 2

	for p := 0; p < pixels; p++ {
		for s := 0; s < sampleCount; s++ {
			pl := validPlanes[sampleIdxs[s]]
			valsY[s] = pl[p]
			valsCb[s] = pl[cbOff+p]
			valsCr[s] = pl[crOff+p]
		}
		sortUint8Slice(valsY[:sampleCount])
		sortUint8Slice(valsCb[:sampleCount])
		sortUint8Slice(valsCr[:sampleCount])
		my, mcb, mcr := valsY[mid], valsCb[mid], valsCr[mid]
		bgY[p] = my
		bgCb[p] = mcb
		bgCr[p] = mcr

		for s := 0; s < sampleCount; s++ {
			pl := validPlanes[sampleIdxs[s]]
			d := ycbcrColorDiff(pl[p], pl[cbOff+p], pl[crOff+p], my, mcb, mcr)
			if d > 255 {
				d = 255
			}
			devs[s] = uint8(d)
		}
		sortUint8Slice(devs[:sampleCount])
		mad := int(devs[mid])
		th := baseDelta + mad*3
		if th > 90 {
			th = 90
		}
		pixThresh[p] = uint8(th)
	}

	maxAllowedArea640 := int(float64(refW*refH) * 0.22)
	frameBlobs := make([][]rawMotionBlob, n)
	fgMasks := make([][]uint8, n)

	workers := runtime.NumCPU()
	if workers < 2 {
		workers = 2
	}
	if workers > n {
		workers = n
	}

	var idxMu sync.Mutex
	nextIdx := 0
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			rawMask := make([]uint8, pixels)
			tmpA := make([]uint8, pixels)
			tmpB := make([]uint8, pixels)
			visited := make([]bool, pixels)
			queue := make([]int, 0, 1024)

			for {
				idxMu.Lock()
				i := nextIdx
				nextIdx++
				idxMu.Unlock()
				if i >= n {
					return
				}

				pl := validPlanes[i]
				var prevPl, nextPl []uint8
				if requireTemporalMotion && n >= 5 {
					pIdx := i - 2
					if pIdx < 0 {
						pIdx = i + 2
					}
					nIdx := i + 2
					if nIdx >= n {
						nIdx = i - 2
					}
					prevPl = validPlanes[pIdx]
					nextPl = validPlanes[nIdx]
				}

				fgCount := 0
				for p := 0; p < pixels; p++ {
					y, cb, cr := pl[p], pl[cbOff+p], pl[crOff+p]
					d := ycbcrColorDiff(y, cb, cr, bgY[p], bgCb[p], bgCr[p])
					if d >= int(pixThresh[p]) {
						if prevPl != nil && nextPl != nil {
							dp := ycbcrColorDiff(y, cb, cr, prevPl[p], prevPl[cbOff+p], prevPl[crOff+p])
							dn := ycbcrColorDiff(y, cb, cr, nextPl[p], nextPl[cbOff+p], nextPl[crOff+p])
							if dp < motionFloor && dn < motionFloor {
								rawMask[p] = 0
								continue
							}
						}
						rawMask[p] = 255
						fgCount++
					} else {
						rawMask[p] = 0
					}
				}

				if fgCount > pixels*35/100 {
					continue
				}

				morphErode(rawMask, tmpA, gridW, gridH, 1)
				morphDilate(tmpA, tmpB, gridW, gridH, 1)
				morphDilate(tmpB, tmpA, gridW, gridH, 2)
				morphErode(tmpA, tmpB, gridW, gridH, 2)

				maskCopy := make([]uint8, pixels)
				copy(maskCopy, tmpB)
				fgMasks[i] = maskCopy

				cands := extractConnectedBlobs(tmpB, visited, queue, gridW, gridH, maxAllowedArea640)
				frameBlobs[i] = cands
			}
		}()
	}
	wg.Wait()
	return frameBlobs, fgMasks
}

func downsampleNV12ToYCbCrGrid(nv12 []byte, srcW, srcH, dstW, dstH int) []uint8 {
	pixels := dstW * dstH
	out := make([]uint8, pixels*3)
	ySize := srcW * srcH
	hasUV := len(nv12) >= ySize+(srcW*srcH)/2
	uvBase := ySize

	for dy := 0; dy < dstH; dy++ {
		sy0 := dy * srcH / dstH
		sy1 := (dy + 1) * srcH / dstH
		if sy1 <= sy0 {
			sy1 = sy0 + 1
		}
		if sy1-sy0 > 4 {
			sy1 = sy0 + 4
		}
		rowOff := dy * dstW
		for dx := 0; dx < dstW; dx++ {
			sx0 := dx * srcW / dstW
			sx1 := (dx + 1) * srcW / dstW
			if sx1 <= sx0 {
				sx1 = sx0 + 1
			}
			if sx1-sx0 > 4 {
				sx1 = sx0 + 4
			}
			sum := 0
			cnt := 0
			for sy := sy0; sy < sy1; sy++ {
				base := sy * srcW
				for sx := sx0; sx < sx1; sx++ {
					sum += int(nv12[base+sx])
					cnt++
				}
			}
			idx := rowOff + dx
			out[idx] = uint8((sum + cnt/2) / cnt)
			if hasUV {
				uvX := (sx0 / 2) * 2
				uvY := sy0 / 2
				uvIdx := uvBase + uvY*srcW + uvX
				if uvIdx+1 < len(nv12) {
					out[pixels+idx] = nv12[uvIdx]
					out[pixels*2+idx] = nv12[uvIdx+1]
				} else {
					out[pixels+idx] = 128
					out[pixels*2+idx] = 128
				}
			} else {
				out[pixels+idx] = 128
				out[pixels*2+idx] = 128
			}
		}
	}
	return out
}

func decodeJPEGToYCbCrGrid(jpg []byte, dstW, dstH int) ([]uint8, error) {
	img, err := jpeg.Decode(bytes.NewReader(jpg))
	if err != nil {
		return nil, err
	}
	b := img.Bounds()
	srcW := b.Dx()
	srcH := b.Dy()
	if srcW <= 0 || srcH <= 0 {
		return nil, image.ErrFormat
	}
	pixels := dstW * dstH
	out := make([]uint8, pixels*3)

	if ycbcr, ok := img.(*image.YCbCr); ok {
		yPlane := ycbcr.Y
		cbPlane := ycbcr.Cb
		crPlane := ycbcr.Cr
		yStride := ycbcr.YStride
		cStride := ycbcr.CStride
		for dy := 0; dy < dstH; dy++ {
			sy0 := dy * srcH / dstH
			sy1 := (dy + 1) * srcH / dstH
			if sy1 <= sy0 {
				sy1 = sy0 + 1
			}
			if sy1-sy0 > 4 {
				sy1 = sy0 + 4
			}
			syMid := (sy0 + sy1) / 2
			rowOff := dy * dstW
			for dx := 0; dx < dstW; dx++ {
				sx0 := dx * srcW / dstW
				sx1 := (dx + 1) * srcW / dstW
				if sx1 <= sx0 {
					sx1 = sx0 + 1
				}
				if sx1-sx0 > 4 {
					sx1 = sx0 + 4
				}
				sum := 0
				cnt := 0
				for sy := sy0; sy < sy1; sy++ {
					base := sy * yStride
					for sx := sx0; sx < sx1; sx++ {
						sum += int(yPlane[base+sx])
						cnt++
					}
				}
				idx := rowOff + dx
				out[idx] = uint8((sum + cnt/2) / cnt)
				cOff := ycbcr.COffset(b.Min.X+(sx0+sx1)/2, b.Min.Y+syMid)
				if cOff >= 0 && cOff < len(cbPlane) && cOff < len(crPlane) {
					out[pixels+idx] = cbPlane[cOff]
					out[pixels*2+idx] = crPlane[cOff]
				} else if cStride > 0 {
					out[pixels+idx] = 128
					out[pixels*2+idx] = 128
				}
			}
		}
		return out, nil
	}

	for dy := 0; dy < dstH; dy++ {
		sy := b.Min.Y + (dy*srcH+srcH/(2*dstH))/dstH
		if sy >= b.Max.Y {
			sy = b.Max.Y - 1
		}
		rowOff := dy * dstW
		for dx := 0; dx < dstW; dx++ {
			sx := b.Min.X + (dx*srcW+srcW/(2*dstW))/dstW
			if sx >= b.Max.X {
				sx = b.Max.X - 1
			}
			r, g, bl, _ := img.At(sx, sy).RGBA()
			yy, cb, cr := color.RGBToYCbCr(uint8(r>>8), uint8(g>>8), uint8(bl>>8))
			idx := rowOff + dx
			out[idx] = yy
			out[pixels+idx] = cb
			out[pixels*2+idx] = cr
		}
	}
	return out, nil
}

func sortUint8Slice(a []uint8) {
	for i := 1; i < len(a); i++ {
		v := a[i]
		j := i - 1
		for j >= 0 && a[j] > v {
			a[j+1] = a[j]
			j--
		}
		a[j+1] = v
	}
}

func morphErode(src, dst []uint8, w, h, rad int) {
	for y := 0; y < h; y++ {
		y0 := y - rad
		if y0 < 0 {
			y0 = 0
		}
		y1 := y + rad
		if y1 >= h {
			y1 = h - 1
		}
		rowOff := y * w
		for x := 0; x < w; x++ {
			if src[rowOff+x] == 0 {
				dst[rowOff+x] = 0
				continue
			}
			x0 := x - rad
			if x0 < 0 {
				x0 = 0
			}
			x1 := x + rad
			if x1 >= w {
				x1 = w - 1
			}
			allOn := uint8(255)
			for yy := y0; yy <= y1 && allOn != 0; yy++ {
				rBase := yy * w
				for xx := x0; xx <= x1; xx++ {
					if src[rBase+xx] == 0 {
						allOn = 0
						break
					}
				}
			}
			dst[rowOff+x] = allOn
		}
	}
}

func morphDilate(src, dst []uint8, w, h, rad int) {
	for i := range dst {
		dst[i] = 0
	}
	for y := 0; y < h; y++ {
		rowOff := y * w
		for x := 0; x < w; x++ {
			if src[rowOff+x] == 0 {
				continue
			}
			y0 := y - rad
			if y0 < 0 {
				y0 = 0
			}
			y1 := y + rad
			if y1 >= h {
				y1 = h - 1
			}
			x0 := x - rad
			if x0 < 0 {
				x0 = 0
			}
			x1 := x + rad
			if x1 >= w {
				x1 = w - 1
			}
			for yy := y0; yy <= y1; yy++ {
				rBase := yy * w
				for xx := x0; xx <= x1; xx++ {
					dst[rBase+xx] = 255
				}
			}
		}
	}
}

func extractConnectedBlobs(mask []uint8, visited []bool, queue []int, w, h, maxAllowedArea640 int) []rawMotionBlob {
	for i := range visited {
		visited[i] = false
	}
	var cands []rawMotionBlob
	// Each 320x180 pixel represents 2x2 = 4 pixels in 640x360 solver space.
	for y := 0; y < h; y++ {
		rowOff := y * w
		for x := 0; x < w; x++ {
			start := rowOff + x
			if mask[start] == 0 || visited[start] {
				continue
			}
			queue = queue[:0]
			queue = append(queue, start)
			visited[start] = true

			area := 0
			sumX := 0
			sumY := 0
			minX, maxX := x, x
			minY, maxY := y, y

			for head := 0; head < len(queue); head++ {
				cur := queue[head]
				cy := cur / w
				cx := cur - cy*w
				area++
				sumX += cx
				sumY += cy
				if cx < minX {
					minX = cx
				}
				if cx > maxX {
					maxX = cx
				}
				if cy < minY {
					minY = cy
				}
				if cy > maxY {
					maxY = cy
				}

				y0 := cy - 1
				if y0 < 0 {
					y0 = 0
				}
				y1 := cy + 1
				if y1 >= h {
					y1 = h - 1
				}
				x0 := cx - 1
				if x0 < 0 {
					x0 = 0
				}
				x1 := cx + 1
				if x1 >= w {
					x1 = w - 1
				}
				for ny := y0; ny <= y1; ny++ {
					nbBase := ny * w
					for nx := x0; nx <= x1; nx++ {
						nb := nbBase + nx
						if mask[nb] != 0 && !visited[nb] {
							visited[nb] = true
							queue = append(queue, nb)
						}
					}
				}
			}

			area640 := area * 4
			if area640 >= 22 && area640 <= maxAllowedArea640 {
				cx640 := (float64(sumX)/float64(area) + 0.5) * 2.0
				cy640 := (float64(sumY)/float64(area) + 0.5) * 2.0
				bx640 := float64(minX) * 2.0
				by640 := float64(minY) * 2.0
				bw640 := float64(maxX-minX+1) * 2.0
				bh640 := float64(maxY-minY+1) * 2.0
				cands = append(cands, rawMotionBlob{
					cx640:   cx640,
					cy640:   cy640,
					bx640:   bx640,
					by640:   by640,
					bw640:   bw640,
					bh640:   bh640,
					area640: area640,
				})
			}
		}
	}

	if len(cands) > 1 {
		sort.Slice(cands, func(i, j int) bool {
			return cands[i].area640 > cands[j].area640
		})
		if len(cands) > 6 {
			cands = cands[:6]
		}
	}
	return cands
}

func findSmartActiveSpanGo(
	frameBlobs [][]rawMotionBlob,
	slicedTs []int64,
	rfIdx int,
	gate GateLine,
	refW, refH float64,
) (int, int) {
	n := len(frameBlobs)
	if n <= 1 {
		if n <= 0 {
			return 0, 0
		}
		return 0, n - 1
	}

	p1x, p1y, tx, ty, segLen, nx, ny := GateNormalPx(gate, refW, refH)
	corridorHalfPx := math.Max(145.0, gate.BandHalfWidthNorm*refW*1.6)

	bestEnter := -1
	bestExit := -1
	bestScore := -1e9

	for i := 0; i < n; i++ {
		cands := frameBlobs[i]
		for _, seed := range cands {
			rx := seed.cx640 - p1x
			ry := seed.cy640 - p1y
			along := rx*tx + ry*ty
			d0 := rx*nx + ry*ny
			if seed.area640 < 40 || math.Abs(d0) > 45.0 || along < -0.25*segLen || along > 1.25*segLen {
				continue
			}

			enterIdx := i
			curX, curY, curD, minD := seed.cx640, seed.cy640, d0, d0
			count := 1
			miss := 0
			for b := i - 1; b >= 0 && miss < 6; b-- {
				rad := 52.0 + 22.0*float64(miss)
				if math.Abs(curD) <= 68.0 {
					rad = 105.0 + 22.0*float64(miss)
				}
				match := pickNearestMotionBlob(frameBlobs[b], curX, curY, rad)
				if match != nil {
					md := (match.cx640-p1x)*nx + (match.cy640-p1y)*ny
					if curD-md >= -6.0 {
						curX, curY, curD = match.cx640, match.cy640, md
						if md < minD {
							minD = md
						}
						enterIdx = b
						count++
						miss = 0
						continue
					}
				}
				miss++
			}

			exitIdx := i
			curX, curY, curD = seed.cx640, seed.cy640, d0
			maxD := d0
			miss = 0
			for f := i + 1; f < n && miss < 6; f++ {
				rad := 52.0 + 22.0*float64(miss)
				if math.Abs(curD) <= 68.0 {
					rad = 105.0 + 22.0*float64(miss)
				}
				match := pickNearestMotionBlob(frameBlobs[f], curX, curY, rad)
				if match != nil {
					md := (match.cx640-p1x)*nx + (match.cy640-p1y)*ny
					if md-curD >= -6.0 {
						curX, curY, curD = match.cx640, match.cy640, md
						if md > maxD {
							maxD = md
						}
						exitIdx = f
						count++
						miss = 0
						continue
					}
				}
				miss++
			}

			advance := maxD - minD
			straddles := minD <= 6.0 && maxD >= -6.0 && advance >= math.Min(corridorHalfPx*0.15, 16.0)
			if !straddles || count < 4 {
				continue
			}

			rfDistMs := math.Abs(float64(slicedTs[i]-slicedTs[rfIdx])) / 1e6
			if rfDistMs > 650.0 {
				continue
			}
			score := 600.0 - rfDistMs*0.4 + math.Min(120.0, float64(count)*2.5) + math.Min(100.0, advance*0.25)
			if score > bestScore {
				bestScore = score
				bestEnter = enterIdx
				bestExit = exitIdx
			}
		}
	}

	const maxKeptFrames = 320
	if bestEnter >= 0 && bestExit >= bestEnter {
		pad := 16
		rfPad := 20
		s := bestEnter - pad
		if rfIdx-rfPad < s {
			s = rfIdx - rfPad
		}
		if s < 0 {
			s = 0
		}
		e := bestExit + pad
		if rfIdx+rfPad > e {
			e = rfIdx + rfPad
		}
		if e >= n {
			e = n - 1
		}
		for e-s+1 > maxKeptFrames {
			leftExcess := bestEnter - s
			rightExcess := e - bestExit
			if leftExcess >= rightExcess && s < bestEnter {
				s++
			} else if e > bestExit {
				e--
			} else {
				e--
				if e-s+1 > maxKeptFrames {
					s++
				}
			}
		}
		return s, e
	}

	half := 110
	s := rfIdx - half
	if s < 0 {
		s = 0
	}
	e := rfIdx + half
	if e >= n {
		e = n - 1
	}
	return s, e
}

func pickNearestMotionBlob(cands []rawMotionBlob, tx, ty, maxDist float64) *rawMotionBlob {
	var best *rawMotionBlob
	bestDist := maxDist
	for i := range cands {
		d := math.Hypot(cands[i].cx640-tx, cands[i].cy640-ty)
		if d <= bestDist {
			bestDist = d
			best = &cands[i]
		}
	}
	return best
}

func encodeGrayMaskJPEG(mask []uint8, w, h int) []byte {
	img := &image.Gray{
		Pix:    mask,
		Stride: w,
		Rect:   image.Rect(0, 0, w, h),
	}
	// Ensure color.GrayModel compatibility
	_ = color.Gray{}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 72}); err != nil {
		return nil
	}
	return buf.Bytes()
}
