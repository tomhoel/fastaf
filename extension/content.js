// FastAF — Chrome extension content script for 10fastfingers.com
// Handles normal typing tests, image-based anti-cheat tests via OCR,
// and the beta.10fastfingers.com React-based site.

(function () {
  "use strict";

  // ── State ────────────────────────────────────────────────────────
  let running = false;
  let stopRequested = false;
  let targetWpm = 100;
  let targetAccuracy = 95; // % of words typed correctly; rest get one wrong char submitted
  let soundEnabled = true;
  let stats = { words: 0, startTime: 0 };
  let ocrReady = true; // No pre-loading needed with API approach
  const betaSite = window.location.hostname === "beta.10fastfingers.com";

  const $ = (s) => document.querySelector(s);
  const $$ = (s) => document.querySelectorAll(s);

  const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype, "value"
  ).set;
  const nativeTextareaValueSetter = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype, "value"
  ).set;

  function setNativeValue(el, val) {
    if (el.tagName === "TEXTAREA") {
      nativeTextareaValueSetter.call(el, val);
    } else {
      nativeInputValueSetter.call(el, val);
    }
  }

  // ── Keyboard layout (Norwegian QWERTY) ───────────────────────────
  const KB_ROWS = [
    ["q", "w", "e", "r", "t", "y", "u", "i", "o", "p", "å"],
    ["a", "s", "d", "f", "g", "h", "j", "k", "l", "ø", "æ"],
    ["z", "x", "c", "v", "b", "n", "m"],
  ];
  const keyElements = {};

  // ── High-resolution sleep ────────────────────────────────────────
  function sleepHR(ms) {
    if (ms <= 0) return Promise.resolve();
    if (ms >= 4) return new Promise((r) => setTimeout(r, ms));
    return new Promise((resolve) => {
      const target = performance.now() + ms;
      const ch = new MessageChannel();
      const tick = () => {
        if (performance.now() >= target) { ch.port1.close(); ch.port2.close(); resolve(); }
        else ch.port2.postMessage(0);
      };
      ch.port1.onmessage = tick;
      ch.port2.postMessage(0);
    });
  }

  function yieldMicro() {
    return new Promise((r) => {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => { ch.port1.close(); ch.port2.close(); r(); };
      ch.port2.postMessage(0);
    });
  }

  // ── OCR Engine (Canvas-based, no external library) ───────────────
  // Uses the HTML Canvas to read pixel data from the anti-cheat image
  // and decode the words. 10fastfingers renders words as a simple
  // single-line image with clear dark text on light background.

  function ensureOcrUI() {
    if ($("#fastaf-ocr-status")) return;
    const anchor = $("#fastaf-stats") || $("#fastaf-btn");
    if (!anchor) return;
    const ocrDiv = document.createElement("div");
    ocrDiv.id = "fastaf-ocr-status";
    ocrDiv.style.cssText = "color:#3b82f6;font-size:11px;padding:4px 8px;text-align:center;";
    anchor.after(ocrDiv);
    const manualTa = document.createElement("textarea");
    manualTa.id = "fastaf-manual-words";
    manualTa.placeholder = "If OCR fails: read the image words, paste here, click START";
    manualTa.rows = 2;
    manualTa.style.cssText = "width:100%;font-size:11px;padding:4px;margin-top:4px;background:#1a1a2e;color:#e0e0e0;border:1px solid #333;border-radius:4px;resize:vertical;";
    ocrDiv.after(manualTa);
  }

  function ocrLog(msg) {
    console.log(`[FastAF OCR] ${msg}`);
    ensureOcrUI();
    const el = $("#fastaf-ocr-status");
    if (el) el.textContent = msg;
  }

  function findWordImage() {
    // Strategy 0: exact match — #word-img img
    const exact = $("#word-img img");
    if (exact) { ocrLog(`Found image: #word-img img src=${exact.src.substring(0, 80)}`); return exact; }

    // Strategy 1: image with "anticheat" or "word_picture" or "generate_word" in src
    const bySrc = $("img[src*='generate_word_picture'], img[src*='anticheat'], img[src*='word_picture'], img[src*='generate_word']");
    if (bySrc) { ocrLog(`Found image by src: ${bySrc.src.substring(0, 80)}`); return bySrc; }

    // Strategy 2: known selectors
    for (const sel of ["#word-img img", "#wordimage", "#word-image", "#anticheat-img", ".word-image", ".anticheat img"]) {
      const el = $(sel);
      if (el) { ocrLog(`Found image by selector: ${sel}`); return el; }
    }

    // Strategy 3: any wide image (word images are wide text lines)
    const allImgs = $$("img");
    let best = null, bestW = 0;
    for (const img of allImgs) {
      const w = img.naturalWidth || img.width || img.clientWidth;
      const h = img.naturalHeight || img.height || img.clientHeight;
      if (w > 150 && h > 10 && h < 400 && w > bestW) {
        bestW = w; best = img;
      }
    }
    if (best) {
      ocrLog(`Found image by size: ${best.naturalWidth || best.clientWidth}x${best.naturalHeight || best.clientHeight} src=${best.src.substring(0, 80)}`);
      return best;
    }

    // Strategy 4: background-image CSS
    for (const el of $$("div, span, td, p")) {
      const bg = getComputedStyle(el).backgroundImage;
      if (bg && bg !== "none" && (bg.includes("anticheat") || bg.includes("word_picture") || bg.includes("generate_word"))) {
        const url = bg.match(/url\(["']?(.+?)["']?\)/)?.[1];
        if (url) {
          ocrLog(`Found as background-image: ${url.substring(0, 80)}`);
          const img = new Image(); img.src = url; return img;
        }
      }
    }

    // Debug: log all images
    ocrLog(`No word image found. ${allImgs.length} images on page:`);
    allImgs.forEach((img, i) => {
      console.log(`[FastAF] img[${i}]: ${img.naturalWidth}x${img.naturalHeight} src=${img.src.substring(0, 120)}`);
    });
    return null;
  }

  async function ocrExtractWords() {
    // Go straight to OCR — page DOM extraction was picking up CSS/HTML garbage
    const img = findWordImage();
    if (!img) return null;
    return await ocrFromImage(img);
  }

  function extractWordsFromPage() {
    // The page must validate typed words — the answer is stored somewhere.
    // Check every possible hiding spot.

    // 1. Hidden input fields
    for (const input of $$("input[type='hidden'], input[name*='word'], input[id*='word']")) {
      const val = input.value;
      if (val && val.length > 10) {
        ocrLog(`Found words in hidden input: ${input.name || input.id}`);
        console.log("[FastAF] Hidden input value:", val);
        return val.split(/[\s,|;]+/).filter(w => w.length > 0);
      }
    }

    // 2. Data attributes on key elements
    for (const sel of ["#word-img", "#typingtest", "#speedtest", ".anticheat", "[data-words]", "[data-word]"]) {
      const el = $(sel);
      if (!el) continue;
      for (const attr of el.attributes) {
        if (attr.value.length > 20 && /[a-zæøå]{2,}/i.test(attr.value)) {
          ocrLog(`Found words in data attribute: ${attr.name}`);
          console.log("[FastAF] Attribute value:", attr.value);
          return attr.value.split(/[\s,|;]+/).filter(w => w.length > 0);
        }
      }
    }

    // 3. Script tags containing word arrays or strings
    for (const script of $$("script:not([src])")) {
      const txt = script.textContent;
      // Look for patterns like: words = "..." or words = [...]  or var w = "..."
      const patterns = [
        /words?\s*[:=]\s*"([^"]{20,})"/i,
        /words?\s*[:=]\s*'([^']{20,})'/i,
        /words?\s*[:=]\s*\[([^\]]{20,})\]/i,
        /word_string\s*[:=]\s*"([^"]{20,})"/i,
        /word_string\s*[:=]\s*'([^']{20,})'/i,
        /anticheat.*?["']([a-zæøåA-ZÆØÅ\s]{20,})["']/i,
      ];
      for (const pat of patterns) {
        const m = txt.match(pat);
        if (m) {
          ocrLog(`Found words in inline script`);
          console.log("[FastAF] Script match:", m[1].substring(0, 100));
          const words = m[1].replace(/["',]/g, " ").split(/\s+/).filter(w => w.length > 0);
          if (words.length >= 3) return words;
        }
      }
    }

    // 4. Global JS variables
    const globalNames = [
      "words", "wordList", "word_list", "wordString", "word_string",
      "anticheatWords", "anticheat_words", "correctWords", "correct_words",
      "testWords", "test_words", "expectedWords", "w"
    ];
    for (const name of globalNames) {
      try {
        const val = window[name];
        if (typeof val === "string" && val.length > 10) {
          ocrLog(`Found words in window.${name}`);
          return val.split(/\s+/).filter(w => w.length > 0);
        }
        if (Array.isArray(val) && val.length > 3) {
          ocrLog(`Found words array in window.${name}`);
          return val.map(String);
        }
      } catch (e) {}
    }

    // 5. Check for words in any visible text containers near the image
    for (const sel of ["#word-img + *", "#word-img ~ *", ".word-container", "#words", "#wordlist"]) {
      const el = $(sel);
      if (el && el.textContent.trim().length > 15 && el.tagName !== "TEXTAREA") {
        const words = el.textContent.trim().split(/\s+/).filter(w => /^[a-zæøåA-ZÆØÅ\-]+$/.test(w));
        if (words.length >= 3) {
          ocrLog(`Found words in text element: ${sel}`);
          return words;
        }
      }
    }

    // 6. Dump page state for debugging
    console.log("[FastAF] Page scan — no word data found. Dumping debug info:");
    console.log("[FastAF] All hidden inputs:", [...$$("input[type='hidden']")].map(i => ({ name: i.name, id: i.id, val: i.value.substring(0, 50) })));
    console.log("[FastAF] All script snippets with 'word':", [...$$("script:not([src])")].map(s => s.textContent).filter(t => /word/i.test(t)).map(t => t.substring(0, 200)));
    console.log("[FastAF] Window keys with 'word':", Object.keys(window).filter(k => /word/i.test(k)));

    return null;
  }

  async function ocrFromImage(img) {
    // IMPORTANT: Do NOT fetch the URL again — the server generates a new random
    // image each time. We must capture the exact image already loaded in the DOM.

    if (!img.complete) {
      ocrLog("Waiting for image to load...");
      await new Promise((r) => { img.onload = r; img.onerror = r; setTimeout(r, 5000); });
    }

    const w = img.naturalWidth || img.width || img.clientWidth;
    const h = img.naturalHeight || img.height || img.clientHeight;
    ocrLog(`DOM image: ${w}x${h}`);

    if (w < 10 || h < 5) {
      ocrLog("Image too small — may not have loaded");
      return null;
    }

    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    const scale = w < 400 ? 3 : w < 800 ? 2 : 1;
    canvas.width = w * scale;
    canvas.height = h * scale;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

    // Check if canvas actually has pixel data (not tainted/blank)
    try {
      const testData = ctx.getImageData(0, 0, 10, 10).data;
      const allWhite = testData.every((v, i) => i % 4 === 3 ? v === 255 : v === 255);
      const allZero = testData.every((v) => v === 0);
      if (allWhite) ocrLog("WARNING: Canvas pixels are all white — image may not have rendered");
      if (allZero) ocrLog("WARNING: Canvas pixels are all zero — canvas is tainted or empty");
      ocrLog(`Sample pixel RGBA: ${testData[0]},${testData[1]},${testData[2]},${testData[3]}`);
    } catch (taintErr) {
      ocrLog(`Canvas is TAINTED (CORS): ${taintErr.message}`);
      ocrLog("Trying alternative capture via fetch...");
      // Canvas is tainted — can't read pixels or toDataURL
      // Fall back: fetch the image src with cookies, create a clean canvas
      try {
        const resp = await fetch(img.src, { credentials: "include" });
        const blob = await resp.blob();
        const bitmap = await createImageBitmap(blob);
        // Note: this fetches a NEW image from the server, which may differ
        // from the displayed one. But it's our only option if canvas is tainted.
        const c2 = document.createElement("canvas");
        const ctx2 = c2.getContext("2d");
        c2.width = bitmap.width * 2;
        c2.height = bitmap.height * 2;
        ctx2.drawImage(bitmap, 0, 0, c2.width, c2.height);
        ocrLog(`Fallback canvas: ${c2.width}x${c2.height} from fetch (${blob.size} bytes)`);
        // Replace canvas/ctx for the rest of the function
        canvas.width = c2.width;
        canvas.height = c2.height;
        ctx.drawImage(c2, 0, 0);
      } catch (fetchErr) {
        ocrLog(`Fallback fetch also failed: ${fetchErr.message}`);
        return null;
      }
    }

    // Debug: show raw captured image in the overlay before preprocessing
    let rawBase64;
    try {
      rawBase64 = canvas.toDataURL("image/png");
    } catch (e) {
      ocrLog(`toDataURL failed: ${e.message} — canvas is tainted`);
      return null;
    }

    let preview = $("#fastaf-preview");
    if (!preview) {
      preview = document.createElement("img");
      preview.id = "fastaf-preview";
      preview.style.cssText = "width:100%;border-radius:4px;margin-top:6px;border:1px solid #333;";
      const ocrStatus = $("#fastaf-ocr-status");
      if (ocrStatus) ocrStatus.after(preview);
    }
    preview.src = rawBase64;

    ocrLog(`Image captured: ${Math.round(rawBase64.length / 1024)}KB`);

    // ── Preprocessing: isolate dark text from gray shadows ──
    // The anti-cheat image has two pixel populations: true black text (~gray 0–9)
    // and gray shadow copies (~gray 110–120). A threshold of 80 sits in the valley
    // between them, keeping only the real strokes and turning shadows white.
    {
      const id = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const d = id.data;
      for (let i = 0; i < d.length; i += 4) {
        const gray = d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
        const v = gray < 80 ? 0 : 255;
        d[i] = d[i + 1] = d[i + 2] = v;
      }
      ctx.putImageData(id, 0, 0);
    }

    // ── Attempt 1: Bundled Tesseract via offscreen document ──
    ocrLog("Trying Tesseract (bundled)...");
    try {
      const response = await chrome.runtime.sendMessage({
        type: "ocr-request",
        imageData: canvas.toDataURL("image/png"),
      });
      console.log("[FastAF] Tesseract response:", response);

      if (response && response.success && response.text && response.text.trim().length > 2) {
        ocrLog(`Tesseract: "${response.text.trim().substring(0, 60)}"`);
        const words = parseOcrText(response.text);
        if (words && words.length > 0) return words;
      }
      if (response && response.error) {
        console.log("[FastAF] Tesseract error:", response.error);
      }
    } catch (e) {
      console.log("[FastAF] Tesseract unavailable:", e.message);
    }

    // ── Attempt 2: OCR.space API (free, online) ──
    ocrLog("Trying OCR.space API...");

    // Send as JPEG for smaller size
    const jpegBase64 = canvas.toDataURL("image/jpeg", 0.9);

    for (const engine of ["2", "1"]) {
      for (const lang of ["nor", "eng"]) {
        try {
          const formData = new FormData();
          formData.append("base64Image", jpegBase64);
          formData.append("language", lang);
          formData.append("OCREngine", engine);
          formData.append("scale", "true");
          formData.append("isTable", "false");
          formData.append("isOverlayRequired", "false");

          ocrLog(`OCR.space engine=${engine} lang=${lang}...`);

          const resp = await fetch("https://api.ocr.space/parse/image", {
            method: "POST",
            headers: { apikey: "helloworld" },
            body: formData,
          });

          const json = await resp.json();
          console.log(`[FastAF] OCR.space e${engine}/${lang}:`, json);

          if (json.ParsedResults && json.ParsedResults.length > 0) {
            const text = json.ParsedResults[0].ParsedText;
            if (text && text.trim().length > 2) {
              ocrLog(`OCR.space success: "${text.trim().substring(0, 60)}"`);
              const words = parseOcrText(text);
              if (words && words.length > 0) return words;
            }
            const exitCode = json.ParsedResults[0].FileParseExitCode;
            if (exitCode !== 1) {
              console.log(`[FastAF] OCR.space exit code: ${exitCode}`);
            }
          }
          if (json.ErrorMessage) {
            ocrLog(`OCR.space error: ${json.ErrorMessage[0] || json.ErrorMessage}`);
          }
          if (json.IsErroredOnProcessing) {
            console.log("[FastAF] OCR.space processing error:", json.ErrorDetails);
          }
        } catch (e) {
          console.log(`[FastAF] OCR.space fetch failed:`, e.message);
        }
      }
    }

    ocrLog("All OCR failed — paste words in the box above");
    return null;
  }

  function parseOcrText(text) {
    if (!text) return null;
    ocrLog(`OCR raw: "${text.substring(0, 100)}"`);

    const words = text
      .replace(/\r\n/g, " ")
      .replace(/\n/g, " ")
      .replace(/[|]/g, "l")
      .replace(/[{}[\]()]/g, "")
      .split(/\s+/)
      .map((w) => w.replace(/[^a-zA-ZæøåÆØÅ\-]/g, "").toLowerCase())
      .filter((w) => w.length > 0);

    ocrLog(`Extracted ${words.length} words: ${words.slice(0, 8).join(" ")}...`);
    return words;
  }

  // ── Detect anti-cheat mode ───────────────────────────────────────
  function isAntiCheatPage() {
    if (betaSite) return false; // beta site has its own normal flow
    const url = window.location.href.toLowerCase();
    if (url.includes("anticheat")) return true;
    // Check for image-based word display (no text spans in #row1)
    const spans = $$("#row1 span");
    const hasImg = !!($(".anticheat-word-image") ||
                      $("img[src*='anticheat']") ||
                      $(".speedtest-container img") ||
                      $(".anticheat"));
    return hasImg && spans.length === 0;
  }

  // ── Mechanical keyboard sound (Web Audio API) ────────────────────
  let audioCtx = null;
  let masterCompressor = null;
  let lastSoundTime = 0;
  const MIN_SOUND_GAP = 0.012; // prevent overlapping sounds within 12ms

  function initAudio() {
    if (audioCtx) return;
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    // master compressor to tame overlapping transients
    masterCompressor = audioCtx.createDynamicsCompressor();
    masterCompressor.threshold.setValueAtTime(-18, audioCtx.currentTime);
    masterCompressor.knee.setValueAtTime(6, audioCtx.currentTime);
    masterCompressor.ratio.setValueAtTime(8, audioCtx.currentTime);
    masterCompressor.attack.setValueAtTime(0.001, audioCtx.currentTime);
    masterCompressor.release.setValueAtTime(0.05, audioCtx.currentTime);
    masterCompressor.connect(audioCtx.destination);
  }

  // Each profile defines separate letter vs space timbres
  const SOUND_PROFILES = {
    cherry: {
      label: "Cherry MX Blue",
      letter: { freq: 3200, dur: 0.028, vol: 0.13, noiseVol: 0.08, noiseCut: 4500, thudFreq: 180, thudVol: 0.06, thudDur: 0.02 },
      space:  { freq: 220,  dur: 0.06,  vol: 0.18, noiseVol: 0.14, noiseCut: 1200, thudFreq: 65,  thudVol: 0.2,  thudDur: 0.05 },
    },
    buckling: {
      label: "Buckling Spring",
      letter: { freq: 2400, dur: 0.04, vol: 0.18, noiseVol: 0.12, noiseCut: 3000, thudFreq: 140, thudVol: 0.1, thudDur: 0.03 },
      space:  { freq: 180,  dur: 0.08, vol: 0.22, noiseVol: 0.2,  noiseCut: 900,  thudFreq: 55,  thudVol: 0.25, thudDur: 0.07 },
    },
    topre: {
      label: "Topre 45g",
      letter: { freq: 4800, dur: 0.018, vol: 0.07, noiseVol: 0.04, noiseCut: 6000, thudFreq: 250, thudVol: 0.03, thudDur: 0.015 },
      space:  { freq: 300,  dur: 0.04,  vol: 0.1,  noiseVol: 0.08, noiseCut: 1800, thudFreq: 80,  thudVol: 0.1,  thudDur: 0.035 },
    },
    box: {
      label: "Kailh Box Navy",
      letter: { freq: 2800, dur: 0.035, vol: 0.2, noiseVol: 0.15, noiseCut: 3500, thudFreq: 160, thudVol: 0.08, thudDur: 0.025 },
      space:  { freq: 200,  dur: 0.07,  vol: 0.25, noiseVol: 0.22, noiseCut: 1000, thudFreq: 60,  thudVol: 0.22, thudDur: 0.06 },
    },
  };

  let currentProfile = "cherry";

  function playKeySound(isSpace) {
    if (!soundEnabled || !audioCtx) return;
    const now = audioCtx.currentTime;
    // debounce: skip if too close to last sound
    if (now - lastSoundTime < MIN_SOUND_GAP) return;
    lastSoundTime = now;

    const dest = masterCompressor || audioCtx.destination;
    const profile = SOUND_PROFILES[currentProfile];
    const p = isSpace ? profile.space : profile.letter;

    // per-hit pitch randomisation (±8%)
    const pitchVar = 0.92 + Math.random() * 0.16;

    if (isSpace) {
      // ── SPACE: deep thump + rattly noise, no click oscillator ──
      // thud: low sine thump
      const thud = audioCtx.createOscillator();
      const thudGain = audioCtx.createGain();
      const thudFilter = audioCtx.createBiquadFilter();
      thud.type = "sine";
      thud.frequency.setValueAtTime(p.thudFreq * pitchVar, now);
      thud.frequency.exponentialRampToValueAtTime(30, now + p.thudDur);
      thudFilter.type = "lowpass";
      thudFilter.frequency.setValueAtTime(250, now);
      thudGain.gain.setValueAtTime(p.thudVol, now);
      thudGain.gain.exponentialRampToValueAtTime(0.001, now + p.thudDur);
      thud.connect(thudFilter); thudFilter.connect(thudGain); thudGain.connect(dest);
      thud.start(now); thud.stop(now + p.thudDur + 0.01);

      // wide noise burst for spacebar rattle
      const noiseDur = p.dur;
      const noiseBuf = audioCtx.createBuffer(1, audioCtx.sampleRate * noiseDur | 0, audioCtx.sampleRate);
      const nd = noiseBuf.getChannelData(0);
      for (let i = 0; i < nd.length; i++) nd[i] = (Math.random() * 2 - 1) * (1 - i / nd.length);
      const noise = audioCtx.createBufferSource();
      noise.buffer = noiseBuf;
      const noiseFilter = audioCtx.createBiquadFilter();
      noiseFilter.type = "lowpass";
      noiseFilter.frequency.setValueAtTime(p.noiseCut, now);
      const noiseGain = audioCtx.createGain();
      noiseGain.gain.setValueAtTime(p.noiseVol, now);
      noiseGain.gain.exponentialRampToValueAtTime(0.001, now + noiseDur);
      noise.connect(noiseFilter); noiseFilter.connect(noiseGain); noiseGain.connect(dest);
      noise.start(now);

      // subtle mid-freq body resonance
      const body = audioCtx.createOscillator();
      const bodyGain = audioCtx.createGain();
      body.type = "triangle";
      body.frequency.setValueAtTime(p.freq * pitchVar, now);
      body.frequency.exponentialRampToValueAtTime(100, now + p.dur);
      bodyGain.gain.setValueAtTime(p.vol * 0.4, now);
      bodyGain.gain.exponentialRampToValueAtTime(0.001, now + p.dur);
      body.connect(bodyGain); bodyGain.connect(dest);
      body.start(now); body.stop(now + p.dur + 0.01);
    } else {
      // ── LETTER: short bright click + tiny noise ──
      // high-pitched click impulse
      const osc = audioCtx.createOscillator();
      const oscGain = audioCtx.createGain();
      const oscFilter = audioCtx.createBiquadFilter();
      osc.type = "square";
      osc.frequency.setValueAtTime(p.freq * pitchVar, now);
      osc.frequency.exponentialRampToValueAtTime(p.freq * 0.3, now + p.dur);
      oscFilter.type = "highpass";
      oscFilter.frequency.setValueAtTime(1500, now);
      oscFilter.Q.setValueAtTime(1.5, now);
      oscGain.gain.setValueAtTime(p.vol, now);
      oscGain.gain.exponentialRampToValueAtTime(0.001, now + p.dur);
      osc.connect(oscFilter); oscFilter.connect(oscGain); oscGain.connect(dest);
      osc.start(now); osc.stop(now + p.dur + 0.005);

      // very short noise click texture
      const noiseDur = p.dur * 0.6;
      const noiseBuf = audioCtx.createBuffer(1, audioCtx.sampleRate * noiseDur | 0, audioCtx.sampleRate);
      const nd = noiseBuf.getChannelData(0);
      for (let i = 0; i < nd.length; i++) nd[i] = (Math.random() * 2 - 1) * (1 - i / nd.length);
      const noise = audioCtx.createBufferSource();
      noise.buffer = noiseBuf;
      const noiseFilter = audioCtx.createBiquadFilter();
      noiseFilter.type = "highpass";
      noiseFilter.frequency.setValueAtTime(p.noiseCut, now);
      const noiseGain = audioCtx.createGain();
      noiseGain.gain.setValueAtTime(p.noiseVol, now);
      noiseGain.gain.exponentialRampToValueAtTime(0.001, now + noiseDur);
      noise.connect(noiseFilter); noiseFilter.connect(noiseGain); noiseGain.connect(dest);
      noise.start(now);

      // subtle bottom-out thud
      const thud = audioCtx.createOscillator();
      const thudGain = audioCtx.createGain();
      thud.type = "sine";
      thud.frequency.setValueAtTime(p.thudFreq * pitchVar, now);
      thud.frequency.exponentialRampToValueAtTime(80, now + p.thudDur);
      thudGain.gain.setValueAtTime(p.thudVol, now);
      thudGain.gain.exponentialRampToValueAtTime(0.001, now + p.thudDur);
      thud.connect(thudGain); thudGain.connect(dest);
      thud.start(now); thud.stop(now + p.thudDur + 0.005);
    }
  }

  // ── Keyboard highlight ───────────────────────────────────────────
  function highlightKey(char) {
    const el = keyElements[char.toLowerCase()];
    if (!el) return;
    el.classList.add("active");
    setTimeout(() => el.classList.remove("active"), 80);
  }

  function highlightWord(word) {
    const seen = new Set();
    for (const ch of word.toLowerCase()) {
      if (!seen.has(ch)) { seen.add(ch); highlightKey(ch); }
    }
    highlightKey(" ");
  }

  // ── Overlay UI ───────────────────────────────────────────────────
  function buildKeyboardHTML() {
    let html = '<div id="fastaf-keyboard">';
    for (const row of KB_ROWS) {
      html += '<div class="fastaf-kb-row">';
      for (const key of row) html += `<div class="fastaf-key" data-key="${key}">${key}</div>`;
      html += "</div>";
    }
    html += '<div class="fastaf-kb-row"><div class="fastaf-key space" data-key=" ">SPACE</div></div>';
    html += "</div>";
    return html;
  }

  function injectOverlay() {
    if ($("#fastaf-overlay")) return;

    const antiCheat = isAntiCheatPage();

    const div = document.createElement("div");
    div.id = "fastaf-overlay";
    div.innerHTML = `
      <div id="fastaf-header">
        <span id="fastaf-title">FASTAF</span>
        <span id="fastaf-mode-badge">${antiCheat ? "ANTI-CHEAT" : "NORMAL"}</span>
        <span id="fastaf-status"></span>
      </div>
      <div id="fastaf-wpm-row">
        <label id="fastaf-wpm-label">WPM</label>
        <input id="fastaf-wpm-slider" type="range" min="20" max="1000" value="100">
        <input id="fastaf-wpm-input" type="number" min="20" max="1000" value="100">
      </div>
      <div id="fastaf-acc-row">
        <label id="fastaf-acc-label">ACC</label>
        <input id="fastaf-acc-slider" type="range" min="80" max="100" value="95">
        <input id="fastaf-acc-input" type="number" min="80" max="100" value="95">
        <span id="fastaf-acc-pct">%</span>
      </div>
      <div id="fastaf-mode-hint"></div>
      <button id="fastaf-btn">START</button>
      ${antiCheat ? `<div id="fastaf-ocr-status">Anti-cheat mode</div>
      <textarea id="fastaf-manual-words" placeholder="If OCR fails: read the words from the image above, paste them here, then click START" rows="2"></textarea>` : ''}
      <div id="fastaf-stats">
        <div class="fastaf-stat">
          <div class="fastaf-stat-value" id="fastaf-actual-wpm">0</div>
          <div class="fastaf-stat-label">Actual WPM</div>
        </div>
        <div class="fastaf-stat">
          <div class="fastaf-stat-value" id="fastaf-words">0</div>
          <div class="fastaf-stat-label">Words</div>
        </div>
        <div class="fastaf-stat">
          <div class="fastaf-stat-value" id="fastaf-time">&mdash;</div>
          <div class="fastaf-stat-label">Time Left</div>
        </div>
        <div class="fastaf-stat">
          <div class="fastaf-stat-value" id="fastaf-accuracy">&mdash;</div>
          <div class="fastaf-stat-label">Target</div>
        </div>
      </div>
      ${buildKeyboardHTML()}
      <div class="fastaf-sound-row">
        <label class="fastaf-sound-toggle">
          <input type="checkbox" id="fastaf-sound-cb" checked>
          Sound
        </label>
        <select id="fastaf-switch-select">
          <option value="cherry">Cherry MX Blue</option>
          <option value="buckling">Buckling Spring</option>
          <option value="topre">Topre 45g</option>
          <option value="box">Kailh Box Navy</option>
        </select>
      </div>
    `;
    document.body.appendChild(div);

    div.querySelectorAll(".fastaf-key").forEach((el) => {
      keyElements[el.dataset.key] = el;
    });

    const slider = $("#fastaf-wpm-slider");
    const wpmInput = $("#fastaf-wpm-input");
    const modeHint = $("#fastaf-mode-hint");

    function setWpm(val) {
      targetWpm = Math.max(20, Math.min(1000, parseInt(val, 10) || 100));
      slider.value = targetWpm;
      wpmInput.value = targetWpm;
      const accEl = $("#fastaf-accuracy");
      if (accEl) accEl.textContent = targetWpm;
      if (targetWpm <= 500) modeHint.textContent = "";
      else { modeHint.textContent = "BURST MODE"; modeHint.style.color = "#f59e0b"; }
    }
    slider.addEventListener("input", () => setWpm(slider.value));
    wpmInput.addEventListener("change", () => setWpm(wpmInput.value));
    wpmInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { setWpm(wpmInput.value); e.preventDefault(); } });

    const accSlider = $("#fastaf-acc-slider");
    const accInput = $("#fastaf-acc-input");
    function setAcc(val) {
      targetAccuracy = Math.max(80, Math.min(100, parseInt(val, 10) || 95));
      accSlider.value = targetAccuracy;
      accInput.value = targetAccuracy;
    }
    accSlider.addEventListener("input", () => setAcc(accSlider.value));
    accInput.addEventListener("change", () => setAcc(accInput.value));
    accInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { setAcc(accInput.value); e.preventDefault(); } });

    $("#fastaf-sound-cb").addEventListener("change", (e) => { soundEnabled = e.target.checked; });
    $("#fastaf-switch-select").addEventListener("change", (e) => { currentProfile = e.target.value; });
    $("#fastaf-btn").addEventListener("click", toggle);
    makeDraggable(div);
    updateUI();

    // Pre-load Tesseract on anti-cheat pages
    if (antiCheat) {
      preloadOCR();
    }
  }

  async function preloadOCR() {
    // Scan for the word image immediately
    const img = findWordImage();
    if (img) {
      ocrLog(`Found word image — ready`);
      const el = $("#fastaf-ocr-status");
      if (el) el.style.color = "#22c55e";
    } else {
      ocrLog("Scanning for word image... click START to retry");
    }
  }

  function makeDraggable(el) {
    let dx = 0, dy = 0, startX = 0, startY = 0, dragging = false;
    el.addEventListener("mousedown", (e) => {
      if (["INPUT", "BUTTON", "LABEL", "SELECT"].includes(e.target.tagName)) return;
      dragging = true;
      startX = e.clientX; startY = e.clientY;
      const rect = el.getBoundingClientRect();
      dx = rect.left; dy = rect.top;
    });
    document.addEventListener("mousemove", (e) => {
      if (!dragging) return;
      el.style.right = "auto";
      el.style.left = (dx + e.clientX - startX) + "px";
      el.style.top = (dy + e.clientY - startY) + "px";
    });
    document.addEventListener("mouseup", () => { dragging = false; });
  }

  function updateUI() {
    const statusDot = $("#fastaf-status");
    const btn = $("#fastaf-btn");
    if (!statusDot || !btn) return;
    if (running) {
      statusDot.className = "running";
      btn.textContent = "STOP"; btn.className = "stop";
    } else {
      statusDot.className = "";
      btn.textContent = "START"; btn.className = "";
    }
  }

  function updateStats() {
    const elapsed = (Date.now() - stats.startTime) / 60000;
    const actualWpm = elapsed > 0.005 ? Math.round(stats.words / elapsed) : 0;
    const el = (id) => document.getElementById(id);
    const wpmEl = el("fastaf-actual-wpm"); if (wpmEl) wpmEl.textContent = actualWpm;
    const wordsEl = el("fastaf-words"); if (wordsEl) wordsEl.textContent = stats.words;
    const accEl = el("fastaf-accuracy"); if (accEl) accEl.textContent = targetWpm;
    const timeEl = el("fastaf-time"); if (timeEl) timeEl.textContent = getTimeLeft();
  }

  // ── Typing engine ────────────────────────────────────────────────

  function getCurrentWord() {
    if (betaSite) {
      // Beta: each char is a <span>, active word chars have class "word-box-active-word"
      const spans = $$(".word-box-active-word");
      if (spans.length === 0) return null;
      let word = "";
      for (const s of spans) {
        const t = s.textContent;
        if (t === " ") break; // space span = end of word
        word += t;
      }
      return word || null;
    }
    const h = $("#row1 span.highlight");
    return h ? h.textContent : null;
  }

  function getTimeLeft() {
    if (betaSite) {
      // Beta: timer is in mode-selection-state-root area
      const modeRoot = $('[data-testid="mode-selection-state-root"]');
      if (modeRoot) {
        // Timer is a paragraph sibling after the mode buttons
        const paras = modeRoot.querySelectorAll("p");
        for (const p of paras) {
          if (/^\d{2}:\d{2}$/.test(p.textContent.trim())) return p.textContent.trim();
        }
      }
      // Fallback: search for mm:ss pattern in the typing box header
      const box = $('[data-testid="TypingBox-root"]');
      if (box) {
        const all = box.querySelectorAll("p, span, div");
        for (const el of all) {
          if (/^\d{2}:\d{2}$/.test(el.textContent.trim()) && el.children.length === 0) {
            return el.textContent.trim();
          }
        }
      }
      return "\u2014";
    }
    const t = $("#timer");
    return t ? t.textContent : "\u2014";
  }

  // ── Beta site typing (React-compatible) ───────────────────────────
  // The beta site is React. It needs two things simultaneously:
  //   1. keydown events — the site's handlers detect typing + play sounds
  //   2. execCommand('insertText') — properly mutates the textarea value
  //      and fires native beforeinput/input events that React picks up
  //      (unlike setNativeValue which bypasses React's _valueTracker)

  function betaTypeChar(inputEl, char) {
    inputEl.focus();
    const keyCode = char.charCodeAt(0);
    inputEl.dispatchEvent(new KeyboardEvent("keydown", {
      key: char, code: `Key${char.toUpperCase()}`, keyCode, which: keyCode, bubbles: true, cancelable: true
    }));
    document.execCommand("insertText", false, char);
    inputEl.dispatchEvent(new KeyboardEvent("keyup", {
      key: char, code: `Key${char.toUpperCase()}`, keyCode, which: keyCode, bubbles: true
    }));
    highlightKey(char);
    playKeySound(false);
  }

  function betaTypeSpace(inputEl) {
    inputEl.focus();
    inputEl.dispatchEvent(new KeyboardEvent("keydown", {
      key: " ", code: "Space", keyCode: 32, which: 32, bubbles: true, cancelable: true
    }));
    document.execCommand("insertText", false, " ");
    inputEl.dispatchEvent(new KeyboardEvent("keyup", {
      key: " ", code: "Space", keyCode: 32, which: 32, bubbles: true
    }));
    highlightKey(" ");
    playKeySound(true);
  }

  function betaBurstWord(inputEl, word) {
    inputEl.focus();
    // Type each char's keydown so the site detects every keystroke
    for (const ch of word) {
      const kc = ch.charCodeAt(0);
      inputEl.dispatchEvent(new KeyboardEvent("keydown", {
        key: ch, code: `Key${ch.toUpperCase()}`, keyCode: kc, which: kc, bubbles: true, cancelable: true
      }));
    }
    document.execCommand("insertText", false, word);
    // Space to submit the word
    inputEl.dispatchEvent(new KeyboardEvent("keydown", {
      key: " ", code: "Space", keyCode: 32, which: 32, bubbles: true, cancelable: true
    }));
    document.execCommand("insertText", false, " ");
    highlightWord(word);
    playKeySound(true);
    stats.words++;
  }

  // ── Original site typing ────────────────────────────────────────
  // Full keyboard event simulation for anti-cheat evasion
  function simulateCharRealistic(inputEl, char) {
    const keyCode = char.charCodeAt(0);
    inputEl.dispatchEvent(new KeyboardEvent("keydown", {
      key: char, code: `Key${char.toUpperCase()}`, keyCode, which: keyCode, bubbles: true, cancelable: true
    }));
    inputEl.dispatchEvent(new KeyboardEvent("keypress", {
      key: char, code: `Key${char.toUpperCase()}`, keyCode, which: keyCode, charCode: keyCode, bubbles: true, cancelable: true
    }));
    setNativeValue(inputEl, inputEl.value + char);
    inputEl.dispatchEvent(new InputEvent("input", { data: char, inputType: "insertText", bubbles: true }));
    inputEl.dispatchEvent(new KeyboardEvent("keyup", {
      key: char, code: `Key${char.toUpperCase()}`, keyCode, which: keyCode, bubbles: true
    }));
    highlightKey(char);
    playKeySound(false);
  }

  function simulateSpaceRealistic(inputEl) {
    inputEl.dispatchEvent(new KeyboardEvent("keydown", {
      key: " ", code: "Space", keyCode: 32, which: 32, bubbles: true, cancelable: true
    }));
    inputEl.dispatchEvent(new KeyboardEvent("keypress", {
      key: " ", code: "Space", keyCode: 32, which: 32, charCode: 32, bubbles: true, cancelable: true
    }));
    setNativeValue(inputEl, "");
    inputEl.dispatchEvent(new InputEvent("input", { data: " ", inputType: "insertText", bubbles: true }));
    inputEl.dispatchEvent(new KeyboardEvent("keyup", {
      key: " ", code: "Space", keyCode: 32, which: 32, bubbles: true
    }));
    highlightKey(" ");
    playKeySound(true);
  }

  // Simple fast mode (no full event sequence)
  function simulateCharFast(inputEl, char) {
    setNativeValue(inputEl, inputEl.value + char);
    inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    highlightKey(char);
    playKeySound(false);
  }

  function simulateSpaceFast(inputEl) {
    inputEl.dispatchEvent(new KeyboardEvent("keydown", {
      key: " ", code: "Space", keyCode: 32, which: 32, bubbles: true
    }));
    inputEl.dispatchEvent(new KeyboardEvent("keyup", {
      key: " ", code: "Space", keyCode: 32, which: 32, bubbles: true
    }));
    setNativeValue(inputEl, "");
    inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    highlightKey(" ");
    playKeySound(true);
  }

  function burstWord(inputEl, word) {
    setNativeValue(inputEl, word);
    inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    highlightWord(word);
    inputEl.dispatchEvent(new KeyboardEvent("keydown", {
      key: " ", code: "Space", keyCode: 32, which: 32, bubbles: true
    }));
    inputEl.dispatchEvent(new KeyboardEvent("keyup", {
      key: " ", code: "Space", keyCode: 32, which: 32, bubbles: true
    }));
    setNativeValue(inputEl, "");
    inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    playKeySound(true); // single sound per burst — no double-fire
    stats.words++;
  }

  // Returns a plausible adjacent key for `ch` based on the keyboard layout
  function wrongChar(ch) {
    const c = ch.toLowerCase();
    for (let r = 0; r < KB_ROWS.length; r++) {
      const col = KB_ROWS[r].indexOf(c);
      if (col === -1) continue;
      const candidates = [];
      if (col > 0) candidates.push(KB_ROWS[r][col - 1]);
      if (col < KB_ROWS[r].length - 1) candidates.push(KB_ROWS[r][col + 1]);
      // row above (offset stagger: same col and col+1)
      if (r > 0) {
        if (col < KB_ROWS[r - 1].length) candidates.push(KB_ROWS[r - 1][col]);
        if (col + 1 < KB_ROWS[r - 1].length) candidates.push(KB_ROWS[r - 1][col + 1]);
      }
      // row below
      if (r < KB_ROWS.length - 1) {
        if (col < KB_ROWS[r + 1].length) candidates.push(KB_ROWS[r + 1][col]);
        if (col + 1 < KB_ROWS[r + 1].length) candidates.push(KB_ROWS[r + 1][col + 1]);
      }
      if (candidates.length) return candidates[Math.floor(Math.random() * candidates.length)];
    }
    // Fallback for chars not in the layout
    return "etaoins"[Math.floor(Math.random() * 7)];
  }

  function humanDelay(baseMs) {
    const variance = baseMs < 5 ? 0.02 : baseMs < 15 ? 0.08 : 0.15;
    const u1 = Math.random(), u2 = Math.random();
    const gauss = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    let delay = baseMs + gauss * baseMs * variance;
    if (Math.random() < 0.08) delay *= 0.7;
    if (Math.random() < 0.03) delay *= 1.3;
    return Math.max(0.5, Math.min(delay, baseMs * 1.8));
  }

  async function typeWordCharByChar(inputEl, word, deadlineMs, realistic) {
    const t0 = performance.now();
    const typeChar = betaSite ? betaTypeChar :
                     realistic ? simulateCharRealistic : simulateCharFast;
    const typeSpace = betaSite ? betaTypeSpace :
                      realistic ? simulateSpaceRealistic : simulateSpaceFast;

    // Randomly introduce one wrong character to hit the target accuracy
    const makeTypo = word.length > 1 && Math.random() * 100 >= targetAccuracy;
    // Pick a position that isn't the first char (first char wrong looks too odd)
    const typoAt = makeTypo ? 1 + Math.floor(Math.random() * (word.length - 1)) : -1;

    for (let i = 0; i < word.length; i++) {
      if (stopRequested) return;
      const remaining = deadlineMs - (performance.now() - t0);
      const charsLeft = word.length - i + 1;
      const adjustedBase = Math.max(0.5, remaining / charsLeft);
      await sleepHR(humanDelay(adjustedBase));
      typeChar(inputEl, i === typoAt ? wrongChar(word[i]) : word[i]);
    }

    if (stopRequested) return;
    const remaining = deadlineMs - (performance.now() - t0);
    if (remaining > 1) await sleepHR(Math.max(0.5, remaining * 0.3));
    typeSpace(inputEl);
    stats.words++;
  }

  // ── Anti-cheat bot loop (OCR mode) ──────────────────────────────

  async function runAntiCheatBot() {
    running = true;
    stopRequested = false;
    stats = { words: 0, startTime: Date.now() };
    updateUI();
    initAudio();
    if (audioCtx && audioCtx.state === "suspended") audioCtx.resume();

    const statusEl = $("#fastaf-ocr-status");

    // Find input field — anti-cheat pages may use different selectors
    let inputEl = $("#word-input") ||
                  $("textarea#word-input") ||
                  $("#inputfield") ||
                  $("input[type='text']") ||
                  $("input.form-control") ||
                  $("input[name='inputfield']") ||
                  $("input[id*='input']") ||
                  $("input[id*='type']") ||
                  $("input[id*='word']");
    if (!inputEl) {
      // Last resort: find any visible text input on the page
      const allInputs = $$("input");
      for (const inp of allInputs) {
        const type = (inp.type || "text").toLowerCase();
        if ((type === "text" || type === "") && inp.offsetParent !== null) {
          inputEl = inp;
          break;
        }
      }
    }
    if (!inputEl) {
      // Also check for textarea
      inputEl = $("textarea");
    }
    if (!inputEl) {
      ocrLog("No input field found on page");
      console.log("[FastAF] All inputs:", $$("input, textarea"));
      running = false; updateUI(); return;
    }
    ocrLog(`Using input: <${inputEl.tagName}> id="${inputEl.id}" class="${inputEl.className}"`);

    inputEl.focus();
    inputEl.click();

    // Check for manually entered words first
    const manualEl = $("#fastaf-manual-words");
    let words = null;

    if (manualEl && manualEl.value.trim().length > 3) {
      words = manualEl.value.trim().split(/\s+/).filter(w => w.length > 0);
      ocrLog(`Using ${words.length} manually entered words`);
      if (statusEl) { statusEl.style.color = "#22c55e"; }
    } else {
      // Try automatic extraction
      if (statusEl) { statusEl.textContent = "Scanning for words..."; statusEl.style.color = "#3b82f6"; }
      words = await ocrExtractWords();
    }

    if (!words || words.length === 0) {
      if (statusEl) { statusEl.textContent = "No words found — paste them in the box above, then click START"; statusEl.style.color = "#f59e0b"; }
      running = false; updateUI(); return;
    }

    if (statusEl) { statusEl.textContent = `Ready: ${words.length} words`; statusEl.style.color = "#22c55e"; }

    // Anti-cheat mode: type ALL words into the textarea, then submit with TAB + ENTER
    ocrLog(`Typing ${words.length} words into textarea...`);

    const statsTimer = setInterval(updateStats, 300);
    stats.startTime = Date.now();

    const totalChars = words.reduce((s, w) => s + w.length, 0) + words.length - 1;
    const grossWpm = targetWpm / (targetAccuracy / 100);
    const totalTimeMs = (words.length / grossWpm) * 60000;
    const baseCharDelay = totalTimeMs / totalChars;

    for (let wi = 0; wi < words.length; wi++) {
      if (stopRequested) break;
      const word = words[wi];

      // Decide once per word whether to introduce a typo
      const makeTypo = word.length > 1 && Math.random() * 100 >= targetAccuracy;
      const typoAt = makeTypo ? 1 + Math.floor(Math.random() * (word.length - 1)) : -1;

      for (let i = 0; i < word.length; i++) {
        if (stopRequested) break;
        await sleepHR(humanDelay(baseCharDelay));
        simulateCharRealistic(inputEl, i === typoAt ? wrongChar(word[i]) : word[i]);
      }

      if (wi < words.length - 1) {
        await sleepHR(humanDelay(baseCharDelay));
        simulateCharRealistic(inputEl, " ");
        stats.words++;
      }
    }
    stats.words++; // last word has no trailing space

    if (!stopRequested) {
      ocrLog("Done typing — submitting with TAB + ENTER...");
      await sleepHR(200);

      // TAB to move focus to submit button
      inputEl.dispatchEvent(new KeyboardEvent("keydown", {
        key: "Tab", code: "Tab", keyCode: 9, which: 9, bubbles: true
      }));
      inputEl.dispatchEvent(new KeyboardEvent("keyup", {
        key: "Tab", code: "Tab", keyCode: 9, which: 9, bubbles: true
      }));

      await sleepHR(100);

      // Try clicking a submit button if one exists
      const submitBtn = $("button[type='submit'], input[type='submit'], .btn-submit, #submit-btn, button.btn-primary, .start-btn");
      if (submitBtn) {
        submitBtn.click();
        ocrLog("Clicked submit button");
      } else {
        // ENTER to submit the form
        const activeEl = document.activeElement || inputEl;
        activeEl.dispatchEvent(new KeyboardEvent("keydown", {
          key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true
        }));
        activeEl.dispatchEvent(new KeyboardEvent("keyup", {
          key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true
        }));
        ocrLog("Pressed ENTER to submit");
      }
    }

    clearInterval(statsTimer);
    updateStats();
    running = false;
    stopRequested = false;
    updateUI();
  }

  // ── Normal bot loop ──────────────────────────────────────────────

  async function runNormalBot() {
    running = true;
    stopRequested = false;
    stats = { words: 0, startTime: Date.now() };
    updateUI();
    initAudio();
    if (audioCtx && audioCtx.state === "suspended") audioCtx.resume();

    const inputEl = betaSite
      ? $('textarea[data-testid="Typing-box-input"]') || $("textarea")
      : $("#inputfield");
    if (!inputEl) {
      console.error("FastAF: input field not found");
      running = false; updateUI(); return;
    }

    if (betaSite) {
      // Beta: click the overlay banner or the word box to activate the textarea
      const banner = $('[data-testid="InactiveBanner"]');
      const wordBox = $('[data-testid="WordBox-root"]');
      if (banner) banner.click();
      else if (wordBox) wordBox.click();
      await sleepHR(100);
    }
    inputEl.focus();
    inputEl.click();

    // The site measures net WPM (correct words only), so we must type faster
    // to compensate for words that will be wrong. At 95% accuracy, type at
    // targetWpm / 0.95 gross WPM so the displayed result equals targetWpm.
    const grossWpm = targetWpm / (targetAccuracy / 100);
    const msPerWord = 60000 / grossWpm;
    const mode = targetWpm <= 500 ? "human" : "burst";
    const statsTimer = setInterval(updateStats, 200);

    while (!stopRequested) {
      const word = getCurrentWord();
      if (!word) {
        await yieldMicro();
        if (!getCurrentWord()) break;
        continue;
      }

      const timeLeft = getTimeLeft();
      if (timeLeft === "0:00" || timeLeft === "00:00") break;

      const burst = betaSite ? betaBurstWord : burstWord;

      if (mode === "human") {
        let deadline = msPerWord;
        const elapsed = (Date.now() - stats.startTime) / 60000;
        if (elapsed > 0.03 && stats.words > 1) {
          const ratio = (stats.words / elapsed) / grossWpm;
          if (ratio < 0.95) deadline *= Math.max(0.1, ratio * ratio);
          else if (ratio > 1.05) deadline *= Math.min(1.8, ratio);
        }
        await typeWordCharByChar(inputEl, word, deadline, false);
        await yieldMicro();
      } else {
        burst(inputEl, word);
        let delay = msPerWord;
        const elapsed = (Date.now() - stats.startTime) / 60000;
        if (elapsed > 0.02 && stats.words > 1) {
          const ratio = (stats.words / elapsed) / grossWpm;
          if (ratio < 0.95) delay *= Math.max(0.05, ratio);
          else if (ratio > 1.05) delay *= Math.min(2.0, ratio);
        }
        await sleepHR(Math.max(0.3, delay));
      }
    }

    clearInterval(statsTimer);
    updateStats();
    running = false;
    stopRequested = false;
    updateUI();

    // Beta: after the test, watch for anti-cheat notification/modal
    if (betaSite && !stopRequested) {
      ocrLog("Watching for anti-cheat popup...");
      // Wait for either the modal or the "Open AntiCheat" button
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        if (hasBetaAntiCheat()) {
          ocrLog("Anti-cheat detected — starting automatically...");
          await sleepHR(500);
          runBetaAntiCheat();
          break;
        }
        await sleepHR(300);
      }
    }
  }

  // ── Beta anti-cheat handler ──────────────────────────────────────
  // After a fast test on the beta site, a modal pops up with an image
  // of words to type. We OCR the image and type the words.

  async function waitForElement(selector, timeout = 10000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const el = $(selector);
      if (el) return el;
      await sleepHR(200);
    }
    return null;
  }

  async function runBetaAntiCheat() {
    running = true;
    stopRequested = false;
    updateUI();
    initAudio();
    if (audioCtx && audioCtx.state === "suspended") audioCtx.resume();

    ocrLog("Beta anti-cheat: looking for modal...");

    // If modal isn't open yet, find and click the "Open AntiCheat Test" button
    if (!$('[data-testid="AntiCheatModal-root"]')) {
      ocrLog("Modal not open — looking for Open button...");
      const allBtns = $$('button, [data-testid="Button-root"]');
      for (const b of allBtns) {
        if (/anti.?cheat/i.test(b.textContent)) {
          ocrLog(`Clicking: "${b.textContent.trim()}"...`);
          b.click();
          await sleepHR(1000);
          break;
        }
      }
    }

    // Wait for the anti-cheat modal
    const modal = await waitForElement('[data-testid="AntiCheatModal-root"]', 8000);
    if (!modal) {
      ocrLog("Anti-cheat modal not found");
      running = false; updateUI(); return;
    }
    ocrLog("Modal found");

    // Extract target WPM from stats text (e.g. "140 WPM, Norsk, Normal, ...")
    const statsText = modal.querySelector('[data-testid="Text-root"]');
    let antiCheatWpm = targetWpm;
    if (statsText) {
      const wpmMatch = statsText.textContent.match(/(\d+)\s*WPM/i);
      if (wpmMatch) {
        antiCheatWpm = parseInt(wpmMatch[1], 10);
        ocrLog(`Target: ${antiCheatWpm} WPM`);
      }
    }

    // Wait for the word image to appear (blob URL is generated async)
    ocrLog("Waiting for word image...");
    let wordImg = null;
    for (let attempt = 0; attempt < 30; attempt++) {
      // Check for img with a src (blob: or http)
      const imgs = modal.querySelectorAll('img');
      for (const img of imgs) {
        if (img.src && (img.src.startsWith("blob:") || img.src.startsWith("data:") || img.src.includes("generate_word"))) {
          wordImg = img;
          break;
        }
      }
      // Also check for any img inside the typing box
      if (!wordImg) {
        wordImg = modal.querySelector('[data-testid="AntiCheatTypingBox-root"] img') ||
                  modal.querySelector('[data-testid="Box-root"] img');
      }
      // Also check for canvas (some sites render words on canvas)
      if (!wordImg) {
        const canvas = modal.querySelector('canvas');
        if (canvas) {
          ocrLog("Found canvas element — using as image source");
          wordImg = canvas;
          break;
        }
      }
      if (wordImg) break;
      await sleepHR(500);
    }
    if (!wordImg) {
      // Debug: log what IS in the modal
      const allEls = modal.querySelectorAll('*');
      const tags = {};
      for (const el of allEls) tags[el.tagName] = (tags[el.tagName] || 0) + 1;
      console.log("[FastAF] Modal children:", tags);
      console.log("[FastAF] Modal HTML preview:", modal.innerHTML.substring(0, 500));
      ocrLog("No word image found — paste words manually, then click START");
      running = false; updateUI(); return;
    }
    ocrLog(`Image found: ${(wordImg.src || "canvas").substring(0, 60)}`);

    // Wait for image to fully load if it's an img element
    if (wordImg.tagName === "IMG" && !wordImg.complete) {
      ocrLog("Waiting for image to load...");
      await new Promise(r => { wordImg.onload = r; setTimeout(r, 5000); });
    }

    // Find the anti-cheat input
    const acInput = modal.querySelector('[data-testid="AntiCheatTyping-box-input"]') ||
                    modal.querySelector('input');
    if (!acInput) {
      ocrLog("No input field in modal");
      running = false; updateUI(); return;
    }

    // Check for manually entered words first
    const manualEl = $("#fastaf-manual-words");
    let words = null;

    if (manualEl && manualEl.value.trim().length > 3) {
      words = manualEl.value.trim().split(/\s+/).filter(w => w.length > 0);
      ocrLog(`Using ${words.length} manually entered words`);
    } else {
      // OCR the image
      ocrLog("Running OCR on anti-cheat image...");
      words = await ocrFromImage(wordImg);
    }

    if (!words || words.length === 0) {
      ocrLog("OCR failed — paste the words in the box above, then click START");
      running = false; updateUI(); return;
    }

    ocrLog(`Ready: ${words.length} words — typing at ~${antiCheatWpm} WPM`);

    // Focus and click the input
    acInput.focus();
    acInput.click();
    await sleepHR(200);

    // Type the words
    const fullText = words.join(" ");
    const totalChars = fullText.length;
    const totalTimeMs = (words.length / antiCheatWpm) * 60000;
    const baseCharDelay = totalTimeMs / totalChars;

    stats = { words: 0, startTime: Date.now() };
    const statsTimer = setInterval(updateStats, 300);

    for (let i = 0; i < fullText.length; i++) {
      if (stopRequested) break;
      const char = fullText[i];
      await sleepHR(humanDelay(baseCharDelay));

      // Use execCommand + keydown for React compatibility
      acInput.focus();
      const keyCode = char.charCodeAt(0);
      acInput.dispatchEvent(new KeyboardEvent("keydown", {
        key: char === " " ? " " : char,
        code: char === " " ? "Space" : `Key${char.toUpperCase()}`,
        keyCode: char === " " ? 32 : keyCode,
        which: char === " " ? 32 : keyCode,
        bubbles: true, cancelable: true
      }));
      document.execCommand("insertText", false, char);
      acInput.dispatchEvent(new KeyboardEvent("keyup", {
        key: char === " " ? " " : char,
        code: char === " " ? "Space" : `Key${char.toUpperCase()}`,
        keyCode: char === " " ? 32 : keyCode,
        which: char === " " ? 32 : keyCode,
        bubbles: true
      }));

      highlightKey(char);
      if (char === " ") {
        playKeySound(true);
        stats.words++;
      } else {
        playKeySound(false);
      }
    }
    stats.words++; // last word

    if (!stopRequested) {
      ocrLog("Done typing — clicking Finish...");
      await sleepHR(300);

      // Click the Finish button inside the modal
      const finishBtn = [...modal.querySelectorAll('[data-testid="Button-root"]')].find(
        b => b.textContent.trim() === "Finish"
      );
      if (finishBtn) {
        finishBtn.click();
        ocrLog("Clicked Finish!");
      } else {
        ocrLog("Finish button not found — click it manually");
      }
    }

    clearInterval(statsTimer);
    updateStats();
    running = false;
    stopRequested = false;
    updateUI();
  }

  // ── Listen for OCR progress from background ──────────────────────
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === "ocr-progress") {
      ocrLog(`${msg.status} ${msg.progress}%`);
    }
  });

  // ── Toggle ───────────────────────────────────────────────────────

  function hasBetaAntiCheat() {
    if (!betaSite) return false;
    // Check for the modal itself
    if ($('[data-testid="AntiCheatModal-root"]')) return true;
    // Check for the "Open AntiCheat Test" button in a notification
    const btns = $$('[data-testid="Button-root"]');
    for (const b of btns) {
      if (/anti.?cheat/i.test(b.textContent)) return true;
    }
    // Check for any notification mentioning anti-cheat
    const alerts = $$('[role="alert"], [class*="notification"], [class*="toast"]');
    for (const a of alerts) {
      if (/anti.?cheat/i.test(a.textContent)) return true;
    }
    return false;
  }

  function toggle() {
    if (running) {
      stopRequested = true;
    } else {
      if (hasBetaAntiCheat()) {
        runBetaAntiCheat();
      } else if (isAntiCheatPage()) {
        runAntiCheatBot();
      } else {
        runNormalBot();
      }
    }
  }

  // ── Init ─────────────────────────────────────────────────────────
  function init() {
    if ($("#row1") || $(".speedtest-container") || $("#typingtest") ||
        window.location.href.includes("anticheat") ||
        $('[data-testid="TypingTest-root"]') || $('[data-testid="WordBox-root"]')) {
      injectOverlay();
    } else {
      setTimeout(init, 500);
    }
  }

  if (document.readyState === "complete") init();
  else window.addEventListener("load", init);
})();
