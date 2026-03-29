// FastAF background service worker — relays OCR requests to offscreen document

let offscreenReady = false;

async function ensureOffscreen() {
  if (offscreenReady) return;
  try {
    const existing = await chrome.offscreen.hasDocument();
    if (existing) { offscreenReady = true; return; }
  } catch (e) {}

  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: ["DOM_PARSER"],
    justification: "OCR text extraction from anti-cheat images using Tesseract.js",
  });
  offscreenReady = true;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "ocr-request") {
    (async () => {
      try {
        await ensureOffscreen();

        // Forward to offscreen document
        const response = await chrome.runtime.sendMessage({
          type: "ocr-recognize",
          imageData: msg.imageData,
        });
        sendResponse(response);
      } catch (e) {
        sendResponse({ success: false, error: e.message });
      }
    })();
    return true;
  }

  if (msg.type === "ocr-progress") {
    // Relay progress to content script
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (tabs[0]) {
        chrome.tabs.sendMessage(tabs[0].id, msg).catch(() => {});
      }
    });
  }
});
