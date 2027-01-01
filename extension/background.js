/**
 * 浏览器精听助手 MV3 Service Worker
 * 负责与 Windows 本地 Native Messaging 宿主通信及更新工具栏徽标状态。
 */

const HOST_NAME = "com.listeninghelper.host";

/**
 * 向本地 Native Messaging 宿主发送单次结构化请求。
 * @param {Record<string, unknown>} payload
 * @returns {Promise<Record<string, unknown>>}
 */
function callNativeHost(payload) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendNativeMessage(HOST_NAME, payload, (response) => {
        if (chrome.runtime.lastError) {
          const raw = chrome.runtime.lastError.message || "无法连接本地程序";
          resolve({
            ok: false,
            hostUnavailable: true,
            error: `无法连接本地程序（${raw}）。请先运行 D:\\ListeningHelper\\scripts\\install_hosts.ps1 完成注册，再重试。`,
          });
          return;
        }
        resolve(response || { ok: false, error: "本地程序未返回有效响应。" });
      });
    } catch (err) {
      resolve({
        ok: false,
        hostUnavailable: true,
        error: `调用本地程序失败：${err && err.message ? err.message : String(err)}`,
      });
    }
  });
}

/**
 * 根据任务状态更新工具栏图标徽标，关闭弹窗后也能直观感知进度。
 * @param {Record<string, any> | null} task
 */
function updateBadgeFromTask(task) {
  if (!task || !task.status) {
    chrome.action.setBadgeText({ text: "" });
    return;
  }
  const active = ["queued", "probing", "downloading", "converting", "transcribing"];
  if (active.includes(task.status)) {
    const pct = typeof task.progress === "number" ? Math.max(0, Math.min(99, Math.round(task.progress))) : 0;
    chrome.action.setBadgeBackgroundColor({ color: "#2563EB" });
    chrome.action.setBadgeText({ text: pct > 0 ? `${pct}%` : "..." });
    return;
  }
  if (task.status === "completed") {
    chrome.action.setBadgeBackgroundColor({ color: "#16A34A" });
    chrome.action.setBadgeText({ text: "OK" });
    return;
  }
  if (task.status === "failed") {
    chrome.action.setBadgeBackgroundColor({ color: "#DC2626" });
    chrome.action.setBadgeText({ text: "!" });
    return;
  }
  chrome.action.setBadgeText({ text: "" });
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.type !== "NATIVE_REQUEST") {
    return false;
  }
  callNativeHost(message.payload || {}).then((resp) => {
    if (resp && resp.ok) {
      if (resp.task) {
        updateBadgeFromTask(resp.task);
      } else if (resp.active_task) {
        updateBadgeFromTask(resp.active_task);
      }
    }
    sendResponse(resp);
  });
  return true;
});
