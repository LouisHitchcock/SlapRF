export type AiOrbVisualMode = "idle" | "listening" | "thinking" | "speaking";

const VERT_SRC = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = a_pos;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

// Volumetric Siri-style multi-lobe refractive plasma sphere shader (premultiplied alpha)
const FRAG_SRC = `
precision highp float;
varying vec2 v_uv;
uniform float u_time;
uniform float u_energy;
uniform float u_mode; // 0=idle, 1=listening, 2=thinking, 3=speaking

mat2 rot(float a) {
  float c = cos(a), s = sin(a);
  return mat2(c, -s, s, c);
}

// Smooth volumetric gyroid / caustic field for liquid-light ribbons
float gyroid(vec3 p) {
  return dot(sin(p), cos(p.yzx));
}

float plasmaField(vec3 p, float t, float speed) {
  float acc = 0.0;
  float amp = 0.55;
  vec3 q = p;
  for (int i = 0; i < 4; i++) {
    q.xy = rot(t * speed * 0.35 + float(i) * 1.1) * q.xy;
    q.yz = rot(t * speed * 0.27 - float(i) * 0.8) * q.yz;
    acc += abs(gyroid(q)) * amp;
    q *= 1.82;
    amp *= 0.52;
  }
  return acc;
}

void main() {
  vec2 p = v_uv;
  float dist = length(p);

  // Smooth mode weights
  float isListen = 1.0 - clamp(abs(u_mode - 1.0), 0.0, 1.0);
  float isThink  = 1.0 - clamp(abs(u_mode - 2.0), 0.0, 1.0);
  float isSpeak  = 1.0 - clamp(abs(u_mode - 3.0), 0.0, 1.0);
  float isIdle   = 1.0 - clamp(u_mode, 0.0, 1.0);

  float speed = 0.72 + isListen * 1.35 + isThink * 2.35 + isSpeak * 1.25;
  float t = u_time;

  // Living breathing radius + organic multi-harmonic voice deformation
  float angle = atan(p.y, p.x);
  float breathe = 0.022 * sin(t * 1.75) + 0.012 * cos(t * 2.6);
  float lobeWave =
    sin(angle * 3.0 + t * 3.4) * 0.45 +
    cos(angle * 5.0 - t * 4.8) * 0.32 +
    sin(angle * 2.0 - t * 2.2) * 0.23;
  float deformAmp = u_energy * (0.085 * isListen + 0.065 * isSpeak + 0.03 * isThink);
  float radius = 0.67 + breathe + u_energy * 0.045 + lobeWave * deformAmp;

  // Soft outer luminous aura
  float outerGlow = exp(-max(0.0, dist - radius * 0.86) * (5.4 - u_energy * 1.35));
  outerGlow *= smoothstep(1.0, 0.66, dist);

  vec3 cCyan    = vec3(0.16, 0.80, 1.00);
  vec3 cIndigo  = vec3(0.33, 0.36, 0.98);
  vec3 cMagenta = vec3(0.95, 0.24, 0.66);
  vec3 cMint    = vec3(0.14, 0.92, 0.76);
  vec3 cAmber   = vec3(1.00, 0.56, 0.22);

  // Shift palette subtly by state (Listening: electric cyan/magenta, Thinking: indigo/amber vortex, Speaking: aurora mint/cyan/violet)
  vec3 auraBase =
    cCyan * (0.42 + 0.35 * sin(t * 1.1 + angle)) +
    cMagenta * (0.38 + 0.35 * cos(t * 0.9 - angle * 2.0)) +
    cMint * (0.25 * isSpeak + 0.18 * isListen) +
    cAmber * (0.28 * isThink);

  vec3 col = auraBase * outerGlow * (0.36 + 0.48 * u_energy + 0.18 * isThink);
  float alpha = outerGlow * (0.34 + 0.38 * u_energy + 0.14 * isThink);

  // Inside 3D glass & plasma sphere
  float edgeSoft = 0.028;
  float sphereMask = smoothstep(radius + edgeSoft, radius - edgeSoft, dist);
  if (sphereMask > 0.001) {
    vec2 sp = p / max(0.001, radius);
    float r2 = clamp(dot(sp, sp), 0.0, 1.0);
    float z = sqrt(1.0 - r2);
    vec3 normal = normalize(vec3(sp, z));

    // Twist coordinates faster in Thinking mode for an orbital vortex feel
    vec3 samplePos = normal * (2.15 + u_energy * 0.55);
    samplePos.xy = rot(t * (0.45 + isThink * 1.85) + (1.0 - z) * (1.1 + isThink * 1.6)) * samplePos.xy;

    float f1 = plasmaField(samplePos + vec3(0.0, 0.0, t * 0.38 * speed), t, speed);
    float f2 = plasmaField(samplePos * 1.28 - vec3(t * 0.31 * speed, 0.4, 0.0), t + 3.7, speed * 1.12);

    // Sharp glowing Siri light ribbons inside deep midnight glass core
    float ribbon1 = pow(clamp(1.18 - abs(f1 - 1.02) * 1.85, 0.0, 1.0), 2.4);
    float ribbon2 = pow(clamp(1.15 - abs(f2 - 0.96) * 1.95, 0.0, 1.0), 2.6);
    float corePulse = pow(clamp(z, 0.0, 1.0), 1.5) * (0.28 + 0.52 * u_energy);

    vec3 deepCore = vec3(0.04, 0.06, 0.16);
    vec3 interior = deepCore;
    interior += cIndigo * (0.48 + 0.35 * f1);
    interior += cCyan * ribbon1 * (1.25 + 0.65 * isListen + 0.45 * u_energy);
    interior += cMagenta * ribbon2 * (1.18 + 0.55 * isListen + 0.35 * isIdle);
    interior += cMint * pow(ribbon1 * ribbon2 + 0.05, 0.65) * (0.65 + 0.95 * isSpeak);
    interior += cAmber * ribbon2 * (0.85 * isThink);
    interior += vec3(0.75, 0.92, 1.0) * pow(ribbon1 * ribbon2, 1.35) * (1.2 + u_energy * 1.4);
    interior += mix(cCyan, cMagenta, 0.5 + 0.5 * sin(t * 2.0)) * corePulse * 0.55;

    // Fresnel glass rim iridescence & crisp top-left specular highlight
    float fresnel = pow(1.0 - z, 2.65);
    vec3 rimCol = mix(cCyan, cMagenta, 0.5 + 0.5 * sin(angle * 2.0 - t * 2.1));
    rimCol = mix(rimCol, cMint, 0.42 * isSpeak);
    interior += rimCol * fresnel * (0.95 + 0.55 * u_energy);

    vec3 lightDir = normalize(vec3(-0.42, 0.52, 0.74));
    float spec = pow(max(0.0, dot(normal, lightDir)), 26.0);
    interior += vec3(0.95, 0.98, 1.0) * spec * 0.52;

    // Tone-map gently so intense audio peaks look luminous without harsh clipping
    interior = interior / (1.0 + interior * 0.24);

    col = mix(col, interior, sphereMask);
    alpha = max(alpha, sphereMask * 0.97);
  }

  // Output premultiplied alpha
  gl_FragColor = vec4(col * alpha, alpha);
}
`;

const MODE_TO_NUM: Record<AiOrbVisualMode, number> = {
  idle: 0,
  listening: 1,
  thinking: 2,
  speaking: 3,
};

/**
 * Renders the 60 FPS Siri-style living WebGL volumetric plasma orb, automatically
 * falling back to multi-layered 2D Canvas gradients if WebGL is unavailable and
 * pausing its `requestAnimationFrame` loop whenever hidden.
 */
export class AiOrbRenderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly sampleLevel: () => { mode: AiOrbVisualMode; level: number };
  private gl: WebGLRenderingContext | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;
  private program: WebGLProgram | null = null;
  private vbo: WebGLBuffer | null = null;
  private uTime: WebGLUniformLocation | null = null;
  private uEnergy: WebGLUniformLocation | null = null;
  private uMode: WebGLUniformLocation | null = null;

  private rafId = 0;
  private running = false;
  private startAt = typeof performance !== "undefined" ? performance.now() : Date.now();
  private smoothEnergy = 0.06;
  private smoothMode = 0;
  private lastPixelW = 0;
  private lastPixelH = 0;

  constructor(
    canvas: HTMLCanvasElement,
    sampleLevel: () => { mode: AiOrbVisualMode; level: number }
  ) {
    this.canvas = canvas;
    this.sampleLevel = sampleLevel;
    this.initContext();
  }

  private initContext(): void {
    try {
      const gl =
        (this.canvas.getContext("webgl", {
          alpha: true,
          antialias: true,
          premultipliedAlpha: true,
          powerPreference: "low-power",
        }) as WebGLRenderingContext | null) ??
        (this.canvas.getContext("experimental-webgl", {
          alpha: true,
          antialias: true,
          premultipliedAlpha: true,
        }) as WebGLRenderingContext | null);

      if (gl) {
        const vs = this.compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
        const fs = this.compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
        if (vs && fs) {
          const prog = gl.createProgram();
          if (prog) {
            gl.attachShader(prog, vs);
            gl.attachShader(prog, fs);
            gl.linkProgram(prog);
            if (gl.getProgramParameter(prog, gl.LINK_STATUS)) {
              const buf = gl.createBuffer();
              gl.bindBuffer(gl.ARRAY_BUFFER, buf);
              gl.bufferData(
                gl.ARRAY_BUFFER,
                new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
                gl.STATIC_DRAW
              );
              const posLoc = gl.getAttribLocation(prog, "a_pos");
              gl.enableVertexAttribArray(posLoc);
              gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

              this.gl = gl;
              this.program = prog;
              this.vbo = buf;
              this.uTime = gl.getUniformLocation(prog, "u_time");
              this.uEnergy = gl.getUniformLocation(prog, "u_energy");
              this.uMode = gl.getUniformLocation(prog, "u_mode");
              return;
            }
            gl.deleteProgram(prog);
          }
        }
      }
    } catch {
      // Fall back to 2D Canvas
    }

    try {
      this.ctx2d = this.canvas.getContext("2d");
    } catch {
      this.ctx2d = null;
    }
  }

  private compileShader(gl: WebGLRenderingContext, type: number, src: string): WebGLShader | null {
    const sh = gl.createShader(type);
    if (!sh) return null;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  }

  public setRunning(active: boolean): void {
    if (active === this.running) return;
    this.running = active;
    if (!active) {
      if (this.rafId) {
        window.cancelAnimationFrame(this.rafId);
        this.rafId = 0;
      }
      return;
    }
    this.renderFrame();
  }

  private syncCanvasResolution(): void {
    const dpr = Math.min(2.5, (typeof window !== "undefined" && window.devicePixelRatio) || 1);
    const cssW = this.canvas.clientWidth || 76;
    const cssH = this.canvas.clientHeight || 76;
    const pw = Math.max(64, Math.round(cssW * dpr));
    const ph = Math.max(64, Math.round(cssH * dpr));
    if (pw !== this.lastPixelW || ph !== this.lastPixelH) {
      this.lastPixelW = pw;
      this.lastPixelH = ph;
      this.canvas.width = pw;
      this.canvas.height = ph;
      if (this.gl) {
        this.gl.viewport(0, 0, pw, ph);
      }
    }
  }

  private renderFrame = (): void => {
    if (!this.running) return;
    if (typeof document !== "undefined" && document.hidden) {
      this.rafId = window.requestAnimationFrame(this.renderFrame);
      return;
    }

    this.syncCanvasResolution();
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    const tSec = (now - this.startAt) * 0.001;
    const { mode, level } = this.sampleLevel();
    const targetMode = MODE_TO_NUM[mode];
    const targetEnergy = Math.max(0, Math.min(1, level));

    // Fast attack, organic smooth release
    const energyAlpha = targetEnergy > this.smoothEnergy ? 0.34 : 0.12;
    this.smoothEnergy += (targetEnergy - this.smoothEnergy) * energyAlpha;
    this.smoothMode += (targetMode - this.smoothMode) * 0.16;

    if (this.gl && this.program) {
      const gl = this.gl;
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.useProgram(this.program);
      if (this.uTime) gl.uniform1f(this.uTime, tSec);
      if (this.uEnergy) gl.uniform1f(this.uEnergy, this.smoothEnergy);
      if (this.uMode) gl.uniform1f(this.uMode, this.smoothMode);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    } else if (this.ctx2d) {
      this.render2DFallback(this.ctx2d, tSec, mode, this.smoothEnergy);
    }

    this.rafId = window.requestAnimationFrame(this.renderFrame);
  };

  private render2DFallback(
    ctx: CanvasRenderingContext2D,
    t: number,
    mode: AiOrbVisualMode,
    energy: number
  ): void {
    const w = this.canvas.width;
    const h = this.canvas.height;
    const cx = w * 0.5;
    const cy = h * 0.5;
    const r = Math.min(w, h) * (0.33 + 0.03 * Math.sin(t * 2) + energy * 0.04);

    ctx.clearRect(0, 0, w, h);

    // Outer glow
    const halo = ctx.createRadialGradient(cx, cy, r * 0.4, cx, cy, r * 1.45);
    halo.addColorStop(0, "rgba(56, 189, 248, 0.35)");
    halo.addColorStop(0.55, mode === "speaking" ? "rgba(45, 212, 191, 0.22)" : "rgba(168, 85, 247, 0.22)");
    halo.addColorStop(1, "rgba(0, 0, 0, 0)");
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(cx, cy, r * 1.45, 0, Math.PI * 2);
    ctx.fill();

    // Core sphere
    const ox = cx + Math.cos(t * 2.2) * r * 0.24;
    const oy = cy + Math.sin(t * 1.8) * r * 0.24;
    const core = ctx.createRadialGradient(ox, oy, r * 0.08, cx, cy, r);
    core.addColorStop(0, "#bae6fd");
    core.addColorStop(0.35, mode === "thinking" ? "#818cf8" : "#38bdf8");
    core.addColorStop(0.72, "#c026d3");
    core.addColorStop(1, "#1e1b4b");
    ctx.fillStyle = core;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();
  }

  public destroy(): void {
    this.setRunning(false);
    if (this.gl) {
      if (this.vbo) this.gl.deleteBuffer(this.vbo);
      if (this.program) this.gl.deleteProgram(this.program);
      this.gl = null;
    }
    this.ctx2d = null;
  }
}
