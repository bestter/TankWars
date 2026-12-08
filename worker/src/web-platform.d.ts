import type { SubtleCrypto as WorkerSubtleCrypto } from "@cloudflare/workers-types";

// Shared terrain and tank classes use DOM canvas types for their optional drawing methods.
// The worker still exposes the workerd extension to the standard Web Crypto interface.
declare global {
  interface SubtleCrypto {
    timingSafeEqual: WorkerSubtleCrypto["timingSafeEqual"];
  }
}
