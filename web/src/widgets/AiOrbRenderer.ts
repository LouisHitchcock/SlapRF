export type AiOrbVisualMode = "idle" | "listening" | "thinking" | "speaking";

export interface AiOrbFrameState {
  mode: AiOrbVisualMode;
  level: number;
  bars?: Float32Array;
}

const RING_SAMPLES = 64;
const INNER_WAVE_BARS = 5;

function isLightTheme(): boolean {
  return (
    typeof document !== "undefined" &&
    document.documentElement.getAttribute("data-theme") === "light"
  );
}

function drawGear(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  outerR: number,
  innerR: number,
  holeR: number,
  teeth: number,
  angle: number,
  strokeStyle: string,
  lineW: number
): void {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(angle);
  ctx.beginPath();
  const step = (Math.PI * 2) / (teeth * 2);
  for (let i = 0; i < teeth * 2; i++) {
    const a0 = i * step;
    const a1 = a0 + step * 0.55;
    const r = i % 2 === 0 ? outerR : innerR;
    const x0 = Math.cos(a0) * r;
    const y0 = Math.sin(a0) * r;
    const x1 = Math.cos(a1) * r;
    const y1 = Math.sin(a1) * r;
    if (i === 0) ctx.moveTo(x0, y0);
    else ctx.lineTo(x0, y0);
    ctx.lineTo(x1, y1);
  }
  ctx.closePath();
  ctx.strokeStyle = strokeStyle;
  ctx.lineWidth = lineW;
  ctx.lineJoin = "round";
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(0, 0, holeR, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
}

/**
 * Subtle, non-distracting 2D HiDPI Microphone Circle & Morphing Ring renderer:
 *
 * - Stationary, theme-matched solid circular interior (never swirls or flashes rainbow colors).
 * - Outer contour ring stays thin & quiet while `idle`, breathes gently while `listening`,
 *   rotates as a segmented orbital ring with interlocking center gears while `thinking`,
 *   and morphs into a smooth organic multi-harmonic voice contour while `speaking`.
 * - Suspends its `requestAnimationFrame` loop completely while `idle` (`0%` background CPU/GPU).
 */
export class AiOrbRenderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly sampleState: () => AiOrbFrameState;
  private readonly ctx: CanvasRenderingContext2D | null;
  private running = false;
  private disposed = false;
  private rafId = 0;
  private smoothLevel = 0;
  private readonly smoothBars = new Float32Array(INNER_WAVE_BARS);
  private themeObserver: MutationObserver | null = null;

  constructor(canvas: HTMLCanvasElement, sampleState: () => AiOrbFrameState) {
    this.canvas = canvas;
    this.sampleState = sampleState;
    this.ctx = typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;

    if (typeof MutationObserver === "function" && typeof document !== "undefined") {
      this.themeObserver = new MutationObserver(() => {
        if (this.running && !this.rafId) {
          this.renderFrame(performance.now());
        }
      });
      this.themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme"],
      });
    }
  }

  public setRunning(active: boolean): void {
    if (this.disposed) return;
    if (this.running === active) {
      if (active) this.kick();
      return;
    }
    this.running = active;
    if (active) {
      this.kick();
    } else if (this.rafId) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
  }

  /** Triggers animation/redraw whenever mode or audio state changes. */
  public kick(): void {
    if (this.disposed || !this.running) return;
    if (!this.rafId && typeof window !== "undefined") {
      this.rafId = window.requestAnimationFrame(this.tick);
    }
  }

  public destroy(): void {
    this.disposed = true;
    this.running = false;
    if (this.rafId && typeof window !== "undefined") {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    this.themeObserver?.disconnect();
    this.themeObserver = null;
  }

  private tick = (nowMs: number): void => {
    this.rafId = 0;
    if (this.disposed || !this.running) return;
    const keepAnimating = this.renderFrame(nowMs);
    if (keepAnimating && this.running && !this.disposed) {
      this.rafId = window.requestAnimationFrame(this.tick);
    }
  };

  private renderFrame(nowMs: number): boolean {
    const ctx = this.ctx;
    if (!ctx) return false;

    const state = this.sampleState();
    const light = isLightTheme();
    const dpr = Math.min(2, (typeof window !== "undefined" && window.devicePixelRatio) || 1);
    const cssSize = 68;
    const pxSize = Math.round(cssSize * dpr);
    if (this.canvas.width !== pxSize || this.canvas.height !== pxSize) {
      this.canvas.width = pxSize;
      this.canvas.height = pxSize;
    }

    ctx.clearRect(0, 0, pxSize, pxSize);

    const cx = pxSize * 0.5;
    const cy = pxSize * 0.5;
    const discR = 21.5 * dpr;
    const ringBaseR = 25.5 * dpr;
    const t = nowMs * 0.001;

    const targetLevel = Math.max(0, Math.min(1, state.level || 0));
    const attack = targetLevel > this.smoothLevel ? 0.32 : 0.14;
    this.smoothLevel += (targetLevel - this.smoothLevel) * attack;
    const lvl = this.smoothLevel;

    // 1. Outer Morphing / Orbital Ring
    if (state.mode === "idle") {
      ctx.beginPath();
      ctx.arc(cx, cy, ringBaseR, 0, Math.PI * 2);
      ctx.strokeStyle = light ? "rgba(100, 116, 139, 0.30)" : "rgba(148, 163, 184, 0.28)";
      ctx.lineWidth = 1.2 * dpr;
      ctx.stroke();
    } else if (state.mode === "thinking") {
      // Calm revolving 3-segment orbital ring around the stationary disc
      const segments = 3;
      const segSpan = (Math.PI * 2) / segments;
      const rot = t * 1.35;
      ctx.strokeStyle = light ? "rgba(71, 85, 105, 0.62)" : "rgba(203, 213, 225, 0.58)";
      ctx.lineWidth = 1.55 * dpr;
      ctx.lineCap = "round";
      for (let s = 0; s < segments; s++) {
        const a0 = rot + s * segSpan + 0.18;
        const a1 = rot + (s + 1) * segSpan - 0.24;
        ctx.beginPath();
        ctx.arc(cx, cy, ringBaseR, a0, a1);
        ctx.stroke();
      }
    } else {
      // Listening or Speaking: smooth organic multi-harmonic contour ring (ChatGPT voice ring style)
      const isSpeaking = state.mode === "speaking";
      const baseAmp = isSpeaking ? (1.1 + lvl * 3.2) * dpr : (0.65 + lvl * 2.5) * dpr;
      const breathe = (isSpeaking ? 0.8 : 0.5) * dpr * Math.sin(t * 2.4);

      ctx.beginPath();
      for (let i = 0; i <= RING_SAMPLES; i++) {
        const theta = ((i % RING_SAMPLES) / RING_SAMPLES) * Math.PI * 2;
        const wave =
          0.52 * Math.sin(theta * 3 + t * (isSpeaking ? 3.2 : 2.5)) +
          0.31 * Math.cos(theta * 4 - t * (isSpeaking ? 2.4 : 1.9)) +
          0.17 * Math.sin(theta * 5 + t * 4.1);
        const r = ringBaseR + breathe + baseAmp * wave;
        const x = cx + Math.cos(theta) * r;
        const y = cy + Math.sin(theta) * r;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.strokeStyle = light
        ? isSpeaking
          ? "rgba(30, 41, 59, 0.74)"
          : "rgba(51, 65, 85, 0.68)"
        : isSpeaking
          ? "rgba(226, 232, 240, 0.82)"
          : "rgba(203, 213, 225, 0.76)";
      ctx.lineWidth = (isSpeaking ? 1.7 : 1.55) * dpr;
      ctx.lineJoin = "round";
      ctx.stroke();
    }

    // 2. Stationary Fixed Interior Circle
    ctx.beginPath();
    ctx.arc(cx, cy, discR, 0, Math.PI * 2);
    ctx.fillStyle = light ? "#f8fafc" : "#151a23";
    ctx.fill();
    ctx.strokeStyle = light ? "rgba(15, 23, 42, 0.12)" : "rgba(255, 255, 255, 0.10)";
    ctx.lineWidth = 1 * dpr;
    ctx.stroke();

    // 3. Center State Indicator (Idle uses DOM SVG mic icon; Active modes draw crisp vector indicators)
    const fgColor = light ? "#1e293b" : "#e2e8f0";
    const fgMuted = light ? "rgba(30, 41, 59, 0.72)" : "rgba(226, 232, 240, 0.78)";

    if (state.mode === "listening") {
      // 5 rounded vertical waveform bars inside the stationary circle
      const barW = 2.4 * dpr;
      const gap = 2.3 * dpr;
      const totalW = INNER_WAVE_BARS * barW + (INNER_WAVE_BARS - 1) * gap;
      const startX = cx - totalW * 0.5;
      const maxH = 18 * dpr;
      const minH = 3.4 * dpr;

      ctx.fillStyle = fgColor;
      for (let i = 0; i < INNER_WAVE_BARS; i++) {
        let raw = 0.2;
        if (state.bars && state.bars.length >= INNER_WAVE_BARS) {
          const srcIdx = Math.floor((i / (INNER_WAVE_BARS - 1)) * (state.bars.length - 1));
          raw = state.bars[srcIdx];
        } else {
          const centerWeight = 1 - 0.45 * Math.abs(i - 2) / 2;
          raw = Math.min(1, (0.22 + lvl * 0.85) * centerWeight * (0.7 + 0.3 * Math.sin(t * 9 + i * 1.1)));
        }
        const cur = this.smoothBars[i];
        const next = cur + (raw - cur) * (raw > cur ? 0.44 : 0.2);
        this.smoothBars[i] = next;

        const h = Math.max(minH, Math.min(maxH, minH + next * (maxH - minH)));
        const x = startX + i * (barW + gap);
        const y = cy - h * 0.5;
        const rad = barW * 0.5;
        ctx.beginPath();
        if (typeof ctx.roundRect === "function") {
          ctx.roundRect(x, y, barW, h, rad);
        } else {
          ctx.rect(x, y, barW, h);
        }
        ctx.fill();
      }
      return true;
    }

    if (state.mode === "thinking") {
      // Two subtle interlocking gears meshing smoothly inside the stationary circle
      const g1x = cx - 3.6 * dpr;
      const g1y = cy - 2.8 * dpr;
      const g2x = cx + 5.2 * dpr;
      const g2y = cy + 4.2 * dpr;
      drawGear(ctx, g1x, g1y, 6.2 * dpr, 4.7 * dpr, 2.0 * dpr, 7, t * 1.15, fgColor, 1.25 * dpr);
      drawGear(
        ctx,
        g2x,
        g2y,
        4.6 * dpr,
        3.4 * dpr,
        1.4 * dpr,
        5,
        -t * (1.15 * (7 / 5)) + 0.32,
        fgMuted,
        1.15 * dpr
      );
      return true;
    }

    if (state.mode === "speaking") {
      // Smooth 4-bar voice cadence pulse inside the stationary circle
      const count = 4;
      const barW = 2.3 * dpr;
      const gap = 2.6 * dpr;
      const totalW = count * barW + (count - 1) * gap;
      const startX = cx - totalW * 0.5;
      const maxH = 15.5 * dpr;
      const minH = 3.2 * dpr;

      ctx.fillStyle = fgColor;
      for (let i = 0; i < count; i++) {
        const phase = t * 6.8 + i * 1.15;
        const env = 0.35 + 0.65 * Math.max(0.18, lvl);
        const amp = env * (0.55 + 0.45 * Math.sin(phase));
        const h = Math.max(minH, Math.min(maxH, minH + amp * (maxH - minH)));
        const x = startX + i * (barW + gap);
        const y = cy - h * 0.5;
        ctx.beginPath();
        if (typeof ctx.roundRect === "function") {
          ctx.roundRect(x, y, barW, h, barW * 0.5);
        } else {
          ctx.rect(x, y, barW, h);
        }
        ctx.fill();
      }
      return true;
    }

    // Idle: static frame rendered once, pause rAF loop until state changes!
    return false;
  }
}
