/**
 * 浏览器精听助手弹窗逻辑
 * - 通过 activeTab 获取当前标签页 URL，并在 B 站分 P / YouTube 站内切视频时自动刷新
 * - 首次使用自动做环境检测；通过后日常直接展示主操作界面
 * - 任务交由后台独立本地进程执行，关闭弹窗或切换标签页后重新打开自动恢复进度
 */

const ACTIVE_STATES = new Set(["queued", "probing", "downloading", "converting", "transcribing"]);

const state = {
  tabId: null,
  currentUrl: "",
  currentTabTitle: "",
  probedVideo: null,
  existingAudioPath: null,
  existingSrtPath: null,
  config: null,
  currentTask: null,
  pollTimer: null,
  urlWatchTimer: null,
  probeSeq: 0,
};

const $ = (id) => document.getElementById(id);

function nativeRequest(payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: "NATIVE_REQUEST", payload }, (resp) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message || "扩展后台通信失败" });
        return;
      }
      resolve(resp || { ok: false, error: "未收到本地程序响应" });
    });
  });
}

function formatDuration(sec) {
  if (typeof sec !== "number" || !Number.isFinite(sec) || sec <= 0) return "";
  const total = Math.round(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function showHostError(msg) {
  const el = $("host-error-banner");
  if (!msg) {
    el.classList.add("hidden");
    el.textContent = "";
    return;
  }
  el.textContent = msg;
  el.classList.remove("hidden");
}

function setActionButtonsEnabled(enabled) {
  $("btn-audio-only").disabled = !enabled;
  $("btn-audio-srt").disabled = !enabled;
}

function renderConfigToUI(cfg) {
  if (!cfg) return;
  state.config = cfg;
  const outDir = cfg.output_dir || "D:\\精听材料";
  $("output-dir-display").textContent = outDir;
  $("output-dir-display").title = outDir;

  $("input-output-dir").value = outDir;
  $("select-proxy-mode").value = cfg.proxy_mode || "system";
  $("input-proxy-url").value = cfg.proxy_url || "";
  $("select-whisper-device").value = cfg.whisper_device || "auto";
  $("input-cookies-file").value = cfg.cookies_file || "";
  $("custom-proxy-field").classList.toggle("hidden", $("select-proxy-mode").value !== "custom");
}

function renderEnvSummary(env) {
  const list = $("env-list");
  list.innerHTML = "";
  const badge = $("env-badge");
  const closeBtn = $("btn-close-env");

  if (!env || !Array.isArray(env.items)) {
    badge.className = "pill pill-error";
    badge.textContent = "检测失败";
    closeBtn.classList.add("hidden");
    return;
  }

  for (const item of env.items) {
    const li = document.createElement("li");
    li.className = "env-item";
    const dot = document.createElement("span");
    dot.className = `env-dot ${item.ok ? "ok" : "fail"}`;
    const body = document.createElement("div");
    const name = document.createElement("div");
    name.className = "env-name";
    name.textContent = item.name;
    const msg = document.createElement("div");
    msg.className = "env-msg";
    msg.textContent = item.message;
    body.appendChild(name);
    body.appendChild(msg);
    li.appendChild(dot);
    li.appendChild(body);
    list.appendChild(li);
  }

  if (env.ok) {
    badge.className = "pill pill-success";
    badge.textContent = "全部就绪";
    closeBtn.classList.remove("hidden");
  } else {
    badge.className = "pill pill-error";
    badge.textContent = "存在缺失项";
    closeBtn.classList.add("hidden");
  }
}

async function runEnvCheckUI(autoShow) {
  if (autoShow) {
    $("env-panel").classList.remove("hidden");
    $("main-view").classList.add("hidden");
    $("settings-view").classList.add("hidden");
  }
  $("env-badge").className = "pill pill-info";
  $("env-badge").textContent = "检测中...";
  $("env-list").innerHTML = "";
  $("btn-close-env").classList.add("hidden");

  const resp = await nativeRequest({ action: "env_check" });
  if (!resp.ok) {
    showHostError(resp.error || "环境检测失败");
    return false;
  }
  showHostError("");
  if (resp.config) renderConfigToUI(resp.config);
  renderEnvSummary(resp.env);
  return Boolean(resp.env && resp.env.ok);
}

function renderVideoInfo({ valid, platform, title, partText, duration, subnote, existingAudio }) {
  const pPill = $("platform-pill");
  const partPill = $("part-pill");
  const durPill = $("duration-pill");
  const titleEl = $("video-title");
  const subEl = $("video-subnote");
  const existTip = $("existing-audio-tip");

  if (!valid) {
    pPill.className = "pill pill-muted";
    pPill.textContent = "未检测到视频";
    partPill.classList.add("hidden");
    durPill.classList.add("hidden");
    titleEl.textContent = title || "请先打开 B 站或 YouTube 单个视频页面";
    if (subnote) {
      subEl.textContent = subnote;
      subEl.classList.remove("hidden");
    } else {
      subEl.classList.add("hidden");
    }
    existTip.classList.add("hidden");
    setActionButtonsEnabled(false);
    return;
  }

  pPill.className = "pill pill-accent";
  pPill.textContent = platform === "bilibili" ? "B 站" : "YouTube";

  if (partText) {
    partPill.textContent = partText;
    partPill.classList.remove("hidden");
  } else {
    partPill.classList.add("hidden");
  }

  const durStr = formatDuration(duration);
  if (durStr) {
    durPill.textContent = durStr;
    durPill.classList.remove("hidden");
  } else {
    durPill.classList.add("hidden");
  }

  titleEl.textContent = title || "当前视频";
  if (subnote) {
    subEl.textContent = subnote;
    subEl.classList.remove("hidden");
  } else {
    subEl.classList.add("hidden");
  }

  if (existingAudio) {
    existTip.classList.remove("hidden");
    $("btn-audio-srt-title").textContent = "补做英文字幕（复用已有音频）";
    $("btn-audio-srt-sub").textContent = "跳过重复下载，直接生成同名英文 SRT";
  } else {
    existTip.classList.add("hidden");
    $("btn-audio-srt-title").textContent = "下载音频并生成英文字幕";
    $("btn-audio-srt-sub").textContent = "同名 M4A + 英文 SRT";
  }

  const busy = state.currentTask && ACTIVE_STATES.has(state.currentTask.status);
  setActionButtonsEnabled(!busy);
}

function renderTask(task) {
  state.currentTask = task || null;
  const card = $("task-card");
  if (!task) {
    card.classList.add("hidden");
    return;
  }
  card.classList.remove("hidden");

  const status = task.status || "queued";
  const isActive = ACTIVE_STATES.has(status);
  const pill = $("task-stage-pill");
  pill.textContent = task.stage_label || status;

  if (isActive) {
    pill.className = "pill pill-info";
  } else if (status === "completed") {
    pill.className = "pill pill-success";
  } else if (status === "cancelled") {
    pill.className = "pill pill-warn";
  } else {
    pill.className = "pill pill-error";
  }

  const partTag = task.platform === "bilibili" && task.page > 1 ? ` [P${task.page}]` : "";
  $("task-title").textContent = `${task.title || task.video_id || "当前任务"}${partTag}`;

  const pct = typeof task.progress === "number" ? Math.max(0, Math.min(100, task.progress)) : 0;
  $("task-progress-bar").style.width = `${status === "completed" ? 100 : pct}%`;
  $("task-detail").textContent = task.detail || "";

  // 字幕来源说明
  const srcEl = $("task-source");
  if (task.subtitle_source) {
    srcEl.textContent = `字幕来源：${task.subtitle_source}`;
    srcEl.classList.remove("hidden");
  } else {
    srcEl.classList.add("hidden");
  }

  // 输出文件列表
  const filesEl = $("task-files");
  const lines = [];
  if (task.audio_path) lines.push(`音频：${task.audio_path}`);
  if (task.srt_path) lines.push(`字幕：${task.srt_path}`);
  if (lines.length > 0) {
    filesEl.textContent = lines.join("\n");
    filesEl.classList.remove("hidden");
  } else {
    filesEl.classList.add("hidden");
  }

  // 待校对条目提示（不污染 SRT 正文）
  const reviewEl = $("task-review-box");
  if (Array.isArray(task.review_items) && task.review_items.length > 0) {
    const summary = task.review_items
      .slice(0, 4)
      .map((it) => `第 ${it.index} 句（${it.start}）`)
      .join("、");
    const more = task.review_items.length > 4 ? ` 等共 ${task.review_items.length} 处` : "";
    reviewEl.textContent = `待校对提示：${summary}${more} 在原字幕中为多句合段且无法高精度拆句，已保留完整原段（未在 SRT 正文插入脏标记）。`;
    reviewEl.classList.remove("hidden");
  } else {
    reviewEl.classList.add("hidden");
  }

  // 错误提示
  const errEl = $("task-error-box");
  if (task.error) {
    errEl.textContent = task.error;
    errEl.classList.remove("hidden");
  } else {
    errEl.classList.add("hidden");
  }

  // 动作按钮显隐
  $("btn-cancel-task").classList.toggle("hidden", !isActive);
  $("btn-open-folder").classList.toggle("hidden", !(task.audio_path || task.srt_path));
  $("btn-add-srt").classList.toggle(
    "hidden",
    !(status === "completed" && task.audio_path && !task.srt_path)
  );
  $("btn-retry-srt").classList.toggle(
    "hidden",
    !(status !== "completed" && !isActive && task.can_retry_subtitle && task.audio_path)
  );
  $("btn-retry-task").classList.toggle(
    "hidden",
    !(status === "failed" || status === "cancelled")
  );

  // 更新主操作按钮可用性
  if (state.probedVideo) {
    setActionButtonsEnabled(!isActive);
  }
}

async function queryCurrentTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs && tabs.length > 0 ? tabs[0] : null;
}

async function refreshCurrentTabVideo(forceFullProbe = true) {
  const tab = await queryCurrentTab();
  if (!tab || !tab.url) {
    state.probedVideo = null;
    renderVideoInfo({
      valid: false,
      title: "未能读取当前标签页地址",
      subnote: "请在 B 站或 YouTube 单个视频页面点击扩展图标。",
    });
    return;
  }

  state.tabId = tab.id;
  state.currentUrl = tab.url;
  state.currentTabTitle = (tab.title || "").replace(/ - YouTube$|_哔哩哔哩_bilibili$/i, "").trim();

  const seq = ++state.probeSeq;
  $("probe-state").textContent = "校验链接...";

  // 第一步：极速 URL 校验与本地已有文件查询（秒显，不卡顿）
  const fastResp = await nativeRequest({
    action: "probe_video",
    url: tab.url,
    fast_only: true,
  });
  if (seq !== state.probeSeq) return;

  if (!fastResp.ok) {
    $("probe-state").textContent = "";
    state.probedVideo = null;
    if (fastResp.hostUnavailable) {
      showHostError(fastResp.error);
      renderVideoInfo({ valid: false, title: "本地程序未连接", subnote: fastResp.error });
    } else {
      showHostError("");
      renderVideoInfo({
        valid: false,
        title: "当前页面不是支持的单个点播视频",
        subnote: fastResp.error || "请打开 B 站或 YouTube 单个视频页面。",
      });
    }
    return;
  }

  showHostError("");
  const v = fastResp.video;
  state.probedVideo = { ...v, title: state.currentTabTitle };
  state.existingAudioPath = fastResp.existing_audio_path || null;
  state.existingSrtPath = fastResp.existing_srt_path || null;

  const partText = v.platform === "bilibili" ? `P${v.page || 1}` : "";
  const playlistNote = v.had_playlist_param ? "已自动忽略播放列表参数，仅处理当前单条视频。" : "";

  renderVideoInfo({
    valid: true,
    platform: v.platform,
    title: state.currentTabTitle || v.video_id,
    partText,
    duration: null,
    subnote: playlistNote,
    existingAudio: Boolean(state.existingAudioPath),
  });

  if (fastResp.active_task) {
    renderTask(fastResp.active_task);
  } else if (fastResp.latest_task) {
    renderTask(fastResp.latest_task);
  }

  if (!forceFullProbe) {
    $("probe-state").textContent = "";
    return;
  }

  // 第二步：后台用 yt-dlp 精确核对标题、分 P 与时长
  $("probe-state").textContent = "核对标题与时长...";
  const fullResp = await nativeRequest({
    action: "probe_video",
    url: tab.url,
    fast_only: false,
  });
  if (seq !== state.probeSeq) return;
  $("probe-state").textContent = "";

  if (fullResp.ok && fullResp.video) {
    const fv = fullResp.video;
    state.probedVideo = fv;
    state.existingAudioPath = fullResp.existing_audio_path || null;
    state.existingSrtPath = fullResp.existing_srt_path || null;

    let subnote = playlistNote;
    if (fv.platform === "bilibili" && fv.part_title && fv.part_title !== `P${fv.page}`) {
      subnote = `当前分 P：P${fv.page} · ${fv.part_title}`;
    }
    if (fv.has_audio_only_stream === false) {
      subnote = "提示：该视频未检测到独立音轨，点击下载时将按规则停止（不回退视频流）。";
    }

    renderVideoInfo({
      valid: true,
      platform: fv.platform,
      title: fv.title || state.currentTabTitle || fv.video_id,
      partText: fv.platform === "bilibili" ? `P${fv.page || 1}` : "",
      duration: fv.duration,
      subnote,
      existingAudio: Boolean(state.existingAudioPath),
    });
  } else if (!fullResp.ok && !fullResp.hostUnavailable) {
    // 核对失败时温和提示（例如需要登录/地区限制/网络超时），仍保留按钮可点重试
    renderVideoInfo({
      valid: true,
      platform: v.platform,
      title: state.currentTabTitle || v.video_id,
      partText,
      duration: null,
      subnote: fullResp.error || "元数据核对失败，可点击刷新或直接尝试下载。",
      existingAudio: Boolean(state.existingAudioPath),
    });
  }
}

async function pollStatus() {
  const req = { action: "get_status" };
  if (state.currentTask && state.currentTask.task_id) {
    req.task_id = state.currentTask.task_id;
  }
  const resp = await nativeRequest(req);
  if (!resp.ok) return;
  if (resp.config) renderConfigToUI(resp.config);
  const targetTask = resp.active_task || resp.task;
  if (targetTask) {
    const prevStatus = state.currentTask ? state.currentTask.status : null;
    renderTask(targetTask);
    if (prevStatus && ACTIVE_STATES.has(prevStatus) && targetTask.status === "completed") {
      // 任务刚完成，刷新当前视频已有音频状态
      refreshCurrentTabVideo(false);
    }
  }
}

async function startModeTask(mode) {
  if (!state.probedVideo) return;
  const forceWhisper = $("chk-force-whisper").checked;
  setActionButtonsEnabled(false);

  const resp = await nativeRequest({
    action: "start_task",
    url: state.currentUrl,
    mode,
    force_whisper: forceWhisper,
    title: state.probedVideo.title || state.currentTabTitle,
    part_title: state.probedVideo.part_title || "",
    duration: state.probedVideo.duration || null,
  });

  if (!resp.ok) {
    if (resp.active_task) renderTask(resp.active_task);
    showHostError(resp.error || "启动任务失败");
    setActionButtonsEnabled(true);
    return;
  }
  showHostError("");
  renderTask(resp.task);
}

function bindEvents() {
  $("btn-refresh").addEventListener("click", () => refreshCurrentTabVideo(true));

  $("btn-settings").addEventListener("click", () => {
    const showing = !$("settings-view").classList.contains("hidden");
    $("settings-view").classList.toggle("hidden", showing);
    $("main-view").classList.toggle("hidden", !showing);
    $("env-panel").classList.add("hidden");
    $("settings-msg").classList.add("hidden");
  });

  $("btn-quick-dir").addEventListener("click", () => {
    $("settings-view").classList.remove("hidden");
    $("main-view").classList.add("hidden");
    $("env-panel").classList.add("hidden");
    $("input-output-dir").focus();
  });

  $("btn-back-main").addEventListener("click", () => {
    $("settings-view").classList.add("hidden");
    $("main-view").classList.remove("hidden");
  });

  $("select-proxy-mode").addEventListener("change", () => {
    $("custom-proxy-field").classList.toggle(
      "hidden",
      $("select-proxy-mode").value !== "custom"
    );
  });

  $("btn-save-settings").addEventListener("click", async () => {
    const msgEl = $("settings-msg");
    msgEl.classList.add("hidden");
    const resp = await nativeRequest({
      action: "save_config",
      config: {
        output_dir: $("input-output-dir").value.trim(),
        proxy_mode: $("select-proxy-mode").value,
        proxy_url: $("input-proxy-url").value.trim(),
        whisper_device: $("select-whisper-device").value,
        cookies_file: $("input-cookies-file").value.trim(),
      },
    });
    if (!resp.ok) {
      msgEl.className = "settings-msg err";
      msgEl.textContent = resp.error || "保存失败";
      msgEl.classList.remove("hidden");
      return;
    }
    renderConfigToUI(resp.config);
    msgEl.className = "settings-msg ok";
    msgEl.textContent = "设置已保存。";
    msgEl.classList.remove("hidden");
    refreshCurrentTabVideo(false);
  });

  $("btn-open-env-check").addEventListener("click", () => runEnvCheckUI(true));
  $("btn-recheck-env").addEventListener("click", () => runEnvCheckUI(true));
  $("btn-close-env").addEventListener("click", () => {
    $("env-panel").classList.add("hidden");
    $("main-view").classList.remove("hidden");
    refreshCurrentTabVideo(true);
  });

  $("btn-audio-only").addEventListener("click", () => startModeTask("audio"));
  $("btn-audio-srt").addEventListener("click", () =>
    startModeTask(state.existingAudioPath ? "srt_only" : "audio_and_srt")
  );

  $("btn-cancel-task").addEventListener("click", async () => {
    if (!state.currentTask) return;
    $("btn-cancel-task").disabled = true;
    const resp = await nativeRequest({
      action: "cancel_task",
      task_id: state.currentTask.task_id,
    });
    $("btn-cancel-task").disabled = false;
    if (resp.task) renderTask(resp.task);
  });

  $("btn-open-folder").addEventListener("click", async () => {
    const target =
      (state.currentTask && (state.currentTask.srt_path || state.currentTask.audio_path)) ||
      (state.config && state.config.output_dir) ||
      "D:\\精听材料";
    await nativeRequest({ action: "open_folder", path: target });
  });

  $("btn-add-srt").addEventListener("click", async () => {
    if (!state.currentTask) return;
    const resp = await nativeRequest({
      action: "retry_task",
      task_id: state.currentTask.task_id,
      srt_only: true,
      force_whisper: $("chk-force-whisper").checked,
    });
    if (resp.ok && resp.task) {
      renderTask(resp.task);
    } else {
      showHostError(resp.error || "启动补做字幕失败");
    }
  });

  $("btn-retry-srt").addEventListener("click", async () => {
    if (!state.currentTask) return;
    const resp = await nativeRequest({
      action: "retry_task",
      task_id: state.currentTask.task_id,
      srt_only: true,
      force_whisper: $("chk-force-whisper").checked,
    });
    if (resp.ok && resp.task) {
      renderTask(resp.task);
    } else {
      showHostError(resp.error || "重试字幕失败");
    }
  });

  $("btn-retry-task").addEventListener("click", async () => {
    if (!state.currentTask) return;
    const resp = await nativeRequest({
      action: "retry_task",
      task_id: state.currentTask.task_id,
      srt_only: false,
      force_whisper: $("chk-force-whisper").checked,
    });
    if (resp.ok && resp.task) {
      renderTask(resp.task);
    } else {
      showHostError(resp.error || "重试任务失败");
    }
  });

  // 监听同一标签页的 URL 变化（覆盖 B 站切分 P、YouTube 站内切换视频）
  if (chrome.tabs && chrome.tabs.onUpdated) {
    chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
      if (tabId === state.tabId && changeInfo.url && changeInfo.url !== state.currentUrl) {
        refreshCurrentTabVideo(true);
      }
    });
  }
}

async function init() {
  bindEvents();

  const statusResp = await nativeRequest({ action: "get_status" });
  if (!statusResp.ok) {
    showHostError(statusResp.error || "无法连接本地宿主程序");
    renderVideoInfo({
      valid: false,
      title: "本地宿主未就绪",
      subnote: statusResp.error || "请先运行安装脚本注册本地宿主。",
    });
    return;
  }

  showHostError("");
  renderConfigToUI(statusResp.config);

  // 仅首次使用或上次环境未通过时自动运行环境检测
  if (!statusResp.config || !statusResp.config.env_checked_ok) {
    const ok = await runEnvCheckUI(true);
    if (ok) {
      // 环境首次检测通过后仍展示一次结果，用户点“开始使用”进入主界面
    }
  } else {
    $("env-panel").classList.add("hidden");
    $("main-view").classList.remove("hidden");
    if (statusResp.active_task) {
      renderTask(statusResp.active_task);
    } else if (statusResp.task) {
      renderTask(statusResp.task);
    }
    await refreshCurrentTabVideo(true);
  }

  // 定时轮询任务状态 & 兜底检测 SPA 地址栏变化
  state.pollTimer = setInterval(pollStatus, 900);
  state.urlWatchTimer = setInterval(async () => {
    if ($("main-view").classList.contains("hidden")) return;
    const tab = await queryCurrentTab();
    if (tab && tab.url && tab.url !== state.currentUrl) {
      refreshCurrentTabVideo(true);
    }
  }, 1200);
}

window.addEventListener("unload", () => {
  if (state.pollTimer) clearInterval(state.pollTimer);
  if (state.urlWatchTimer) clearInterval(state.urlWatchTimer);
});

init();
