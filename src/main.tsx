import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import App from "./App.tsx";

// Neutralize non-error console methods in production
if (import.meta.env.PROD) {
  const noop = () => {};
  console.log = noop;
  console.info = noop;
  console.warn = noop;
  console.debug = noop;
  console.trace = noop;
  console.group = noop;
  console.groupCollapsed = noop;
  console.groupEnd = noop;
  console.time = noop;
  console.timeEnd = noop;
}

function reportWorkerError(action: string, error: unknown) {
  // Browser messages can contain the current URL, including an invitation token.
  const reason = error instanceof DOMException || error instanceof Error ? error.name : "Unexpected error";
  console.error(`Service Worker ${action} failed`, reason);
}

function announceGameDocument(worker: ServiceWorkerContainer, url: string | null) {
  const announce = () => {
    try {
      worker.controller?.postMessage({ type: "game-document", url });
    } catch (error) {
      reportWorkerError("document announcement", error);
    }
  };
  worker.addEventListener("controllerchange", announce);
  announce();
}

function trackGameDocument(worker: ServiceWorkerContainer) {
  if (typeof URL.createObjectURL !== "function") {
    announceGameDocument(worker, null);
    return;
  }
  let marker: string | null = null;
  try {
    // Keep the marker alive while the document is in the back/forward cache.
    const url = URL.createObjectURL(new Blob([]));
    marker = url;
    window.addEventListener("pagehide", (event) => {
      if (!event.persisted) URL.revokeObjectURL(url);
    });
  } catch (error) {
    if (marker) URL.revokeObjectURL(marker);
    marker = null;
    reportWorkerError("document marker creation", error);
  }
  announceGameDocument(worker, marker);
}

async function registerServiceWorker() {
  try {
    await navigator.serviceWorker.register("/sw.js");
  } catch (error) {
    reportWorkerError("registration", error);
  }
}

// The service worker precaches root-level URLs. Tracking must not prevent registration or rendering.
if ("serviceWorker" in navigator && import.meta.env.PROD && import.meta.env.BASE_URL === "/") {
  try {
    window.addEventListener("load", registerServiceWorker);
    trackGameDocument(navigator.serviceWorker);
  } catch (error) {
    reportWorkerError("document tracking", error);
  }
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
