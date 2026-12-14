import { getAndroidBridge } from "../core/android_bridge";
import { capabilitiesSnapshot, resolveBackendUrl, subscribeCapabilities } from "./capabilities";

const STORAGE_KEY = "slaprf.ui.gatecam_enabled.v1";

export interface GateCamEnableSnapshot {
  enabled: boolean;
  supported: boolean;
}

type Listener = (s: GateCamEnableSnapshot) => void;

export class GateCamService {
  private enabled = false;
  private syncedOnce = false;
  private readonly listeners = new Set<Listener>();

  constructor() {
    try {
      this.enabled = window.localStorage.getItem(STORAGE_KEY) === "true";
    } catch {
      // Ignore storage access errors
    }
    subscribeCapabilities(() => {
      this.syncedOnce = false;
      void this.syncFromServer();
    });
  }

  public get isSupported(): boolean {
    const caps = capabilitiesSnapshot();
    const bridge = getAndroidBridge();
    if (bridge && typeof bridge.isGateCamSupported === "function") {
      return Boolean(bridge.isGateCamSupported());
    }
    return Boolean(caps.portable && (caps.gatecamSupported ?? true));
  }

  public get snapshot(): GateCamEnableSnapshot {
    return {
      enabled: this.enabled && this.isSupported,
      supported: this.isSupported,
    };
  }

  public subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  public start(): void {
    void this.syncFromServer();
  }

  public async refreshNow(): Promise<void> {
    this.syncedOnce = false;
    await this.syncFromServer();
  }

  public async setEnabled(next: boolean): Promise<void> {
    this.enabled = next;
    try {
      window.localStorage.setItem(STORAGE_KEY, String(next));
    } catch {
      // Ignore storage access errors
    }
    const bridge = getAndroidBridge();
    if (typeof bridge?.setGateCamEnabled === "function") {
      try {
        bridge.setGateCamEnabled(next);
      } catch {
        // Ignore bridge error
      }
    }
    this.emit();
    if (capabilitiesSnapshot().portable) {
      try {
        await fetch(resolveBackendUrl("/v1/gatecam/enabled"), {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled: next }),
        });
      } catch {
        // Ignore transient network error
      }
    }
  }

  private async syncFromServer(): Promise<void> {
    if (!capabilitiesSnapshot().portable || this.syncedOnce) {
      this.emit();
      return;
    }
    this.syncedOnce = true;
    try {
      const res = await fetch(resolveBackendUrl("/v1/gatecam/enabled"));
      if (!res.ok) {
        this.emit();
        return;
      }
      const data = (await res.json()) as { enabled?: boolean };
      if (typeof data.enabled === "boolean") {
        // Server persists gatecam-settings.json across restarts; always adopt server truth
        this.enabled = data.enabled;
        try {
          window.localStorage.setItem(STORAGE_KEY, String(this.enabled));
        } catch {
          // Ignore
        }
        const bridge = getAndroidBridge();
        if (typeof bridge?.setGateCamEnabled === "function") {
          try {
            bridge.setGateCamEnabled(this.enabled);
          } catch {
            // Ignore
          }
        }
      }
    } catch {
      // Ignore
    }
    this.emit();
  }

  private emit(): void {
    const snap = this.snapshot;
    this.listeners.forEach((fn) => fn(snap));
  }
}

export const sharedGateCamService = new GateCamService();
