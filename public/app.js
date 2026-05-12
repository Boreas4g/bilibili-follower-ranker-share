const state = {
  rows: [],
  filteredView: "all",
  running: false,
  stopRequested: false,
  currentUser: null
};

const elements = {
  loginPanel: document.querySelector("#loginPanel"),
  summaryAvatar: document.querySelector("#summaryAvatar"),
  summaryName: document.querySelector("#summaryName"),
  summaryMid: document.querySelector("#summaryMid"),
  qrBox: document.querySelector("#qrBox"),
  loginStatus: document.querySelector("#loginStatus"),
  qrLoginButton: document.querySelector("#qrLoginButton"),
  stopButton: document.querySelector("#stopButton"),
  clearSessionButton: document.querySelector("#clearSessionButton"),
  exportButton: document.querySelector("#exportButton"),
  sessionPill: document.querySelector("#sessionPill"),
  targetName: document.querySelector("#targetName"),
  scannedCount: document.querySelector("#scannedCount"),
  matchedCount: document.querySelector("#matchedCount"),
  scanStatus: document.querySelector("#scanStatus"),
  resultsBody: document.querySelector("#resultsBody"),
  tabs: document.querySelectorAll(".tab")
};

let qrPollTimer = null;

function parseMid(input) {
  const text = String(input || "").trim();
  if (/^\d+$/.test(text)) return text;
  const spaceMatch = text.match(/space\.bilibili\.com\/(\d+)/i);
  if (spaceMatch) return spaceMatch[1];
  const queryMatch = text.match(/[?&](?:mid|uid|vmid)=(\d+)/i);
  return queryMatch ? queryMatch[1] : "";
}

function formatNumber(value) {
  const number = Number(value || 0);
  if (number >= 100000000) return `${(number / 100000000).toFixed(2)} 亿`;
  if (number >= 10000) return `${(number / 10000).toFixed(1)} 万`;
  return number.toLocaleString("zh-CN");
}

function setStatus(text) {
  elements.scanStatus.textContent = text;
}

function setRunning(running) {
  state.running = running;
  elements.stopButton.disabled = !running;
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: {
      "content-type": "application/json",
      ...(options.headers || {})
    },
    ...options
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `请求失败：${response.status}`);
  }
  return data;
}

async function refreshSession() {
  const data = await api("/api/session");
  state.currentUser = data.user || null;
  const loggedIn = Boolean(data.user?.mid);
  elements.sessionPill.textContent = loggedIn ? `已登录：${data.user.name || data.user.mid}` : "未登录";
  elements.sessionPill.classList.toggle("ready", loggedIn);
  elements.loginPanel.classList.toggle("logged-in", loggedIn);
  elements.summaryName.textContent = loggedIn ? (data.user.name || `UID ${data.user.mid}`) : "未登录";
  elements.summaryMid.textContent = loggedIn ? `UID ${data.user.mid}` : "请先扫码登录";
  elements.summaryAvatar.src = loggedIn && data.user.face
    ? `/api/image?url=${encodeURIComponent(data.user.face)}`
    : "";
  if (loggedIn) {
    elements.targetName.textContent = data.user.name ? `${data.user.name} (${data.user.mid})` : `UID ${data.user.mid}`;
  }
}

function stopQrPolling() {
  if (qrPollTimer) {
    clearInterval(qrPollTimer);
    qrPollTimer = null;
  }
}

function setLoginStatus(text) {
  elements.loginStatus.textContent = text;
}

async function startQrLogin() {
  stopQrPolling();
  elements.qrLoginButton.disabled = true;
  elements.qrBox.innerHTML = "<span>正在生成...</span>";
  setLoginStatus("正在向 B 站申请登录二维码。");

  try {
    const data = await api("/api/login/qrcode", { method: "POST" });
    elements.qrBox.innerHTML = `<img src="${escapeAttribute(data.image)}" alt="B 站登录二维码">`;
    elements.qrLoginButton.textContent = "重新生成";
    elements.qrLoginButton.disabled = false;
    setLoginStatus("请用 B 站手机端扫码，并在手机上确认登录。");

    qrPollTimer = setInterval(async () => {
      try {
        const result = await api(`/api/login/qrcode/poll?key=${encodeURIComponent(data.key)}`);
        setLoginStatus(result.message || "等待确认");

        if (result.status === "success") {
          stopQrPolling();
          elements.qrBox.innerHTML = "<span>登录成功</span>";
          if (result.user) {
            state.currentUser = result.user;
          }
          await refreshSession();
          startAutoScan();
        }

        if (result.status === "expired") {
          stopQrPolling();
          elements.qrBox.innerHTML = "<span>二维码已过期</span>";
          setLoginStatus("二维码已过期，请重新生成。");
        }
      } catch (error) {
        stopQrPolling();
        setLoginStatus(error.message);
      }
    }, 2000);
  } catch (error) {
    elements.qrBox.innerHTML = "<span>生成失败</span>";
    setLoginStatus(error.message);
    elements.qrLoginButton.disabled = false;
  }
}

function startAutoScan() {
  if (state.running) return;
  setStatus("登录成功，自动扫描前 1000 个粉丝");
  window.setTimeout(() => {
    scan().catch(error => setStatus(error.message));
  }, 400);
}

function mergeStats(followers, stats) {
  const statMap = new Map(stats.filter(item => item.ok).map(item => [String(item.mid), item]));
  return followers.map(follower => {
    const stat = statMap.get(String(follower.mid));
    return {
      ...follower,
      follower: stat ? stat.follower : 0,
      following: stat ? stat.following : 0,
      statOk: Boolean(stat)
    };
  });
}

function addRowsWithStats(candidates, stats, minFans) {
  const known = new Set(state.rows.map(row => String(row.mid)));
  const merged = mergeStats(candidates, stats)
    .filter(item => item.statOk && item.follower >= minFans && !known.has(String(item.mid)));
  state.rows.push(...merged);
  sortRows();
  renderRows();
}

function sortRows() {
  state.rows.sort((a, b) => {
    if (b.follower !== a.follower) return b.follower - a.follower;
    return Number(a.mid) - Number(b.mid);
  });
}

function currentRows() {
  if (state.filteredView === "official") {
    return state.rows.filter(row => row.officialTitle || row.officialType >= 0);
  }
  if (state.filteredView === "million") {
    return state.rows.filter(row => row.follower >= 1000000);
  }
  return state.rows;
}

function renderRows() {
  const rows = currentRows();
  elements.matchedCount.textContent = String(state.rows.length);
  elements.exportButton.disabled = state.rows.length === 0;

  if (!rows.length) {
    elements.resultsBody.innerHTML = '<tr class="empty-row"><td colspan="6">暂无结果</td></tr>';
    return;
  }

  elements.resultsBody.innerHTML = rows.map((row, index) => {
    const official = row.officialTitle || (row.officialType >= 0 ? "已认证" : "");
    const safeName = escapeHtml(row.name || `UID ${row.mid}`);
    const safeSign = escapeHtml(row.sign || "");
    const safeOfficial = escapeHtml(official || "未认证");
    const face = row.faceProxy || (row.face ? `/api/image?url=${encodeURIComponent(row.face)}` : "");

    return `
      <tr>
        <td class="rank">#${index + 1}</td>
        <td>
          <div class="user-cell">
            <img class="avatar" src="${escapeAttribute(face)}" alt="">
            <div>
              <span class="user-name">${safeName}</span>
              <span class="user-sign">${safeSign}</span>
            </div>
          </div>
        </td>
        <td class="number">${formatNumber(row.follower)}</td>
        <td class="number">${formatNumber(row.following)}</td>
        <td><span class="badge ${official ? "" : "none"}">${safeOfficial}</span></td>
        <td><a class="space-link" href="https://space.bilibili.com/${row.mid}" target="_blank" rel="noreferrer">打开</a></td>
      </tr>
    `;
  }).join("");
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function escapeAttribute(value) {
  return escapeHtml(value).replaceAll("`", "&#096;");
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function scan() {
  const pages = 20;
  const pageSize = 50;
  const minFans = 10000;
  const listMode = "followers";
  await refreshSession();
  const mid = state.currentUser?.mid || "";

  if (!mid) {
    setStatus("请先扫码登录");
    return;
  }

  setRunning(true);
  state.stopRequested = false;
  state.rows = [];
  elements.scannedCount.textContent = "0";
  elements.matchedCount.textContent = "0";
  renderRows();

  try {
    setStatus("读取目标");
    const userData = await api("/api/user");
    const user = userData.user;
    elements.targetName.textContent = user.name ? `${user.name} (${formatNumber(user.follower)})` : `UID ${mid}`;

    const seen = new Set();

    for (let page = 1; page <= pages; page += 1) {
      if (state.stopRequested) break;
      setStatus(`读取第 ${page} 页`);

      const listData = await api(`/api/${listMode}?page=${page}&pageSize=${pageSize}`);
      const followers = listData.list.filter(item => item.mid && !seen.has(item.mid));
      followers.forEach(item => seen.add(item.mid));

      if (!followers.length) {
        setStatus(`第 ${page} 页没有更多数据`);
        break;
      }

      elements.scannedCount.textContent = String(seen.size);
      setStatus(`统计第 ${page} 页，返回 ${followers.length} 个`);
      const statsData = await api("/api/stats", {
        method: "POST",
        body: JSON.stringify({ mids: followers.map(item => item.mid) })
      });

      addRowsWithStats(followers, statsData.results, minFans);

      await sleep(1600);
    }

    setStatus(state.stopRequested ? "已停止" : "完成");
  } catch (error) {
    setStatus(error.message);
  } finally {
    setRunning(false);
  }
}

function exportCsv() {
  const rows = currentRows();
  const header = ["rank", "mid", "name", "fans", "following", "official", "space"];
  const lines = rows.map((row, index) => [
    index + 1,
    row.mid,
    row.name,
    row.follower,
    row.following,
    row.officialTitle || "",
    `https://space.bilibili.com/${row.mid}`
  ].map(csvCell).join(","));

  const blob = new Blob([[header.join(","), ...lines].join("\n")], {
    type: "text/csv;charset=utf-8"
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `bilibili-followers-${Date.now()}.csv`;
  link.click();
  URL.revokeObjectURL(url);
}

function csvCell(value) {
  const text = String(value ?? "");
  return `"${text.replaceAll('"', '""')}"`;
}

elements.qrLoginButton.addEventListener("click", startQrLogin);
elements.qrBox.addEventListener("click", () => {
  if (!state.currentUser?.mid) {
    startQrLogin();
  }
});

elements.clearSessionButton.addEventListener("click", async () => {
  try {
    stopQrPolling();
    await api("/api/session", { method: "DELETE" });
    await refreshSession();
    elements.qrBox.innerHTML = "<span>点击生成二维码</span>";
    elements.qrLoginButton.textContent = "扫码登录";
    elements.targetName.textContent = "-";
    setStatus("登录态已清除");
    setLoginStatus("登录态只保存在本机 Node 进程内存中，重启服务会清空。");
  } catch (error) {
    setStatus(error.message);
  }
});

elements.stopButton.addEventListener("click", () => {
  state.stopRequested = true;
  setStatus("正在停止");
});
elements.exportButton.addEventListener("click", exportCsv);

elements.tabs.forEach(tab => {
  tab.addEventListener("click", () => {
    elements.tabs.forEach(item => item.classList.remove("active"));
    tab.classList.add("active");
    state.filteredView = tab.dataset.view;
    renderRows();
  });
});

refreshSession().catch(error => setStatus(error.message));
