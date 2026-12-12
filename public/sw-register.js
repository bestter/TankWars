if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      console.error("Service Worker registration failed", message);
    });
  });
}
