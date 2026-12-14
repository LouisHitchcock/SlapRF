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

/**
 * Subtle, non-distracting 2D HiDPI Microphone Circle & Morphing Ring renderer:
 *
 * - Stationary, theme-matched solid circular interior (never swirls rainbow colors).
 * - **Idle**: Thin, quiet static outer ring + centered DOM microphone icon (`0%` background CPU/GPU).
 * - **Listening (Recording user)**: Organic morphing outer ring + **red** recording waveform inside.
 * - **Thinking**: Same smooth organic morphing outer ring + smooth centered **spinner** inside.
 * - **Speaking (Replying)**: Same smooth organic morphing outer ring + **blue** voice waveform inside.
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

    // 1. Outer Ring: static & thin while idle; smooth organic multi-harmonic contour across listening, thinking & speaking
    if (state.mode === "idle") {
      ctx.beginPath();
      ctx.arc(cx, cy, ringBaseR, 0, Math.PI * 2);
      ctx.strokeStyle = light ? "rgba(100, 116, 139, 0.30)" : "rgba(148, 163, 184, 0.28)";
      ctx.lineWidth = 1.2 * dpr;
      ctx.stroke();
    } else {
      const isSpeaking = state.mode === "speaking";
      const isListening = state.mode === "listening";
      const baseAmp = isSpeaking
        ? (1.1 + lvl * 3.1) * dpr
        : isListening
          ? (0.75 + lvl * 2.6) * dpr
          : 1.55 * dpr;
      const breathe = (isSpeaking ? 0.75 : 0.55) * dpr * Math.sin(t * 2.5);
      const speedScale = state.mode === "thinking" ? 0.92 : isSpeaking ? 1.05 : 0.88;

      ctx.beginPath();
      for (let i = 0; i <= RING_SAMPLES; i++) {
        const theta = ((i % RING_SAMPLES) / RING_SAMPLES) * Math.PI * 2;
        const wave =
          0.52 * Math.sin(theta * 3 + t * 3.1 * speedScale) +
          0.31 * Math.cos(theta * 4 - t * 2.3 * speedScale) +
          0.17 * Math.sin(theta * 5 + t * 4.0 * speedScale);
        const r = ringBaseR + breathe + baseAmp * wave;
        const x = cx + Math.cos(theta) * r;
        const y = cy + Math.sin(theta) * r;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();

      if (isListening) {
        ctx.strokeStyle = light ? "rgba(220, 38, 38, 0.52)" : "rgba(248, 113, 113, 0.62)";
      } else if (isSpeaking) {
        ctx.strokeStyle = light ? "rgba(37, 99, 235, 0.58)" : "rgba(96, 165, 250, 0.70)";
      } else {
        ctx.strokeStyle = light ? "rgba(71, 85, 105, 0.62)" : "rgba(203, 213, 225, 0.68)";
      }
      ctx.lineWidth = 1.6 * dpr;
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

    // 3. Center State Indicator
    if (state.mode === "listening") {
      // Recording waveform in Red (#f87171 dark / #dc2626 light)
      const barW = 2.4 * dpr;
      const gap = 2.3 * dpr;
      const totalW = INNER_WAVE_BARS * barW + (INNER_WAVE_BARS - 1) * gap;
      const startX = cx - totalW * 0.5;
      const maxH = 18 * dpr;
      const minH = 3.4 * dpr;

      ctx.fillStyle = light ? "#dc2626" : "#f87171";
      for (let i = 0; i < INNER_WAVE_BARS; i++) {
        let raw = 0.2;
        if (state.bars && state.bars.length >= INNER_WAVE_BARS) {
          const srcIdx = Math.floor((i / (INNER_WAVE_BARS - 1)) * (state.bars.length - 1));
          raw = state.bars[srcIdx];
        } else {
          const centerWeight = 1 - (0.45 * Math.abs(i - 2)) / 2;
          raw = Math.min(
            1,
            (0.22 + lvl * 0.85) * centerWeight * (0.7 + 0.3 * Math.sin(t * 9 + i * 1.1))
          );
        }
        const cur = this.smoothBars[i];
        const next = cur + (raw - cur) * (raw > cur ? 0.44 : 0.2);
        this.smoothBars[i] = next;

        const h = Math.max(minH, Math.min(maxH, minH + next * (maxH - minH)));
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

    if (state.mode === "thinking") {
      // Clean centered spinning indicator inside the stationary circle
      const spinR = 7.4 * dpr;
      const trackColor = light ? "rgba(100, 116, 139, 0.20)" : "rgba(148, 163, 184, 0.18)";
      const headColor = light ? "#334155" : "#e2e8f0";

      ctx.beginPath();
      ctx.arc(cx, cy, spinR, 0, Math.PI * 2);
      ctx.strokeStyle = trackColor;
      ctx.lineWidth = 1.9 * dpr;
      ctx.stroke();

      const rot = t * 4.4;
      const sweep = Math.PI * (0.62 + 0.28 * Math.sin(t * 2.6));
      ctx.beginPath();
      ctx.arc(cx, cy, spinR, rot, rot + sweep);
      ctx.strokeStyle = headColor;
      ctx.lineWidth = 2.0 * dpr;
      ctx.lineCap = "round";
      ctx.stroke();
      return true;
    }

    if (state.mode === "speaking") {
      // Assistant reply waveform in Blue (#60a5fa dark / #2563eb light)
      const barW = 2.4 * dpr;
      const gap = 2.3 * dpr;
      const totalW = INNER_WAVE_BARS * barW + (INNER_WAVE_BARS - 1) * gap;
      const startX = cx - totalW * 0.5;
      const maxH = 17.5 * dpr;
      const minH = 3.4 * dpr;

      ctx.fillStyle = light ? "#2563eb" : "#60a5fa";
      for (let i = 0; i < INNER_WAVE_BARS; i++) {
        const centerWeight = 1 - (0.38 * Math.abs(i - 2)) / 2;
        const phase = t * 7.2 + i * 1.05;
        const env = (0.32 + 0.68 * Math.max(0.18, lvl)) * centerWeight;
        const amp = env * (0.52 + 0.48 * Math.sin(phase));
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

    // Idle: static frame rendered once, pause rAF loop until state changes
    return false;
  }
}
