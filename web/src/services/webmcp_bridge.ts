import { ApiClient } from "./api_client";
import {
  capabilitiesSnapshot,
  resolveBackendUrl,
  subscribeCapabilities,
} from "./capabilities";
import {
  detectTimerBoardWithWebSerial,
  readXiaoC5WithWebSerial,
} from "./esptool_flasher";

export interface WebMCPToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface WebMCPToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: WebMCPToolAnnotations;
}

export interface WebMCPToolDefinition extends WebMCPToolSpec {
  execute: (input: Record<string, unknown>, client?: unknown) => Promise<unknown>;
}

export interface ModelContextLike {
  registerTool?: (
    tool: WebMCPToolDefinition,
    options?: { signal?: AbortSignal }
  ) => void | Promise<void>;
  unregisterTool?: (name: string) => void | Promise<void>;
  provideContext?: (options: { tools: WebMCPToolDefinition[] }) => void | Promise<void>;
  clearContext?: () => void | Promise<void>;
}

export interface WebMCPStatus {
  available: boolean;
  scope: "document" | "navigator" | "none";
  registeredCount: number;
  catalogCount: number;
  toolNames: string[];
  mcpEndpointUrl: string;
  lastToolCall: {
    name: string;
    atMs: number;
    ok: boolean;
  } | null;
  error: string | null;
}

interface McpRpcResponse {
  jsonrpc: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface EsptoolWindowHook {
  ports: () => Promise<string>;
  read: (opts?: { index?: number }) => Promise<string>;
  flash: (opts?: {
    index?: number;
    role?: "hub" | "spoke";
    label?: string;
    keepFingerprint?: boolean;
    fingerprint?: string;
    hubLink?: "usb" | "ble";
  }) => Promise<string>;
  erase: (opts?: { index?: number }) => Promise<string>;
}

declare global {
  interface Window {
    __slaprfWebMCP?: {
      status: () => WebMCPStatus;
      refresh: () => Promise<WebMCPStatus>;
      listTools: () => Promise<WebMCPToolSpec[]>;
      callTool: (name: string, args?: Record<string, unknown>) => Promise<unknown>;
    };
  }
}

let currentStatus: WebMCPStatus = {
  available: false,
  scope: "none",
  registeredCount: 0,
  catalogCount: 0,
  toolNames: [],
  mcpEndpointUrl: "",
  lastToolCall: null,
  error: null,
};

const statusListeners = new Set<(status: WebMCPStatus) => void>();

export function webMCPStatusSnapshot(): WebMCPStatus {
  return {
    ...currentStatus,
    toolNames: [...currentStatus.toolNames],
    lastToolCall: currentStatus.lastToolCall ? { ...currentStatus.lastToolCall } : null,
  };
}

export function subscribeWebMCPStatus(fn: (status: WebMCPStatus) => void): () => void {
  statusListeners.add(fn);
  return () => statusListeners.delete(fn);
}

function emitStatus(patch: Partial<WebMCPStatus>): void {
  currentStatus = {
    ...currentStatus,
    ...patch,
  };
  const snap = webMCPStatusSnapshot();
  statusListeners.forEach((fn) => {
    try {
      fn(snap);
    } catch {
      /* ignore listener errors */
    }
  });
}

export function detectBrowserModelContext(): {
  ctx: ModelContextLike | null;
  scope: "document" | "navigator" | "none";
} {
  if (typeof document !== "undefined") {
    const docCtx = (document as unknown as { modelContext?: ModelContextLike }).modelContext;
    if (docCtx && (typeof docCtx.registerTool === "function" || typeof docCtx.provideContext === "function")) {
      return { ctx: docCtx, scope: "document" };
    }
  }
  if (typeof navigator !== "undefined") {
    const navCtx = (navigator as unknown as { modelContext?: ModelContextLike }).modelContext;
    if (navCtx && (typeof navCtx.registerTool === "function" || typeof navCtx.provideContext === "function")) {
      return { ctx: navCtx, scope: "navigator" };
    }
  }
  return { ctx: null, scope: "none" };
}

export function resolvePublicMcpEndpointUrl(): string {
  const caps = capabilitiesSnapshot();
  if (!caps.portable) {
    return "http://127.0.0.1:8090/mcp";
  }
  const base = caps.backendBaseUrl
    ? caps.backendBaseUrl.replace(/\/+$/, "")
    : typeof window !== "undefined"
      ? window.location.origin.replace(/\/+$/, "")
      : "http://127.0.0.1:8090";
  return `${base}/mcp`;
}

/**
 * Bridges SlapRF's complete Go / WASM MCP server (`POST /mcp`) directly into Chrome's W3C WebMCP API
 * (`document.modelContext` / `navigator.modelContext`) so Gemini in Chrome and browser-native AI agents
 * can control 100% of SlapRF for free without a paid AI subscription.
 */
export class WebMCPBridge {
  private readonly api: ApiClient;
  private mcpSessionId = "";
  private rpcSeq = 1;
  private regAbort: AbortController | null = null;
  private registeredNames: string[] = [];
  private cachedCatalog: WebMCPToolSpec[] = [];
  private refreshing: Promise<WebMCPStatus> | null = null;

  constructor(api: ApiClient) {
    this.api = api;
  }

  public start(): () => void {
    void this.refreshRegistration();
    const unsubCaps = subscribeCapabilities(() => {
      this.mcpSessionId = "";
      void this.refreshRegistration();
    });

    if (typeof window !== "undefined") {
      window.__slaprfWebMCP = {
        status: () => webMCPStatusSnapshot(),
        refresh: () => this.refreshRegistration(),
        listTools: async () => {
          if (this.cachedCatalog.length === 0) {
            await this.fetchToolCatalog();
          }
          return this.cachedCatalog.map((t) => ({ ...t }));
        },
        callTool: (name: string, args: Record<string, unknown> = {}) =>
          this.executeTool(name, args, undefined),
      };
    }

    return () => {
      unsubCaps();
      this.teardownRegisteredTools();
    };
  }

  private teardownRegisteredTools(): void {
    const { ctx } = detectBrowserModelContext();
    if (this.regAbort) {
      this.regAbort.abort();
      this.regAbort = null;
    }
    if (ctx && typeof ctx.unregisterTool === "function" && this.registeredNames.length > 0) {
      for (const name of this.registeredNames) {
        try {
          void Promise.resolve(ctx.unregisterTool(name)).catch(() => undefined);
        } catch {
          /* ignore */
        }
      }
    }
    this.registeredNames = [];
  }

  private async postMcpRpc(method: string, params?: Record<string, unknown>): Promise<unknown> {
    const id = this.rpcSeq++;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: params ?? {},
    });
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
    };
    if (this.mcpSessionId) {
      headers["Mcp-Session-Id"] = this.mcpSessionId;
    }

    const caps = capabilitiesSnapshot();
    let status = 500;
    let bodyText = "";
    let respSession = "";

    if (caps.portable) {
      const res = await window.fetch(resolveBackendUrl("/mcp"), {
        method: "POST",
        headers,
        body: payload,
      });
      status = res.status;
      respSession = res.headers.get("mcp-session-id") || "";
      bodyText = await res.text();
    } else {
      for (let i = 0; i < 200 && !window.slaprfWasm; i++) {
        await new Promise((r) => window.setTimeout(r, 25));
      }
      if (!window.slaprfWasm) {
        throw new Error("SlapRF WASM engine is not ready yet.");
      }
      const wasmRes = window.slaprfWasm.request("POST", "/mcp", payload, headers);
      status = wasmRes.status;
      respSession = wasmRes.headers?.["mcp-session-id"] || "";
      bodyText = wasmRes.body || "";
    }

    if (respSession) {
      this.mcpSessionId = respSession;
    }
    if (status === 404 && this.mcpSessionId && method !== "initialize") {
      // Session expired; re-initialize once transparently
      this.mcpSessionId = "";
      await this.ensureInitialized();
      return this.postMcpRpc(method, params);
    }
    if (status < 200 || status >= 300) {
      throw new Error(`MCP HTTP ${status}: ${bodyText.slice(0, 240)}`);
    }
    const parsed = JSON.parse(bodyText) as McpRpcResponse;
    if (parsed.error) {
      throw new Error(parsed.error.message || `MCP RPC error (${parsed.error.code})`);
    }
    return parsed.result;
  }

  private async ensureInitialized(): Promise<void> {
    if (this.mcpSessionId) return;
    await this.postMcpRpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: {
        name: "slaprf-webmcp-bridge",
        version: capabilitiesSnapshot().version || "web",
      },
    });
  }

  public async fetchToolCatalog(): Promise<WebMCPToolSpec[]> {
    await this.ensureInitialized();
    const res = (await this.postMcpRpc("tools/list", {})) as {
      tools?: WebMCPToolSpec[];
    };
    const tools = Array.isArray(res?.tools) ? res.tools : [];
    this.cachedCatalog = tools;
    return tools;
  }

  private async executeBrowserWebSerialFirmware(
    input: Record<string, unknown>
  ): Promise<unknown> {
    const act = String(input.action || "");
    const hook = (window as unknown as { __slaprfEsptool?: EsptoolWindowHook }).__slaprfEsptool;
    switch (act) {
      case "list_usb_ports": {
        const raw = hook ? await hook.ports() : "[]";
        return { ports: JSON.parse(raw), transport: "webserial" };
      }
      case "detect_board": {
        const detected = await detectTimerBoardWithWebSerial();
        return { ok: true, detectedBoard: detected, transport: "webserial" };
      }
      case "read_timer": {
        const readout = await readXiaoC5WithWebSerial();
        return { ok: true, timer: readout, transport: "webserial" };
      }
      case "flash_timer": {
        if (input.confirm !== true) {
          throw new Error("Flashing ESP32-C5 timer firmware is destructive; pass confirm: true.");
        }
        if (!hook) {
          throw new Error("WebSerial esptool flasher is not initialized.");
        }
        const raw = await hook.flash({
          role: input.role === "spoke" ? "spoke" : "hub",
          label: typeof input.timerLabel === "string" ? input.timerLabel : undefined,
          keepFingerprint: typeof input.keepFingerprint === "boolean" ? input.keepFingerprint : true,
          fingerprint: typeof input.fingerprint === "string" ? input.fingerprint : undefined,
          hubLink: input.hubLink === "ble" ? "ble" : "usb",
        });
        const parsed = JSON.parse(raw) as { ok: boolean; error?: string; result?: unknown };
        if (!parsed.ok) {
          throw new Error(parsed.error || "WebSerial flash failed.");
        }
        return parsed;
      }
      case "erase_timer": {
        if (input.confirm !== true) {
          throw new Error("Erasing ESP32 SPI flash is destructive; pass confirm: true.");
        }
        if (!hook) {
          throw new Error("WebSerial esptool flasher is not initialized.");
        }
        const raw = await hook.erase();
        const parsed = JSON.parse(raw) as { ok: boolean; error?: string; result?: unknown };
        if (!parsed.ok) {
          throw new Error(parsed.error || "WebSerial erase failed.");
        }
        return parsed;
      }
      default:
        return null;
    }
  }

  public async executeTool(
    name: string,
    input: Record<string, unknown>,
    annotations?: WebMCPToolAnnotations
  ): Promise<unknown> {
    const safeArgs = input && typeof input === "object" ? input : {};
    try {
      const caps = capabilitiesSnapshot();
      const simTimerId = Number(safeArgs.simTimerId || 0);
      if (
        !caps.portable &&
        name === "firmware_manage" &&
        simTimerId <= 0 &&
        String(safeArgs.action || "") !== "list_images"
      ) {
        const wsResult = await this.executeBrowserWebSerialFirmware(safeArgs);
        if (wsResult !== null) {
          emitStatus({
            lastToolCall: { name, atMs: Date.now(), ok: true },
          });
          return {
            content: [{ type: "text", text: JSON.stringify(wsResult) }],
            structuredContent: wsResult,
          };
        }
      }

      await this.ensureInitialized();
      const result = (await this.postMcpRpc("tools/call", {
        name,
        arguments: safeArgs,
      })) as {
        content?: Array<{ type: string; text: string }>;
        structuredContent?: unknown;
        isError?: boolean;
      };

      if (annotations?.readOnlyHint !== true) {
        await this.api
          .syncAfterDirectWasmCall("POST", "/mcp", 200, result?.structuredContent ?? null)
          .catch(() => undefined);
      }

      const ok = !result?.isError;
      emitStatus({
        lastToolCall: { name, atMs: Date.now(), ok },
      });

      if (result?.isError) {
        const errText =
          result.content?.map((c) => c.text).join("\n") || `Tool ${name} returned an error`;
        throw new Error(errText);
      }
      return result;
    } catch (err) {
      emitStatus({
        lastToolCall: { name, atMs: Date.now(), ok: false },
      });
      throw err;
    }
  }

  public async refreshRegistration(): Promise<WebMCPStatus> {
    if (this.refreshing) {
      return this.refreshing;
    }
    this.refreshing = this.doRefreshRegistration().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async doRefreshRegistration(): Promise<WebMCPStatus> {
    const endpointUrl = resolvePublicMcpEndpointUrl();
    const { ctx, scope } = detectBrowserModelContext();
    this.teardownRegisteredTools();

    let catalog: WebMCPToolSpec[] = [];
    try {
      catalog = await this.fetchToolCatalog();
    } catch (err) {
      emitStatus({
        available: Boolean(ctx),
        scope,
        registeredCount: 0,
        catalogCount: 0,
        toolNames: [],
        mcpEndpointUrl: endpointUrl,
        error: err instanceof Error ? err.message : String(err),
      });
      return webMCPStatusSnapshot();
    }

    if (!ctx) {
      emitStatus({
        available: false,
        scope: "none",
        registeredCount: 0,
        catalogCount: catalog.length,
        toolNames: catalog.map((t) => t.name),
        mcpEndpointUrl: endpointUrl,
        error: null,
      });
      return webMCPStatusSnapshot();
    }

    const abort = new AbortController();
    this.regAbort = abort;

    const defs: WebMCPToolDefinition[] = catalog.map((spec) => ({
      name: spec.name,
      description: spec.description,
      inputSchema: spec.inputSchema,
      annotations: spec.annotations,
      execute: (input: Record<string, unknown>) =>
        this.executeTool(spec.name, input, spec.annotations),
    }));

    const registered: string[] = [];
    let regError: string | null = null;

    if (typeof ctx.registerTool === "function") {
      for (const def of defs) {
        try {
          try {
            await ctx.registerTool(def, { signal: abort.signal });
          } catch (innerErr) {
            // Early Chrome builds accept only 1 argument on registerTool(toolDef)
            if (innerErr instanceof TypeError && ctx.registerTool.length <= 1) {
              await ctx.registerTool(def);
            } else {
              throw innerErr;
            }
          }
          registered.push(def.name);
        } catch (err) {
          regError = err instanceof Error ? err.message : String(err);
        }
      }
    } else if (typeof ctx.provideContext === "function") {
      try {
        await ctx.provideContext({ tools: defs });
        for (const def of defs) {
          registered.push(def.name);
        }
      } catch (err) {
        regError = err instanceof Error ? err.message : String(err);
      }
    }

    this.registeredNames = registered;
    emitStatus({
      available: true,
      scope,
      registeredCount: registered.length,
      catalogCount: catalog.length,
      toolNames: registered,
      mcpEndpointUrl: endpointUrl,
      error: regError,
    });
    return webMCPStatusSnapshot();
  }
}
