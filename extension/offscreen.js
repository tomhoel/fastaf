// FastAF offscreen document — runs Tesseract OCR without page CSP restrictions

let worker = null;

async function initWorker() {
  if (worker) return worker;
  worker = await Tesseract.createWorker("nor+eng", 1, {
    workerPath: chrome.runtime.getURL("worker.min.js"),
    logger: (m) => {
      if (m.status) {
        chrome.runtime.sendMessage({
          type: "ocr-progress",
          status: m.status,
          progress: Math.round((m.progress || 0) * 100),
        });
      }
    },
  });
  return worker;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "ocr-recognize") {
    (async () => {
      try {
        const w = await initWorker();
        const { data } = await w.recognize(msg.imageData);
        sendResponse({ success: true, text: data.text });
      } catch (e) {
        sendResponse({ success: false, error: e.message });
      }
    })();
    return true; // async response
  }
});
