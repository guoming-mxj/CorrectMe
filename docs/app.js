// CorrectMe web app. Everything runs in the browser; your key and deck stay on this device.
import {
  LANGUAGES, LEVELS, LEVELS_ZH, WEAK_THRESHOLD, addCard, cardLanguage, buildCorrectionSystemPrompt, buildCorrectionUserPrompt, buildSystemPrompt,
  buildUserPrompt, dueCards, parseCorrection, parseReply, reviewCard, scorePronunciation, segmentTranscript,
  weakWords, whisperToHeard,
} from "./lib.js";

// ------------------------------------------------------------------ storage

const DEFAULTS = {
  baseUrl: "https://api.siliconflow.cn/v1",
  apiKey: "",
  model: "Qwen/Qwen2.5-7B-Instruct",
  sttModel: "FunAudioLLM/SenseVoiceSmall",
  engine: "whisper", // 国内浏览器内置语音识别依赖 Google 服务，默认走 Whisper 兼容接口
  level: "B2",
  language: "en", // en | zh (the language you practise)
  levelZh: "HSK4",
  nativeLanguage: "简体中文",
};

function readJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}
function writeJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

const saved = readJSON("cm_settings", null);
let settings = { ...DEFAULTS, ...(saved || {}) };
let deck = readJSON("cm_deck", []);
if (!Array.isArray(deck)) deck = [];
const lang = () => (settings.language === "zh" ? "zh" : "en");
const levelFor = (l) => (l === "zh" ? settings.levelZh : settings.level);
const saveSettings = () => writeJSON("cm_settings", settings);
const saveDeck = () => writeJSON("cm_deck", deck);

// 升级旧版默认设置：印尼语释义 / C2 / Groq 后端 → 简体中文 / B2 / 硅基流动（仅执行一次）
if (saved) {
  let changed = false;
  if (saved.nativeLanguage === "Indonesian") { settings.nativeLanguage = DEFAULTS.nativeLanguage; changed = true; }
  if (saved.level === "C2") { settings.level = DEFAULTS.level; changed = true; }
  if (saved.baseUrl === "https://api.groq.com/openai/v1" || saved.engine === "auto") {
    settings.baseUrl = DEFAULTS.baseUrl;
    settings.model = DEFAULTS.model;
    settings.sttModel = DEFAULTS.sttModel;
    settings.engine = DEFAULTS.engine;
    // Groq 的 Key 在硅基流动不能用，清空以免误导
    settings.apiKey = "";
    changed = true;
  }
  if (changed) saveSettings();
}

// ------------------------------------------------------------------ tiny DOM helper

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (k === "text") node.textContent = v;
    else if (k === "ref") v(node);
    else node.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}
// Model output is untrusted: it is only ever inserted as text, never as HTML.

const view = document.getElementById("view");

// ------------------------------------------------------------------ speech capture

const SR = window.SpeechRecognition || window.webkitSpeechRecognition;

function chosenEngine() {
  if (settings.engine === "browser") return SR ? "browser" : "whisper";
  if (settings.engine === "whisper") return "whisper";
  return SR ? "browser" : "whisper";
}

const SPEECH_ERRORS = {
  "not-allowed": "麦克风权限被拒绝：请同时检查浏览器站点设置和手机系统应用权限。",
  "service-not-allowed": "当前浏览器不允许语音识别。请在「设置」中改用 Whisper 引擎。",
  "audio-capture": "未找到麦克风。",
  network: "浏览器内置语音识别服务连接失败（国内网络通常无法访问 Google 服务），请在「设置」中把语音识别引擎改为 Whisper。",
  "no-speech": "没有听到声音，请靠近麦克风重试。",
};

/** Browser speech recognition. stop() resolves with {text, words:null}. */
function browserCapture(onLive) {
  const rec = new SR();
  rec.lang = lang() === "zh" ? "zh-CN" : "en-US";
  rec.interimResults = true;
  rec.continuous = false;
  rec.maxAlternatives = 1;
  let finalText = "";
  let interim = "";
  let error = null;
  let done;
  const finished = new Promise((resolve) => (done = resolve));
  rec.onresult = (e) => {
    interim = "";
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      if (r.isFinal) finalText += r[0].transcript + " ";
      else interim += r[0].transcript;
    }
    onLive?.((finalText + interim).trim());
  };
  rec.onerror = (e) => { error = e.error; };
  rec.onend = () => {
    const text = (finalText || interim).trim();
    if (error && !text) done({ error: SPEECH_ERRORS[error] || `语音错误：${error}` });
    else done({ text, words: null });
  };
  rec.start();
  return { stop: () => { try { rec.stop(); } catch { /* already stopped */ } return finished; }, finished };
}

/** Records audio and sends it to a Whisper endpoint. stop() resolves with {text, words}. */
async function whisperCapture() {
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    return { error: "当前浏览器无法录音。" };
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (err) {
    const name = err?.name || "未知错误";
    const hint = {
      SecurityError: "当前页面不是 HTTPS 安全环境，或浏览器禁用了录音接口",
      NotAllowedError: "麦克风权限被拒绝：请同时检查浏览器站点设置和手机系统应用权限",
      NotReadableError: "麦克风正被其他应用占用，或被系统禁用",
      NotFoundError: "未检测到麦克风设备",
      OverconstrainedError: "麦克风参数不受支持",
    }[name];
    return { error: hint || `无法启动麦克风（${name}）` };
  }
  const mimeType = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg"]
    .find((t) => MediaRecorder.isTypeSupported?.(t));
  const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
  const chunks = [];
  recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  let done;
  const finished = new Promise((resolve) => (done = resolve));
  recorder.onstop = async () => {
    stream.getTracks().forEach((t) => t.stop());
    try {
      const type = recorder.mimeType || mimeType || "audio/webm";
      const ext = type.includes("mp4") ? "m4a" : type.includes("ogg") ? "ogg" : "webm";
      const form = new FormData();
      form.append("file", new Blob(chunks, { type }), `speech.${ext}`);
      form.append("model", settings.sttModel);
      // 只发 model + file：兼容硅基流动 SenseVoiceSmall 等国内 ASR，也兼容标准 Whisper 接口
      const json = await apiFetch("/audio/transcriptions", { method: "POST", body: form });
      done({ text: (json.text || "").trim(), words: whisperToHeard(json, lang()) });
    } catch (err) {
      done({ error: err.message });
    }
  };
  recorder.start();
  return { stop: () => { if (recorder.state !== "inactive") recorder.stop(); return finished; }, finished: null };
}

/** Start capturing with the chosen engine. Returns {stop()} or {error}. */
async function startCapture(onLive) {
  if (chosenEngine() === "browser") return browserCapture(onLive);
  if (!settings.apiKey) return { error: "Whisper 引擎需要 API Key，请在「设置」中填写。" };
  return whisperCapture();
}

// ------------------------------------------------------------------ API calls (OpenAI-compatible)

async function apiFetch(path, init = {}, cfg = settings) {
  const base = cfg.baseUrl.replace(/\/+$/, "");
  const headers = { ...(init.headers || {}) };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
  if (typeof init.body === "string") headers["Content-Type"] = "application/json";
  let res;
  try {
    res = await fetch(base + path, { ...init, headers });
  } catch {
    throw new Error(
      "无法连接 AI 服务。\n请检查网络、「设置」中的 Base URL，以及服务是否允许浏览器访问。"
    );
  }
  const text = await res.text();
  if (!res.ok) {
    let detail = text.slice(0, 300);
    try { detail = JSON.parse(text).error?.message || detail; } catch { /* keep raw text */ }
    const hint =
      res.status === 401 ? "\nAPI Key 错误或已失效。"
      : res.status === 402 ? "\n账户余额不足，请到 cloud.siliconflow.cn 充值（对话与转写免费，语音合成按量计费）。"
      : res.status === 404 ? "\n模型名称错误或当前账号不可用。请在「设置」中点「获取模型列表」。"
      : res.status === 429 ? "\n免费额度已用尽，请稍后再试。"
      : "";
    throw new Error(`请求失败 (HTTP ${res.status})：${detail}${hint}`);
  }
  try { return JSON.parse(text); } catch { throw new Error("AI 服务返回的不是有效 JSON。"); }
}

async function chat(system, user, temperature) {
  const json = await apiFetch("/chat/completions", {
    method: "POST",
    body: JSON.stringify({
      model: settings.model,
      temperature,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    }),
  });
  return json?.choices?.[0]?.message?.content;
}

async function generateReply(partnerText, history) {
  const content = await chat(
    buildSystemPrompt(levelFor(lang()), settings.nativeLanguage, lang()),
    buildUserPrompt(partnerText, history),
    0.7
  );
  return { ...parseReply(content), language: lang() };
}

async function correctSpeech(text, speaker) {
  const content = await chat(
    buildCorrectionSystemPrompt(settings.nativeLanguage, speaker, lang()),
    buildCorrectionUserPrompt(text),
    0.2
  );
  return { ...parseCorrection(content), language: lang() };
}

// ------------------------------------------------------------------ views

const state = {
  tab: "practice",
  step: "partner", // partner | replies | result
  partnerText: "",
  reply: null,
  version: "advanced",
  result: null,
  heardText: "",
  history: [],
  busy: false,
  recording: null, // active capture handle
  live: "",
  message: null, // {kind: 'error'|'notice', text}
  speaking: null, // key of currently spoken text
  addedWords: 0,
  review: { revealed: false },
  correct: { text: "", speaker: "self", result: null, analyzed: "", loading: false, added: 0 },
};

function go(tab) {
  stopRecordingQuietly();
  stopSpeakingQuietly();
  state.tab = tab;
  state.message = null;
  render();
}

// ------------------------------------------------------------------ read-aloud (SiliconFlow TTS, free cloud fallback, browser TTS)

let speakingAudio = null;
let speakingAbort = null;

function stopSpeakingQuietly() {
  if ("speechSynthesis" in window) window.speechSynthesis.cancel();
  if (speakingAbort) { speakingAbort.abort(); speakingAbort = null; }
  if (speakingAudio) {
    speakingAudio.pause();
    speakingAudio.removeAttribute("src");
    speakingAudio = null;
  }
  state.speaking = null;
}

function playAudioBlob(blob, key, onFail) {
  const url = URL.createObjectURL(blob);
  const a = new Audio(url);
  speakingAudio = a;
  state.speaking = key;
  const finish = () => {
    if (state.speaking === key) { state.speaking = null; speakingAudio = null; render(); }
    URL.revokeObjectURL(url);
  };
  a.onended = finish;
  a.onerror = () => { finish(); onFail(); };
  a.play().catch(() => { finish(); onFail(); });
  render();
}

async function speakWithSiliconFlow(text, language, key, onFail) {
  if (!settings.apiKey) { onFail("未填写 API Key"); return; }
  const ctrl = new AbortController();
  speakingAbort = ctrl;
  let reason = "";
  try {
    const res = await fetch(settings.baseUrl.replace(/\/+$/, "") + "/audio/speech", {
      method: "POST",
      headers: { Authorization: `Bearer ${settings.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "FunAudioLLM/CosyVoice2-0.5B",
        input: text.slice(0, 200),
        voice: "FunAudioLLM/CosyVoice2-0.5B:alex",
        response_format: "mp3",
        speed: 0.9,
      }),
      signal: ctrl.signal,
    });
    if (!res.ok) { reason = res.status === 402 ? "硅基流动账户余额不足" : `HTTP ${res.status}`; throw new Error(reason); }
    const blob = await res.blob();
    speakingAbort = null;
    if (state.speaking !== key) return;
    playAudioBlob(blob, key, () => onFail(reason));
  } catch {
    speakingAbort = null;
    if (ctrl.signal.aborted || state.speaking !== key) return;
    onFail(reason || "网络或 TTS 服务不可用");
  }
}

function speakWithBrowser(text, language, key, onFail) {
  if (!("speechSynthesis" in window) || !window.SpeechSynthesisUtterance) { onFail(); return; }
  const u = new SpeechSynthesisUtterance(text);
  u.lang = language === "zh" ? "zh-CN" : "en-US";
  const prefix = language === "zh" ? "zh" : "en";
  const voice = (window.speechSynthesis.getVoices() || []).find((v) => (v.lang || "").toLowerCase().startsWith(prefix));
  if (voice) u.voice = voice;
  u.rate = 0.9;
  u.onend = () => { if (state.speaking === key) { state.speaking = null; render(); } };
  u.onerror = (e) => {
    if (state.speaking !== key) return;
    if (e.error === "interrupted" || e.error === "canceled") { state.speaking = null; render(); return; }
    onFail();
  };
  window.speechSynthesis.speak(u);
}

function speakWithCloud(text, language, key, onFail) {
  const clip = text.slice(0, 200);
  const url = (t) => `https://dict.youdao.com/dictvoice?audio=${encodeURIComponent(t)}&type=${language === "zh" ? 1 : 2}`;
  const a = new Audio(url(clip));
  speakingAudio = a;
  state.speaking = key;
  let timer = null;
  const clear = () => { if (timer) { clearTimeout(timer); timer = null; } };
  const finish = () => { clear(); if (state.speaking === key) { state.speaking = null; speakingAudio = null; render(); } };
  a.onended = finish;
  a.onerror = () => {
    if (state.speaking !== key) return;
    const clean = clip.replace(/[?!！？,.;:：；，。]/g, "").trim();
    if (clean && clean !== clip) {
      const a2 = new Audio(url(clean));
      speakingAudio = a2;
      a2.onended = finish;
      const retryFail = () => {
        if (state.speaking !== key) return;
        clear(); state.speaking = null; speakingAudio = null; onFail();
      };
      a2.onerror = retryFail;
      a2.play().catch(() => a2.onerror());
      timer = setTimeout(retryFail, 6000);
      return;
    }
    clear(); state.speaking = null; speakingAudio = null; onFail();
  };
  a.play().catch(() => a.onerror());
  timer = setTimeout(() => a.onerror(), 6000);
}

function speak(text, language, key) {
  if (state.speaking === key) { stopSpeakingQuietly(); render(); return; }
  stopSpeakingQuietly();
  state.speaking = key;
  speakWithSiliconFlow(text, language, key, (reason) => {
    if (state.speaking !== key) return;
    speakWithCloud(text, language, key, () => {
      if (state.speaking !== key) return;
      speakWithBrowser(text, language, key, () => {
        if (state.speaking !== key) return;
        state.speaking = null;
        state.message = {
          kind: "error",
          text: reason === "硅基流动账户余额不足"
            ? "朗读失败：硅基流动账户欠费拦截，代金券需先充值任意金额（最低 0.01 元）才能激活。请到 cloud.siliconflow.cn → 余额充值。"
            : `朗读失败（${reason || "免费朗读不可用"}）：请检查网络或换 Chrome 打开。`,
        };
        render();
      });
      render();
    });
  });
  render();
}

function stopRecordingQuietly() {
  if (state.recording) {
    state.recording.stop?.();
    state.recording = null;
  }
}

function messageBox() {
  if (!state.message) return null;
  return el("div", { class: state.message.kind === "error" ? "error" : "notice", role: "alert" }, state.message.text);
}

function needsKey() {
  return !settings.apiKey && !/localhost|127\.0\.0\.1/.test(settings.baseUrl);
}

function updateChrome() {
  document.querySelectorAll(".tab").forEach((b) => {
    if (b.dataset.tab === state.tab) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  });
  const due = dueCards(deck).length;
  const pill = document.getElementById("due-count");
  pill.hidden = due === 0;
  pill.textContent = String(due);
  document.getElementById("lang-btn").textContent = lang() === "zh" ? "练习：中文 ⇄" : "练习：English ⇄";
  document.getElementById("engine-badge").textContent =
    chosenEngine() === "browser" ? "识别：浏览器" : "识别：Whisper";
}

// 今日头条 / 微信 / QQ 等 App 内置 WebView 默认不向网页透传麦克风权限
const inAppBrowser = () => /Toutiao|NewsArticle|bytedance|MicroMessenger|QQ\/|Weibo|AlipayClient/i.test(navigator.userAgent || "");

function render() {
  const banner = inAppBrowser()
    ? [el("div", { class: "error", role: "alert" },
        "当前在 App 内置浏览器中，无法使用麦克风。请点右上角「···」→「在浏览器中打开」，选 Chrome 或系统浏览器，再「添加到主屏幕」。")]
    : [];
  view.replaceChildren(
    ...banner,
    state.tab === "practice" ? renderPractice()
      : state.tab === "correct" ? renderCorrect()
      : state.tab === "deck" ? renderDeck()
      : renderSettings()
  );
  updateChrome();
}

// ---- practice

async function toggleCapture(onDone) {
  if (state.recording) {
    const handle = state.recording;
    state.recording = null;
    state.busy = true;
    render();
    const out = await handle.stop();
    state.busy = false;
    onDone(out);
    return;
  }
  state.message = null;
  const handle = await startCapture((text) => {
    state.live = text;
    const target = document.getElementById("live");
    if (target) target.textContent = text || "…";
  });
  if (handle.error) {
    state.message = { kind: "error", text: handle.error };
    render();
    return;
  }
  state.live = "";
  state.recording = handle;
  render();
  // Browser recognition ends by itself after a pause: finish automatically.
  handle.finished?.then((out) => {
    if (state.recording === handle) {
      state.recording = null;
      onDone(out);
    }
  });
}

function micButton(label, onDone) {
  const recording = !!state.recording;
  return el(
    "button",
    {
      class: `btn block ${recording ? "danger" : ""}`,
      type: "button",
      onclick: () => toggleCapture(onDone),
      disabled: state.busy,
    },
    recording ? [el("span", { class: "recdot" }), "停止"] : label
  );
}

function renderPractice() {
  const box = el("section", {}, messageBox());
  if (needsKey()) {
    box.append(
      el("div", { class: "notice" }, "请先在「设置」里填写 API Key（cloud.siliconflow.cn 可免费申请），再回来练习。")
    );
  }
  if (state.step === "partner") box.append(partnerStep());
  else if (state.step === "replies") box.append(repliesStep());
  else box.append(resultStep());
  return box;
}

function partnerStep() {
  let makeBtn = { disabled: false }; // replaced by the real buttons once they are created
  let fixBtn = { disabled: false };
  const ta = el("textarea", {
    id: "partner",
    placeholder: lang() === "zh"
      ? "输入对方说的话（中文），或点麦克风让对方直接说。"
      : "输入对方说的话（英文），或点麦克风让对方直接说。",
    "aria-label": "对方说的话",
  });
  ta.value = state.partnerText;
  ta.addEventListener("input", () => {
    state.partnerText = ta.value;
    makeBtn.disabled = state.busy || !ta.value.trim() || !!state.recording;
    fixBtn.disabled = !ta.value.trim() || !!state.recording;
  });

  const mic = micButton(
    "🎙️ 聆听对方说话",
    (out) => {
      if (out.error) state.message = { kind: "error", text: out.error };
      else if (out.text) state.partnerText = out.text;
      else state.message = { kind: "notice", text: "没有听到声音，请重试。" };
      render();
    }
  );

  return el(
    "div",
    {},
    el("h2", {}, "对方说了什么？"),
    ta,
    el("div", { id: "live", class: "live", "aria-live": "polite" }, state.recording ? state.live || "正在聆听…" : ""),
    el("div", { class: "row" }, mic),
    el(
      "button",
      {
        class: "btn block",
        type: "button",
        disabled: state.busy || !state.partnerText.trim() || !!state.recording,
        ref: (node) => { makeBtn = node; },
        onclick: async () => {
          state.busy = true;
          state.message = null;
          render();
          try {
            const reply = await generateReply(state.partnerText, state.history);
            state.reply = reply;
            state.version = "advanced";
            state.addedWords = 0;
            for (const t of reply.targetWords) if (addCard(deck, { ...t, language: reply.language })) state.addedWords++;
            saveDeck();
            state.step = "replies";
          } catch (err) {
            state.message = { kind: "error", text: err.message };
          }
          state.busy = false;
          render();
        },
      },
      state.busy ? "正在生成回复…" : "生成回复"
    ),
    el("button", {
      class: "btn secondary block",
      type: "button",
      style: "margin-top:10px",
      disabled: !state.partnerText.trim() || !!state.recording,
      ref: (node) => { fixBtn = node; },
      onclick: () => {
        state.correct = { ...state.correct, text: state.partnerText, speaker: "other", result: null };
        go("correct");
      },
    }, "纠正这句话"),
    el("p", { class: "muted" }, "回复只以文字呈现，需要你自己朗读出来。")
  );
}

const pinyinOf = (r, v) => (v === "natural" ? r.naturalPinyin : r.advancedPinyin) || "";

function targetLine(t) {
  return el("div", { class: "target" },
    el("b", { lang: "zh-CN" }, t.word), t.pinyin ? ` (${t.pinyin})` : "", t.meaning ? ` — ${t.meaning}` : "",
    t.example ? el("div", { class: "muted" }, `“${t.example}”`) : null);
}

function repliesStep() {
  const r = state.reply;
  const pick = (v) => () => { state.version = v; render(); };
  const option = (v, label) =>
    el(
      "button",
      { class: "card selectable", type: "button", "aria-pressed": String(state.version === v), onclick: pick(v) },
      el("div", { class: "label" }, label),
      el("div", r.language === "zh" ? { lang: "zh-CN", style: "font-size:20px" } : {}, r[v]),
      pinyinOf(r, v) ? el("div", { class: "muted" }, pinyinOf(r, v)) : null
    );
  const mic = micButton(
    "🎙️ 朗读出来",
    (out) => {
      if (out.error) state.message = { kind: "error", text: out.error };
      else scoreReading(out);
      render();
    }
  );
  return el(
    "div",
    {},
    el("p", { class: "muted" }, r.context ?? `对方： “${state.partnerText.trim()}”`),
    option("natural", r.labels?.natural ?? "自然表达"),
    option("advanced", r.labels?.advanced ?? "进阶表达"),
    el("div", { class: "row" },
      el("button", { class: "btn secondary", type: "button",
        onclick: () => speak(r.natural, r.language, "natural") },
        state.speaking === "natural" ? "⏹ 停止朗读（自然）" : "🔊 朗读自然表达"),
      el("button", { class: "btn secondary", type: "button",
        onclick: () => speak(r.advanced, r.language, "advanced") },
        state.speaking === "advanced" ? "⏹ 停止朗读（进阶）" : "🔊 朗读进阶表达")
    ),
    r.targetWords.length ? el("h3", {}, "目标词汇") : null,
    ...r.targetWords.map(targetLine),
    state.addedWords ? el("p", { class: "muted" }, `已加入词卡 ${state.addedWords} 个新词。`) : null,
    el("div", { id: "live", class: "live", "aria-live": "polite" }, state.recording ? state.live || "正在聆听…" : ""),
    el("div", { class: "row" }, mic),
    el("button", { class: "btn secondary block", type: "button", disabled: !!state.recording,
      onclick: () => { state.step = "partner"; state.message = null; render(); } }, "更换对方的话")
  );
}

function scoreReading(out) {
  const reference = state.reply[state.version];
  if (!out.text) {
    state.message = { kind: "notice", text: "没有听到声音，请重试。" };
    return;
  }
  state.heardText = out.text;
  state.result = scorePronunciation(reference, out.words || out.text, state.reply.language || "en");
  state.step = "result";
}

function resultStep() {
  const r = state.result;
  const level = r.overall >= 85 ? "ok" : r.overall >= WEAK_THRESHOLD ? "close" : "bad";
  const weak = weakWords(r);
  const chip = (w) => {
    const cls = w.status === "missing" || w.status === "wrong" ? "bad" : w.score < WEAK_THRESHOLD ? "close" : "ok";
    const title = w.heard && w.heard !== w.reference ? `识别为：${w.heard}` : w.status === "missing" ? "未识别到" : `${w.score}`;
    return el("span", { class: `w ${cls}`, title }, w.reference);
  };
  return el(
    "div",
    {},
    el("h2", {}, "发音评分结果"),
    el("div", { class: `score ${level}` }, String(r.overall), el("small", {}, " / 100")),
    el("div", { class: "words" }, r.words.map(chip)),
    weak.length
      ? el("p", {}, "重点练习：", el("b", {}, weak.map((w) => w.reference).join(", ")))
      : el("p", {}, "清晰自信，很棒！"),
    el("details", {}, el("summary", {}, "识别结果"), el("p", { class: "muted" }, state.heardText || "（空）"),
      r.extra.length ? el("p", { class: "muted" }, `多读出的词：${r.extra.join(" ")}`) : null),
    el("p", { class: "muted" },
      "该分数衡量的是识别引擎能否听懂每个词，而非音素级准确度。语音识别对口音较宽容，请把它当练习参考，不要当考试分数。"),
    el("div", { class: "row" },
      el("button", { class: "btn", type: "button", onclick: () => { state.step = "replies"; state.message = null; render(); } }, "再读一次"),
      el("button", { class: "btn secondary", type: "button", onclick: () => {
        state.history.push([state.partnerText, state.reply[state.version]]);
        state.partnerText = ""; state.reply = null; state.result = null; state.step = "partner"; render();
      } }, "下一轮"))
  );
}

// ---- correction

const ISSUE_LABELS = {
  grammar: "语法",
  "word choice": "用词",
  collocation: "搭配",
  unnatural: "不够地道",
  other: "其他",
};

function practiceCorrected() {
  const c = state.correct;
  const r = c.result;
  state.reply = {
    natural: r.corrected,
    advanced: r.polished,
    naturalPinyin: r.correctedPinyin || "",
    advancedPinyin: r.polishedPinyin || "",
    language: r.language || "en",
    targetWords: [],
    labels: { natural: "订正版本", advanced: "高阶版本" },
    context: `原话： “${c.analyzed.trim()}”`,
  };
  state.partnerText = c.analyzed;
  state.version = "natural";
  state.result = null;
  state.addedWords = 0;
  state.step = "replies";
  go("practice");
}

function renderCorrect() {
  const c = state.correct;
  let correctBtn = { disabled: false };
  const ta = el("textarea", {
    id: "ctext",
    placeholder: lang() === "zh"
      ? "说出或输入想纠正的中文句子。"
      : "说出或输入想纠正的英文句子。",
    "aria-label": "待纠正文本",
  });
  ta.value = c.text;
  ta.addEventListener("input", () => {
    c.text = ta.value;
    correctBtn.disabled = c.loading || !ta.value.trim() || !!state.recording;
  });
  const who = el("select", { id: "speaker", "aria-label": "说话人" },
    el("option", { value: "self" }, "我"), el("option", { value: "other" }, "对方"));
  who.value = c.speaker;
  who.addEventListener("change", () => { c.speaker = who.value; render(); });

  const mic = micButton("🎙️ 说出或录音", (out) => {
    if (out.error) state.message = { kind: "error", text: out.error };
    else if (out.text) { c.text = out.text; c.result = null; }
    else state.message = { kind: "notice", text: "没有听到声音，请重试。" };
    render();
  });

  const box = el("section", {},
    messageBox(),
    needsKey() ? el("div", { class: "notice" }, "请先在「设置」中填写 API Key。") : null,
    el("h2", {}, "口语纠错"),
    el("p", { class: "muted" }, `说出或输入任意${lang() === "zh" ? "中文" : "英文"}内容，可以是我说的，也可以是对方说的。`),
    el("label", { for: "speaker" }, "是谁说的？"),
    who,
    c.speaker === "other" ? el("p", { class: "muted" }, "录音前请先告知对方。") : null,
    el("label", { for: "ctext" }, "口语内容"),
    ta,
    el("div", { id: "live", class: "live", "aria-live": "polite" }, state.recording ? state.live || "正在聆听…" : ""),
    el("div", { class: "row" }, mic),
    el("button", {
      class: "btn block",
      type: "button",
      disabled: c.loading || !c.text.trim() || !!state.recording,
      ref: (node) => { correctBtn = node; },
      onclick: async () => {
        c.loading = true;
        c.result = null;
        state.message = null;
        render();
        try {
          const result = await correctSpeech(c.text, c.speaker);
          c.analyzed = c.text;
          c.added = 0;
          for (const t of result.targetWords) if (addCard(deck, { ...t, language: result.language })) c.added++;
          saveDeck();
          c.result = result;
        } catch (err) {
          state.message = { kind: "error", text: err.message };
        }
        c.loading = false;
        render();
      },
    }, c.loading ? "正在检查…" : "开始纠错"),
    el("p", { class: "muted" }, "纠错针对语法和用词；发音评分需要对照文本，请在结果下方点「朗读订正版本并评分」进行评分。")
  );
  if (c.result) box.append(correctionResult(c));
  return box;
}

function correctionResult(c) {
  const r = c.result;
  const parts = segmentTranscript(c.analyzed, r.issues);
  const out = el("div", {}, el("h3", {}, "识别结果"),
    el("p", { class: "transcript" }, parts.map((p) => (p.issue == null ? p.text : el("mark", { title: `第 ${p.issue + 1} 处错误` }, p.text)))));
  if (r.level) out.append(el("p", { class: "muted" }, `这句话的估计水平：${r.level}（仅凭单句粗略估计）。`));

  if (!r.issues.length) {
    out.append(el("div", { class: "notice ok-note" }, "没有明显错误，很棒！"));
  } else {
    out.append(el("h3", {}, `共 ${r.issues.length} 处需要改进`));
    r.issues.forEach((it, i) => out.append(
      el("div", { class: "card issue" },
        el("div", { class: "label" }, `${i + 1}. ${ISSUE_LABELS[it.type] || ISSUE_LABELS.other}`),
        el("div", {}, el("span", { class: "w bad" }, it.original), " → ", el("span", { class: "w ok" }, it.fix)),
        it.explanation ? el("p", { class: "muted" }, it.explanation) : null)
    ));
  }
  out.append(
    el("div", { class: "card" }, el("div", { class: "label" }, "订正版本"), el("div", {}, r.corrected),
      r.correctedPinyin ? el("div", { class: "muted" }, r.correctedPinyin) : null),
    r.polished !== r.corrected ? el("div", { class: "card" }, el("div", { class: "label" }, "高阶版本"), el("div", {}, r.polished),
      r.polishedPinyin ? el("div", { class: "muted" }, r.polishedPinyin) : null) : null,
    el("div", { class: "row" },
      el("button", { class: "btn secondary", type: "button",
        onclick: () => speak(r.corrected, r.language || lang(), "corrected") },
        state.speaking === "corrected" ? "⏹ 停止朗读" : "🔊 朗读订正版本"),
      r.polished !== r.corrected
        ? el("button", { class: "btn secondary", type: "button",
            onclick: () => speak(r.polished, r.language || lang(), "polished") },
            state.speaking === "polished" ? "⏹ 停止朗读" : "🔊 朗读高阶版本")
        : null
    )
  );
  if (r.targetWords.length) {
    out.append(el("h3", {}, "目标词汇"),
      ...r.targetWords.map(targetLine),
      c.added ? el("p", { class: "muted" }, `已加入词卡 ${c.added} 个新词。`) : null);
  }
  out.append(el("div", { class: "row" },
    el("button", { class: "btn", type: "button", onclick: practiceCorrected }, "朗读订正版本并评分"),
    el("button", { class: "btn secondary", type: "button", onclick: () => { c.text = ""; c.result = null; render(); } }, "再纠正一次")));
  return out;
}

// ---- deck

function renderDeck() {
  const filter = state.deckFilter || lang();
  const counts = { en: 0, zh: 0 };
  deck.forEach((c) => counts[cardLanguage(c)]++);
  const shown = deck.filter((c) => cardLanguage(c) === filter);
  const due = dueCards(shown);
  const tabs = el("div", { class: "row", role: "group", "aria-label": "词卡分类" },
    ...[["en", "English"], ["zh", "中文"]].map(([k, name]) =>
      el("button", {
        class: `btn ${filter === k ? "" : "secondary"}`, type: "button", "aria-pressed": String(filter === k),
        onclick: () => { state.deckFilter = k; state.review.revealed = false; render(); },
      }, `${name} (${counts[k]})`)));
  const box = el("section", {}, el("h2", {}, "词卡"), tabs,
    el("p", { class: "muted" }, `此分类共 ${shown.length} 个词，今日待复习 ${due.length} 个。`));
  if (!due.length) {
    box.append(el("div", { class: "card" }, shown.length ? "今天没有待复习的词卡，明天再来。" : "此分类还没有词，练习中的目标词汇会自动加入这里。"));
  } else {
    const card = due[0];
    const rate = (q) => () => {
      const i = deck.findIndex((c) => c.word === card.word);
      deck[i] = reviewCard(card, q);
      saveDeck();
      state.review.revealed = false;
      render();
    };
    box.append(
      el("div", { class: "card" },
        el("div", { class: "score", style: "font-size:32px", lang: filter === "zh" ? "zh-CN" : "en" }, card.word),
        state.review.revealed
          ? el("div", {}, card.pinyin ? el("p", {}, card.pinyin) : null, el("p", {}, card.meaning || "（无释义）"), card.example ? el("p", { class: "muted" }, `“${card.example}”`) : null)
          : el("p", { class: "muted" }, "先大声读出这个词，再点击查看释义。")),
      state.review.revealed
        ? el("div", { class: "row" },
            el("button", { class: "btn secondary", type: "button", onclick: rate(1) }, "忘了"),
            el("button", { class: "btn secondary", type: "button", onclick: rate(3) }, "困难"),
            el("button", { class: "btn", type: "button", onclick: rate(4) }, "不错"),
            el("button", { class: "btn", type: "button", onclick: rate(5) }, "容易"))
        : el("button", { class: "btn block", type: "button", onclick: () => { state.review.revealed = true; render(); } }, "显示释义")
    );
  }
  if (shown.length) {
    box.append(el("details", {}, el("summary", {}, "全部词汇"),
      ...shown.map((c) => el("div", { class: "target" }, el("b", { lang: filter === "zh" ? "zh-CN" : "en" }, c.word), c.pinyin ? ` (${c.pinyin})` : "", c.meaning ? ` — ${c.meaning}` : "",
        el("div", { class: "muted" }, `下次复习：${c.due}`)))));
  }
  return box;
}

// ---- settings

function renderSettings() {
  const draft = { ...settings };
  const field = (key, label, attrs = {}) => {
    const input = el("input", { id: `f-${key}`, ...attrs });
    input.value = draft[key] ?? "";
    input.addEventListener("input", () => { draft[key] = input.value.trim(); });
    return [el("label", { for: `f-${key}` }, label), input];
  };
  const select = (key, label, options) => {
    const s = el("select", { id: `f-${key}` }, options.map(([v, t]) => el("option", { value: v }, t)));
    s.value = draft[key];
    s.addEventListener("change", () => { draft[key] = s.value; });
    return [el("label", { for: `f-${key}` }, label), s];
  };
  const models = el("datalist", { id: "models" });
  const status = el("p", { class: "muted", role: "status" });

  const save = () => {
    settings = { ...DEFAULTS, ...draft };
    const ok = saveSettings();
    state.message = ok ? { kind: "notice", text: "已保存。" } : { kind: "error", text: "保存失败（浏览器存储被禁用）。" };
    if (ok && !needsKey()) {
      state.tab = "practice";
      state.message = { kind: "notice", text: "已保存，可以开始练习了。" };
    }
    render();
  };

  return el("section", {},
    messageBox(),
    el("h2", {}, "设置"),
    el("p", { class: "muted" }, "API Key 和词卡只保存在当前浏览器中，不会上传到任何 CorrectMe 服务器（本项目没有服务器）。语音和文本会发送给你所选的 AI 服务。"),
    ...field("baseUrl", "AI 服务地址 (Base URL)", { type: "url", inputmode: "url", autocomplete: "off" }),
    ...field("apiKey", "API Key", { type: "password", autocomplete: "off" }),
    ...field("model", "对话模型", { list: "models", autocomplete: "off", autocapitalize: "off" }),
    models,
    el("div", { class: "row" },
      el("button", { class: "btn secondary", type: "button", onclick: async () => {
        status.textContent = "正在获取模型列表…";
        try {
          const json = await apiFetch("/models", {}, { ...settings, baseUrl: draft.baseUrl, apiKey: draft.apiKey });
          const ids = (json.data || []).map((m) => m.id).sort();
          models.replaceChildren(...ids.map((id) => el("option", { value: id })));
          status.textContent = `共 ${ids.length} 个可用模型。点「对话模型」输入框选择（请避开 whisper、guard、tts 类模型）。`;
        } catch (err) { status.textContent = err.message; }
      } }, "获取模型列表")),
    status,
    ...select("engine", "语音识别引擎", [
      ["whisper", "云端转写（推荐，国内直连，无需 Google 服务）"],
      ["browser", "浏览器内置（需访问 Google 服务，国内通常不可用）"],
      ["auto", "自动（优先浏览器，不支持时用云端）"],
    ]),
    ...field("sttModel", "语音转写模型", { autocomplete: "off", autocapitalize: "off" }),
    ...select("language", "练习的语言", Object.entries(LANGUAGES)),
    ...select("level", "英文回复难度", Object.keys(LEVELS).map((k) => [k, k])),
    ...select("levelZh", "中文回复难度 (HSK)", Object.keys(LEVELS_ZH).map((k) => [k, k])),
    ...field("nativeLanguage", "释义与纠错说明语言", { autocomplete: "off" }),
    el("div", { class: "row" },
      el("button", { class: "btn", type: "button", onclick: save }, "保存"),
      el("button", { class: "btn secondary", type: "button", onclick: () => {
        settings = { ...settings, apiKey: "" };
        saveSettings();
        state.message = { kind: "notice", text: "已从当前浏览器清除 API Key。" };
        render();
      } }, "清除 Key")),
    el("p", { class: "muted" }, "可在 cloud.siliconflow.cn 免费申请 Key（需实名认证），请勿泄露给他人。")
  );
}

// ------------------------------------------------------------------ boot

document.getElementById("lang-btn").addEventListener("click", () => {
  if (state.recording) return;
  stopSpeakingQuietly();
  settings = { ...settings, language: lang() === "zh" ? "en" : "zh" };
  saveSettings();
  Object.assign(state, { deckFilter: lang(), step: "partner", partnerText: "", reply: null, result: null, history: [], message: null });
  state.correct = { ...state.correct, text: "", result: null };
  render();
});
document.querySelectorAll(".tab").forEach((b) => b.addEventListener("click", () => go(b.dataset.tab)));
if (needsKey()) state.tab = "settings";
render();

if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")) {
  navigator.serviceWorker.register("sw.js").catch(() => { /* offline shell is optional */ });
}
