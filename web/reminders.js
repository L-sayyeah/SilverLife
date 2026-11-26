/* global document, window, localStorage, history, location, navigator, Notification, URLSearchParams, atob, crypto, setInterval */
(() => {
  const $ = (id) => document.getElementById(id);
  let host,
    config,
    cursor,
    items = [],
    refreshing = false;
  const deviceKey = "silverlife.pushDevice";
  function node(tag, text) {
    const n = document.createElement(tag);
    if (text !== undefined) n.textContent = text;
    return n;
  }
  function button(text, fn) {
    const b = node("button", text);
    b.type = "button";
    b.addEventListener("click", () => {
      b.disabled = true;
      void Promise.resolve()
        .then(fn)
        .catch(host.error)
        .finally(() => (b.disabled = false));
    });
    return b;
  }
  function localDevice() {
    try {
      return localStorage.getItem(deviceKey);
    } catch {
      return null;
    }
  }
  async function openNotification(id, deviceId) {
    const n = await host.api(`/api/notifications/${encodeURIComponent(id)}`);
    if (deviceId)
      await host.api(`/api/notifications/${encodeURIComponent(id)}/clicked`, "POST", { deviceId });
    else await host.api(`/api/notifications/${encodeURIComponent(id)}/read`, "POST", {});
    $("reminders-dialog").close();
    await window.SilverLifeAgenda.openEvent(
      n.eventId,
      n.status === "cancelled" ? undefined : n.date,
    );
    await refresh();
  }
  async function refresh(more = false) {
    if (!host.storage() || refreshing) return;
    refreshing = true;
    try {
      const data = await host.api(
        `/api/notifications${more && cursor ? "?cursor=" + encodeURIComponent(cursor) : ""}`,
      );
      config = await host.api("/api/reminders/status");
      items = more ? [...items, ...data.items] : data.items;
      cursor = data.nextCursor;
      $("reminder-badge").hidden = !data.unread;
      $("reminder-badge").textContent = data.unread ? `（${data.unread}）` : "";
      $("reminder-worker-status").textContent = config.workerRunning
        ? "后台提醒服务运行中。到期后会生成站内通知。"
        : "后台提醒服务未运行或暂时失联；请启动提醒 Worker，运行期间才能按时处理。";
      const supported =
        window.isSecureContext &&
        "serviceWorker" in navigator &&
        "PushManager" in window &&
        "Notification" in window;
      const enabled = config.devices.some((d) => d.id === localDevice() && d.active);
      $("push-status").textContent = !supported
        ? "当前浏览器不支持后台推送，仍可查看站内提醒。"
        : !config.pushPublicKey
          ? "浏览器推送尚未配置，站内提醒可用。"
          : Notification.permission === "denied"
            ? "通知权限已被拒绝；可在浏览器网站设置中调整。"
            : enabled
              ? "本设备已绑定推送；发送受理不代表设备已显示。"
              : "本设备尚未开启浏览器提醒。";
      $("enable-push").disabled =
        !supported || !config.pushPublicKey || Notification.permission === "denied" || enabled;
      $("disable-push").hidden = !enabled;
      const list = $("reminder-list");
      list.replaceChildren();
      if (!items.length) list.append(node("p", "暂时没有到期通知。"));
      for (const n of items) {
        const row = node("article");
        row.className = "agenda-card";
        row.dataset.notificationId = n.id;
        const status = {
          unread: "未读",
          read: "已读",
          missed: "已错过（不再推送）",
          cancelled: "原计划已变更，旧提醒已取消",
        }[n.status];
        row.append(
          node("h3", n.title),
          node("p", `${n.date} ${n.time ?? ""} · ${status}`),
          node(
            "small",
            n.pushAccepted
              ? "推送服务已受理，设备显示状态未知。"
              : n.pushUnknown
                ? "推送结果未知，站内通知已保留。"
                : n.pushFailed
                  ? "推送未成功，站内通知已保留。"
                  : "站内通知已生成。",
          ),
        );
        const actions = node("div");
        actions.className = "agenda-card-actions";
        actions.append(button("查看计划", () => openNotification(n.id)));
        if (n.status !== "cancelled")
          actions.append(
            button("标为已读", async () => {
              await host.api(`/api/notifications/${n.id}/read`, "POST", {});
              await refresh();
            }),
            button("10分钟后再提醒", async () => {
              await host.api(`/api/notifications/${n.id}/snooze`, "POST", {
                minutes: 10,
                requestId: crypto.randomUUID(),
              });
              host.notice("已安排10分钟后再提醒。");
              await refresh();
            }),
          );
        row.append(actions);
        list.append(row);
      }
      $("reminders-more").hidden = !cursor;
      const devices = $("push-devices");
      devices.replaceChildren();
      for (const d of config.devices) {
        const row = node("div", `${d.label} · ${d.active ? "已绑定" : "已失效"} `);
        row.className = "agenda-list-item";
        row.append(
          button("解绑", async () => {
            await host.api(`/api/push/subscriptions/${d.id}`, "DELETE", {});
            await refresh();
          }),
        );
        devices.append(row);
      }
    } finally {
      refreshing = false;
    }
  }
  async function enable() {
    // Permission is requested only from the user's button click.
    if ((await Notification.requestPermission()) !== "granted") {
      await refresh();
      return;
    }
    const registration = await navigator.serviceWorker.register("/push-sw.js", { scope: "/" });
    await navigator.serviceWorker.ready;
    let sub = await registration.pushManager.getSubscription();
    if (!sub) {
      const base64 = config.pushPublicKey.replace(/-/g, "+").replace(/_/g, "/");
      const key = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      sub = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: key,
      });
    }
    const result = await host.api("/api/push/subscriptions", "POST", {
      subscription: sub.toJSON(),
      label: "我的浏览器",
    });
    try {
      localStorage.setItem(deviceKey, result.id);
    } catch {
      /* Optional browser storage. */
    }
    await refresh();
  }
  function setup(options) {
    host = options;
    $("open-reminders").addEventListener("click", () => {
      $("reminders-dialog").showModal();
      void refresh().catch(host.error);
    });
    $("refresh-reminders").addEventListener("click", () => void refresh().catch(host.error));
    $("reminders-more").addEventListener("click", () => void refresh(true).catch(host.error));
    $("enable-push").addEventListener("click", () => {
      $("enable-push").disabled = true;
      void enable()
        .catch(host.error)
        .finally(() => void refresh().catch(host.error));
    });
    $("disable-push").addEventListener(
      "click",
      () =>
        void (async () => {
          const id = localDevice();
          if (id) await host.api(`/api/push/subscriptions/${id}`, "DELETE", {});
          const registration = await navigator.serviceWorker.getRegistration("/");
          await (await registration?.pushManager.getSubscription())?.unsubscribe();
          try {
            localStorage.removeItem(deviceKey);
          } catch {
            /* Optional. */
          }
          await refresh();
        })().catch(host.error),
    );
    window.addEventListener("focus", () => void refresh().catch(() => {}));
    navigator.serviceWorker?.addEventListener("message", (event) => {
      if (event.data?.type === "reminder") void refresh().catch(() => {});
      if (event.data?.type === "open-reminder" && /^[A-Za-z0-9_-]{1,128}$/.test(event.data.id))
        void openNotification(event.data.id, event.data.deviceId).catch(host.error);
    });
  }
  async function start() {
    if (!host.storage()) return;
    await refresh();
    setInterval(() => {
      if (!document.hidden) void refresh().catch(() => {});
    }, 30000);
    const fragment = new URLSearchParams(location.hash.slice(1)),
      id = fragment.get("notification");
    if (id && /^[A-Za-z0-9_-]{1,128}$/.test(id)) {
      history.replaceState(null, "", location.pathname);
      await openNotification(id, fragment.get("device") ?? undefined);
    }
  }
  window.SilverLifeReminders = { setup, start, refresh };
})();
