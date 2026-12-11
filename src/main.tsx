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

function announceGameDocument(url: string | null) {
  const announce = () => navigator.serviceWorker.controller?.postMessage({ type: "game-document", url });
  navigator.serviceWorker.addEventListener("controllerchange", announce);
  announce();
}

function trackGameDocument() {
  if (typeof URL.createObjectURL !== "function") {
    announceGameDocument(null);
    return;
  }
  // The browser keeps this empty Blob alive with the document, including in back/forward cache.
  const documentUrl = URL.createObjectURL(new Blob([]));
  announceGameDocument(documentUrl);
  window.addEventListener("pagehide", (event) => {
    if (!event.persisted) URL.revokeObjectURL(documentUrl);
  });
}

// The service worker precaches root-level URLs.
if ("serviceWorker" in navigator && import.meta.env.PROD && import.meta.env.BASE_URL === "/") {
  trackGameDocument();
  window.addEventListener("load", () => {
    navigator.serviceWorker
      .register("/sw.js")
      .then((reg) => {
        console.log("Service Worker registered successfully", reg);
      })
      .catch((err) => {
        const errorMessage = err instanceof Error ? err.message : String(err);
        console.error("Service Worker registration failed", errorMessage);
      });
  });
}


createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
