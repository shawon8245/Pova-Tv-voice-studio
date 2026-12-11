/* স্বরলিপি — on-device frontend logic. No build step, no backend. */
(function () {
  "use strict";

  var LS_MODEL_KEY = "sworolipi_model_id";
  var LS_DTYPE_KEY = "sworolipi_dtype";
  var DEFAULT_MODEL_ID = "Xenova/mms-tts-ben";
  var SOFT_MAX_CHARS = 400;

  var $ = function (id) { return document.getElementById(id); };
  var modelIdInput = $("modelIdInput");
  var dtypeSelect = $("dtypeSelect");
  var loadBtn = $("loadBtn");
  var modelBadge = $("modelBadge");
  var progressWrap = $("progressWrap");
  var progressBar = $("progressBar");
  var progressLabel = $("progressLabel");
  var modelReadout = $("modelReadout");
  var modelPanel = $("modelPanel");
  var textInput = $("textInput");
  var charCount = $("charCount");
  var generateBtn = $("generateBtn");
  var statusLine = $("statusLine");
  var errorBox = $("errorBox");
  var outputPanel = $("outputPanel");
  var player = $("player");
  var downloadBtn = $("downloadBtn");
  var outputMeta = $("outputMeta");
  var historyPanel = $("historyPanel");
  var historyList = $("historyList");
  var vuCanvas = $("vuMeter");

  var state = {
    modelReady: false,
    modelLoading: false,
    generating: false,
    currentBlobUrl: null,
    currentFilename: "sworolipi.wav",
    history: []
  };

  // ---- worker setup ---------------------------------------------------------
  var worker = null;
  function ensureWorker() {
    if (worker) return worker;
    worker = new Worker("worker.js", { type: "module" });
    worker.onmessage = onWorkerMessage;
    worker.onerror = function (e) {
      setModelBadge("error");
      showError("Worker crashed: " + (e.message || "unknown error") +
        "\nThis usually means the model file failed to download or parse. Try again, or switch PRECISION.");
      state.modelLoading = false;
      loadBtn.disabled = false;
    };
    return worker;
  }

  function onWorkerMessage(event) {
    var msg = event.data || {};
    if (msg.type === "status") {
      progressLabel.textContent = msg.status + (msg.file ? " — " + msg.file : "");
    } else if (msg.type === "progress") {
      progressWrap.classList.remove("hidden");
      var pct = Math.max(0, Math.min(100, msg.progress || 0));
      progressBar.style.width = pct.toFixed(0) + "%";
      var loadedMB = msg.loaded ? (msg.loaded / 1e6).toFixed(1) : "?";
      var totalMB = msg.total ? (msg.total / 1e6).toFixed(1) : "?";
      progressLabel.textContent =
        (msg.file || "downloading") + ": " + pct.toFixed(0) + "% (" + loadedMB + " / " + totalMB + " MB)";
    } else if (msg.type === "ready") {
      state.modelLoading = false;
      state.modelReady = true;
      setModelBadge("ready");
      progressWrap.classList.add("hidden");
      modelReadout.textContent = msg.cached
        ? "Model already loaded in this session."
        : "Model loaded and cached in this browser. Future visits should load instantly from cache.";
      loadBtn.disabled = false;
      loadBtn.textContent = "⬇ RELOAD MODEL";
      generateBtn.disabled = false;
      generateBtn.textContent = "▶ GENERATE SPEECH";
      setStatus("MODEL READY.");
      clearError();
      modelPanel.open = false;
    } else if (msg.type === "error") {
      state.modelLoading = false;
      state.modelReady = false;
      setModelBadge("error");
      progressWrap.classList.add("hidden");
      loadBtn.disabled = false;
      loadBtn.textContent = "⬇ LOAD MODEL";
      generateBtn.disabled = true;
      generateBtn.textContent = "▶ LOAD MODEL FIRST";
      showError(msg.message);
      setStatus("MODEL LOAD FAILED.");
      if (state.generating) {
        state.generating = false;
        generateBtn.disabled = false;
        setVuMode("idle");
      }
    } else if (msg.type === "result") {
      handleGenerateResult(msg.audio, msg.sampling_rate);
    }
  }

  function setModelBadge(kind) {
    modelBadge.className = "badge " + kind;
    modelBadge.textContent =
      kind === "ready" ? "READY" :
      kind === "loading" ? "LOADING…" :
      kind === "error" ? "FAILED" : "NOT LOADED";
  }

  // ---- model id / dtype persistence -------------------------------------------
  modelIdInput.value = localStorage.getItem(LS_MODEL_KEY) || DEFAULT_MODEL_ID;
  dtypeSelect.value = localStorage.getItem(LS_DTYPE_KEY) || "q8";

  loadBtn.addEventListener("click", function () {
    var modelId = modelIdInput.value.trim();
    if (!modelId) {
      showError("Enter a Hugging Face model ID first (e.g. " + DEFAULT_MODEL_ID + ").");
      return;
    }
    localStorage.setItem(LS_MODEL_KEY, modelId);
    localStorage.setItem(LS_DTYPE_KEY, dtypeSelect.value);

    clearError();
    state.modelLoading = true;
    state.modelReady = false;
    setModelBadge("loading");
    loadBtn.disabled = true;
    generateBtn.disabled = true;
    generateBtn.textContent = "▶ LOAD MODEL FIRST";
    progressWrap.classList.remove("hidden");
    progressBar.style.width = "0%";
    progressLabel.textContent = "starting…";
    modelReadout.textContent = "First load downloads the model (tens of MB, depends on PRECISION) " +
      "from the Hugging Face CDN, then caches it in this browser.";
    setStatus("LOADING MODEL [" + modelId + "] …");

    ensureWorker().postMessage({ type: "load", modelId: modelId, dtype: dtypeSelect.value });
  });

  // ---- character counter ---------------------------------------------------
  function updateCounter() {
    var n = textInput.value.length;
    charCount.textContent = String(n);
    charCount.className = n > SOFT_MAX_CHARS ? "over" : "";
  }
  textInput.addEventListener("input", updateCounter);
  updateCounter();

  // ---- status / error helpers -------------------------------------------------
  function setStatus(msg) { statusLine.textContent = msg; }
  function showError(msg) {
    errorBox.textContent = msg;
    errorBox.classList.remove("hidden");
  }
  function clearError() { errorBox.classList.add("hidden"); }

  // ---- VU meter (signature element, same as backend edition) --------------------
  var ctx2d = vuCanvas.getContext("2d");
  var BAR_COUNT = 24;
  var vu = { mode: "idle", raf: 0, t: 0, analyser: null, freqData: null };

  function drawBars(levels) {
    var W = vuCanvas.width, H = vuCanvas.height;
    ctx2d.clearRect(0, 0, W, H);
    var gap = 6;
    var barW = (W - gap * (BAR_COUNT + 1)) / BAR_COUNT;
    var segH = 8, segGap = 3;
    var maxSegs = Math.floor((H - 12) / (segH + segGap));
    for (var i = 0; i < BAR_COUNT; i++) {
      var lit = Math.round(levels[i] * maxSegs);
      for (var s = 0; s < maxSegs; s++) {
        var frac = s / maxSegs;
        ctx2d.fillStyle =
          s < lit ? (frac > 0.85 ? "#ff4d29" : frac > 0.6 ? "#ffd75e" : "#ffb000")
                  : "#241b06";
        var x = gap + i * (barW + gap);
        var y = H - 6 - (s + 1) * (segH + segGap);
        ctx2d.fillRect(x, y, barW, segH);
      }
    }
  }

  function idleLevels() {
    var out = [];
    for (var i = 0; i < BAR_COUNT; i++) out.push(0.04);
    return out;
  }

  function tick() {
    vu.t += 1;
    var levels = [];
    if (vu.mode === "generating") {
      for (var i = 0; i < BAR_COUNT; i++) {
        var wavefront = (vu.t * 0.6) % (BAR_COUNT + 8);
        var d = Math.abs(i - wavefront);
        levels.push(Math.max(0.05, 0.9 - d * 0.18 + Math.random() * 0.05));
      }
    } else if (vu.mode === "playing" && vu.analyser) {
      vu.analyser.getByteFrequencyData(vu.freqData);
      var bins = vu.freqData.length;
      for (var b = 0; b < BAR_COUNT; b++) {
        var start = Math.floor(Math.pow(b / BAR_COUNT, 1.6) * bins);
        var end = Math.max(start + 1, Math.floor(Math.pow((b + 1) / BAR_COUNT, 1.6) * bins));
        var sum = 0;
        for (var k = start; k < end; k++) sum += vu.freqData[k];
        levels.push(Math.min(1, (sum / (end - start)) / 200));
      }
    } else {
      levels = idleLevels();
      drawBars(levels);
      vu.raf = 0;
      return;
    }
    drawBars(levels);
    vu.raf = requestAnimationFrame(tick);
  }

  function setVuMode(mode) {
    vu.mode = mode;
    if (!vu.raf && mode !== "idle") vu.raf = requestAnimationFrame(tick);
    if (mode === "idle" && !vu.raf) drawBars(idleLevels());
  }
  drawBars(idleLevels());

  var audioCtx = null, sourceNode = null;
  function attachAnalyser() {
    if (vu.analyser) return true;
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      audioCtx = new AC();
      sourceNode = audioCtx.createMediaElementSource(player);
      vu.analyser = audioCtx.createAnalyser();
      vu.analyser.fftSize = 256;
      vu.freqData = new Uint8Array(vu.analyser.frequencyBinCount);
      sourceNode.connect(vu.analyser);
      vu.analyser.connect(audioCtx.destination);
      return true;
    } catch (e) {
      vu.analyser = null;
      return false;
    }
  }

  player.addEventListener("play", function () {
    if (attachAnalyser()) {
      if (audioCtx && audioCtx.state === "suspended") audioCtx.resume();
      setVuMode("playing");
    } else {
      setVuMode("generating");
    }
  });
  ["pause", "ended"].forEach(function (ev) {
    player.addEventListener(ev, function () {
      if (!state.generating) setVuMode("idle");
    });
  });

  // ---- generate --------------------------------------------------------------
  generateBtn.addEventListener("click", function () {
    if (!state.modelReady) {
      modelPanel.open = true;
      showError("Model isn't loaded yet. Press LOAD MODEL above first.");
      return;
    }
    if (state.generating) return;

    var text = textInput.value.trim();
    clearError();
    if (!text) { showError("Input text is empty."); return; }

    state.generating = true;
    generateBtn.disabled = true;
    generateBtn.textContent = "■ GENERATING…";
    setVuMode("generating");
    var t0 = Date.now();
    setStatus("SYNTHESIZING ON-DEVICE …");
    var timerId = setInterval(function () {
      setStatus("SYNTHESIZING ON-DEVICE … " + Math.floor((Date.now() - t0) / 1000) + "s");
    }, 1000);

    state._genTimerId = timerId;
    state._genT0 = t0;
    ensureWorker().postMessage({ type: "generate", text: text });
  });

  function handleGenerateResult(audio, sampleRate) {
    clearInterval(state._genTimerId);
    var elapsed = ((Date.now() - state._genT0) / 1000).toFixed(1);
    state.generating = false;
    generateBtn.disabled = false;
    generateBtn.textContent = "▶ GENERATE SPEECH";

    var wavBytes = encodeWavPCM16(audio, sampleRate);
    var blob = new Blob([wavBytes], { type: "audio/wav" });
    var url = URL.createObjectURL(blob);
    var filename = "sworolipi_" + Date.now() + ".wav";

    state.currentBlobUrl = url;
    state.currentFilename = filename;
    player.src = url;
    outputPanel.classList.remove("hidden");
    var duration = (audio.length / sampleRate).toFixed(2);
    outputMeta.textContent = duration + "s · " + sampleRate + " Hz · generated in " + elapsed + "s";
    setStatus("DONE in " + elapsed + "s. PRESS PLAY.");
    pushHistory(url, textInput.value.trim(), filename);
    if (player.paused) setVuMode("idle");
  }

  // ---- WAV encoding (mono, PCM16) ---------------------------------------------
  function encodeWavPCM16(float32, sampleRate) {
    var peak = 0;
    for (var i = 0; i < float32.length; i++) {
      var a = Math.abs(float32[i]);
      if (a > peak) peak = a;
    }
    var scale = peak > 1 ? 1 / peak : 1;

    var bytesPerSample = 2;
    var blockAlign = bytesPerSample;
    var dataSize = float32.length * bytesPerSample;
    var buffer = new ArrayBuffer(44 + dataSize);
    var view = new DataView(buffer);

    function writeStr(offset, str) {
      for (var j = 0; j < str.length; j++) view.setUint8(offset + j, str.charCodeAt(j));
    }

    writeStr(0, "RIFF");
    view.setUint32(4, 36 + dataSize, true);
    writeStr(8, "WAVE");
    writeStr(12, "fmt ");
    view.setUint32(16, 16, true);       // PCM fmt chunk size
    view.setUint16(20, 1, true);        // PCM format
    view.setUint16(22, 1, true);        // mono
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * blockAlign, true); // byte rate
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, 16, true);       // bits per sample
    writeStr(36, "data");
    view.setUint32(40, dataSize, true);

    var offset = 44;
    for (var k = 0; k < float32.length; k++, offset += 2) {
      var s = Math.max(-1, Math.min(1, float32[k] * scale));
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return buffer;
  }

  // ---- download --------------------------------------------------------------------
  downloadBtn.addEventListener("click", function () {
    if (!state.currentBlobUrl) return;
    var a = document.createElement("a");
    a.href = state.currentBlobUrl;
    a.download = state.currentFilename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  });

  // ---- history (session-only, last 5) --------------------------------------------------
  function pushHistory(url, text, filename) {
    state.history.unshift({ url: url, filename: filename, label: text });
    while (state.history.length > 5) {
      var dropped = state.history.pop();
      if (dropped.url !== state.currentBlobUrl) URL.revokeObjectURL(dropped.url);
    }
    renderHistory();
  }

  function renderHistory() {
    historyPanel.classList.toggle("hidden", state.history.length === 0);
    historyList.innerHTML = "";
    state.history.forEach(function (item) {
      var li = document.createElement("li");

      var playBtn = document.createElement("button");
      playBtn.className = "btn btn-small";
      playBtn.type = "button";
      playBtn.textContent = "▶";
      playBtn.setAttribute("aria-label", "Replay clip");
      playBtn.addEventListener("click", function () {
        state.currentBlobUrl = item.url;
        state.currentFilename = item.filename;
        player.src = item.url;
        outputPanel.classList.remove("hidden");
        player.play();
      });

      var dlBtn = document.createElement("button");
      dlBtn.className = "btn btn-small";
      dlBtn.type = "button";
      dlBtn.textContent = "⬇";
      dlBtn.setAttribute("aria-label", "Download clip");
      dlBtn.addEventListener("click", function () {
        var a = document.createElement("a");
        a.href = item.url;
        a.download = item.filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
      });

      var label = document.createElement("span");
      label.className = "h-label";
      label.textContent = item.label;

      li.appendChild(playBtn);
      li.appendChild(dlBtn);
      li.appendChild(label);
      historyList.appendChild(li);
    });
  }
})();
