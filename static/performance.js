// Observe the actual page, including shifts after delayed data responses.
// Store anonymous diagnostics in the DOM for reproducible browser checks.
(() => {
  if (!("PerformanceObserver" in window)) return;
  let cls = 0;
  let windowScore = 0;
  let windowStart = 0;
  let lastShift = 0;
  try {
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.hadRecentInput) continue;
        if (entry.startTime - lastShift > 1000 || entry.startTime - windowStart > 5000) {
          windowStart = entry.startTime;
          windowScore = 0;
        }
        windowScore += entry.value;
        lastShift = entry.startTime;
        cls = Math.max(cls, windowScore);
      }
      document.documentElement.dataset.cls = cls.toFixed(6);
    });
    document.documentElement.dataset.cls = "0.000000";
    observer.observe({ type: "layout-shift", buffered: true });
    window.addEventListener("pagehide", () => {
      if (typeof window.gtag === "function") window.gtag("event", "research_page_cls", { value: cls, non_interaction: true });
    });
  } catch { /* Browsers without layout-shift entries keep working normally. */ }
})();
