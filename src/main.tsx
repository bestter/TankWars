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

// Without a marker, the worker cannot tell a discarded page from one in the back/forward
// cache. A discarded page says so; if the notice is lost, the worker keeps only this release.
function noticeDocumentDiscard(worker: ServiceWorkerContainer) {
  try {
    window.addEventListener("pagehide", (event) => {
      if (event.persisted) return;
      try {
        worker.controller?.postMessage({ type: "game-document-closed" });
      } catch (error) {
        reportWorkerError("document discard notice", error);
      }
    });
  } catch (error) {
    reportWorkerError("document discard tracking", error);
  }
}

function trackGameDocument(worker: ServiceWorkerContainer) {
  let marker: string | null = null;
  if (typeof URL.createObjectURL === "function") {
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
  }
  if (marker === null) noticeDocumentDiscard(worker);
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
