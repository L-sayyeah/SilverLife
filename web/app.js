/* global document, window, fetch, crypto, URL, Blob, TextDecoder, setInterval, clearInterval, setTimeout */
const $ = (id) => document.getElementById(id);
const state = {
  csrf: "",
  ready: false,
  storage: false,
  storageFailed: false,
  timeZone: "Asia/Shanghai",
  sessions: [],
  current: null,
  view: null,
  runs: new Map(),
  backgroundViews: new Map(),
  drafts: new Map(),
  unread: new Set(),
  selectionVersion: 0,
  sessionListVersion: 0,
  readiness: "loading",
  get busy() {
    return this.runs.has(this.current?.id);
  },
  cursor: null,
  messageCursor: null,
  profiles: [],
  profileCursor: null,
  editing: null,
};
const labels = {
  food: "饮食喜好",
  communication: "交流方式",
  lifestyle: "生活习惯",
  accessibility: "使用与出行需求",
  other: "其他",
};
const errors = {
  PREFERENCE_INTENT_REQUIRED: "请明确告诉我需要记住、修改或忘记哪条偏好。",
  PREFERENCE_EVIDENCE_REQUIRED: "偏好内容需要使用你明确说过的话，请重新说明。",
  RECALL_REQUIRES_SAVED_SESSION: "请在保存的会话中查找以前的对话。",
  INVALID_DATE_RANGE: "查询范围最多一年，结束日期不能早于开始日期。",
  HEALTH_TIME_EVIDENCE_REQUIRED: "请保留你实际提供的测量时刻；不知道时刻可以留空。",
  HEALTH_TIMEZONE_EVIDENCE_REQUIRED: "测量默认采用当前时区。若要使用其他时区，请明确说明。",
  HEALTH_UNIT_REQUIRED: "请明确测量单位，例如血压mmHg、血糖mmol/L或mg/dL；不会替你猜测单位。",
  INVALID_HEALTH_READING: "读数格式无效，请核对数值。血压用130/80形式。",
  INVALID_HEALTH_INPUT: "请核对健康记录的读数、单位和日期。",
  HEALTH_TIME_IN_FUTURE: "测量时间在未来，请核对日期和时区；未来安排请使用日历。",
  HEALTH_NOT_FOUND: "健康记录已删除或无法访问。",
  HEALTH_TREND_TOO_LARGE: "记录超过500条，请缩小日期范围后查看。",
  HEALTH_CONTEXT_REQUIRED: "空腹、餐后等测量情境需要你的明确说明。",
  BUSINESS_RESULT_STALE: "这条路线的条件已变更，请使用最新路线卡。",
  BUSINESS_SAVE_TOO_LARGE:
    "内容超过单条备忘录或日程的容量，请缩小保存范围；原消息的完整结果仍可查看。",
  BUSINESS_RESULT_NOT_FOUND: "这条结果不存在或无法访问。",
  INPUT_SELECTION_STALE: "这张信息表或地点选项已经结束，请查看最新结果；需要调整时直接告诉我。",
  AGENDA_REQUIRES_SAVED_SESSION: "请在已保存的会话中添加计划、备忘录或健康记录。",
  DATE_EVIDENCE_REQUIRED: "日期需要保留你的原话。请明确说出日期，例如“下周日”或“2026年11月1日”。",
  DATE_NEEDS_CLARIFICATION: "请明确日期，例如“下周日”或“2026年11月1日”。",
  TIME_NEEDS_CLARIFICATION: "请明确时间，例如“上午九点”或“09:00”。",
  TIME_AMBIGUOUS: "这个当地时刻有两种时区解释，请选择其他明确时刻。",
  TIME_DOES_NOT_EXIST: "这个当地时刻因时区变更不存在，请调整时间。",
  EVENT_TIME_IN_PAST: "计划或开始时间已经过去，请核对日期与时间。",
  REMINDER_TIME_REQUIRED: "设置提醒需要具体时刻，请补充时间，或清空提前提醒分钟数。",
  REMINDER_TIME_IN_PAST: "提醒时刻已经过去，请调整开始时间或提前分钟数。",
  INVALID_REMINDER_OFFSET: "提前提醒的分钟数须为0至10080的整数；留空表示不提醒。",
  REPEAT_END_REQUIRED: "重复计划需要明确的结束日期，最长一年。",
  REPEAT_SCOPE_REQUIRED: "请选择修改整个重复计划，还是仅修改其中一次。",
  REMINDER_CANCELLED: "原计划已变更或取消，请查看最新计划后重新设置。",
  NOTIFICATION_NOT_FOUND: "这条通知不存在或无法访问。",
  PUSH_NOT_CONFIGURED: "浏览器推送尚未配置，仍可查看站内提醒。",
  INVALID_PUSH_SUBSCRIPTION: "无法绑定当前推送订阅，请重新开启浏览器提醒。",
  SNOOZE_LIMIT_REACHED: "这条通知的稍后提醒次数已达上限，请按需调整原计划。",
  INVALID_EVENT_END: "请核对结束日期和时间：结束必须晚于开始。",
  INVALID_DATE: "日期无效，请核对年月日。",
  INVALID_TIME: "时间无效，请核对小时和分钟。",
  INVALID_AGENDA_INPUT: "请核对标题、内容和日期等字段。",
  AGENDA_VERSION_CONFLICT: "这条记录已被修改，请查看最新内容后重新提出操作。",
  ACTION_VERSION_CONFLICT: "卡片已被修改，请刷新状态后重新核对。",
  ACTION_NOT_PENDING: "这项操作已经结束，请刷新状态查看结果。",
  ACTION_EXPIRED: "确认卡已过期，请重新提出操作。",
  ACTION_NOT_FOUND: "确认卡不存在或无法访问。",
  AGENDA_NOT_FOUND: "记录已删除或无法访问。",
  ACTION_RESULT_UNCONFIRMED: "结果尚未确认，请先刷新卡片核查，不要重复添加。",
  SESSION_BUSY: "这段对话正在处理中，请先停止或等待回复。",
  INVALID_IMAGE: "这张图片无法读取，请选择JPG或PNG照片。",
  IMAGE_TOO_LARGE: "图片太大，请截取需要查看的部分后重试。",
  TOO_MANY_IMAGES: "每次最多发送3张图片。",
  IMAGE_NOT_FOUND: "图片已删除或无法访问，请重新发送。",
  IMAGE_ID_CONFLICT: "这张图片已发送，请重新选择图片后发送。",
  IMAGE_SESSION_LIMIT: "临时图片较多，请新建对话或删除不用的临时会话后重试。",
  IMAGE_WORKFLOW_UNSUPPORTED: "请单独发送图片和问题；任务卡的信息请通过原卡片补充。",
  STORAGE_CONSENT_REQUIRED: "请先确认是否保存这段对话。",
  MEMORY_NOT_CONFIGURED: "还没有配置数据库，可以先使用临时聊天。",
  PROFILE_VERSION_CONFLICT: "这条偏好已在其他窗口更新，请重新打开记忆后再修改。",
  APPROVAL_EXPIRED: "这次审批已超时或取消，没有因此执行操作。",
  SESSION_HAS_PENDING_TURN: "这段对话有未结束的请求，请先核查状态。",
  SESSION_HAS_PENDING_WORKFLOW: "任务有尚未确认的步骤，核查结果前不能删除会话。",
  TURN_LEASE_LOST: "本次请求的执行权已失效，请先核查记录，不要重复提交写操作。",
  REQUEST_ID_REUSED_WITH_DIFFERENT_INPUT: "请求标识已被使用，请刷新并核查记录。",
  MEMORY_EXPORT_TOO_LARGE: "已保存的数据超出一次导出的上限，请由应用管理员分批处理。",
  SESSION_NOT_FOUND_OR_FORBIDDEN: "这段对话已不存在或无法访问。",
  UNAUTHORIZED: "页面连接已失效，请刷新后继续。",
  CSRF_REJECTED: "页面连接已失效，请刷新后继续。",
  INVALID_INPUT: "请输入消息，最多支持 16000 个字符。",
  REQUEST_FAILED: "本次请求未完成，请先查看会话记录。如涉及写操作，请核查结果后再决定是否重试。",
};

function notify(message) {
  $("notice-text").textContent = message;
  $("notice").hidden = false;
  const dialog = document.querySelector("dialog[open]");
  if (dialog) {
    dialog.querySelector(".dialog-notice")?.remove();
    const notice = document.createElement("p");
    notice.className = "notice dialog-notice";
    notice.setAttribute("role", "alert");
    notice.textContent = message;
    const heading = dialog.querySelector(".dialog-heading");
    if (heading) heading.after(notice);
    else dialog.prepend(notice);
  }
}
function errorText(error) {
  return errors[error.code] || errors.REQUEST_FAILED;
}
async function api(url, method = "GET", data) {
  const response = await fetch(url, {
    method,
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      ...(state.csrf ? { "X-SilverLife-CSRF": state.csrf } : {}),
    },
    ...(data !== undefined ? { body: JSON.stringify(data) } : {}),
  });
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.error);
    error.code = result.error;
    throw error;
  }
  return result;
}
function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#${name}`);
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.append(use);
  return svg;
}
function action(label, handler, className = "text-button") {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  button.textContent = label;
  button.addEventListener("click", () => {
    void Promise.resolve(handler()).catch((error) => notify(errorText(error)));
  });
  return button;
}
function renderText(parent, text, fold = true) {
  parent.replaceChildren(window.SilverLifePresentation.reply(text, fold));
}
function message(role, text, metadata = {}, target = $("messages")) {
  if (target === $("messages")) $("welcome").hidden = true;
  const row = document.createElement("article");
  row.className = `message ${role}`;
  for (const key of ["id", "turnId", "requestId", "createdAt"])
    if (metadata[key]) row.dataset[key] = metadata[key];
  const avatar = document.createElement("div");
  avatar.className = "message-avatar";
  avatar.append(icon("leaf"));
  const body = document.createElement("div");
  body.className = "message-body";
  const content = document.createElement("div");
  content.className = "message-text";
  renderText(content, text, role === "assistant");
  body.append(content);
  if (role === "user" && metadata.images?.length)
    body.append(
      window.SilverLifeImages.render(metadata.images, metadata.sessionId ?? state.current?.id),
    );
  if (role === "assistant") {
    const artifacts = document.createElement("div");
    artifacts.className = "message-actions";
    artifacts.setAttribute("aria-label", "本条消息的操作卡");
    body.append(artifacts);
  }
  row.append(avatar, body);
  target.append(row);
  return { row, body, content };
}
function actionMount(action) {
  const rows = [...$("messages").querySelectorAll(".message.assistant")];
  let row = rows.find(
    (row) =>
      (action.turnId && row.dataset.turnId === action.turnId) ||
      row.dataset.requestId === action.requestId,
  );
  if (!row) {
    // A saved reply outside the loaded page must wait for its own message.
    if (action.messageId) return null;
    // Calendar edits and interrupted turns can have a card without a model reply.
    row = message("assistant", "请核对这项操作。", action).row;
    row.dataset.actionMessage = "true";
  }
  if (row.dataset.actionMessage) {
    // Reposition standalone operation messages when older dialog is prepended.
    const following = [...$("messages").children].find(
      (item) => item !== row && item.dataset.createdAt > action.createdAt,
    );
    $("messages").insertBefore(row, following ?? null);
  }
  row.dataset.requestId = action.requestId;
  if (action.turnId) row.dataset.turnId = action.turnId;
  return row.querySelector(".message-actions");
}
function scrollBottom() {
  $("conversation").scrollTop = $("conversation").scrollHeight;
}
function updateCurrent() {
  const session = state.current;
  const run = state.runs.get(session?.id);
  $("session-title").textContent = session?.title || "我的生活助手";
  $("session-badge").textContent = session
    ? session.persistent
      ? "已保存"
      : "临时聊天"
    : "未选择对话";
  $("session-badge").classList.toggle("saved", Boolean(session?.persistent));
  $("storage-hint").textContent = session
    ? session.persistent
      ? "对话和发送的图片将保存到数据库"
      : "本次对话不写入数据库"
    : state.storage
      ? "新对话默认不保存；需要保留时点「新建」并勾选保存"
      : "尚未配置数据库，可开启临时聊天";
  $("recall-history").disabled = !session?.persistent || state.busy;
  if (!session?.persistent) $("recall-history").checked = false;
  $("send-button").disabled =
    !state.ready || state.busy || !session || window.SilverLifeImages.isPreparing();
  window.SilverLifeImages.setDisabled(!state.ready);
  if (!session) window.SilverLifeImages.needsSession();
  $("storage-recovery").hidden = !state.storageFailed;
  $("send-button").hidden = Boolean(run);
  $("stop-button").hidden = !run;
  $("stop-button").disabled = !run || run.cancelRequested || run.finishing;
  $("progress").hidden = !run && state.readiness !== "loading";
  $("progress-text").textContent = run?.progress ?? "正在连接服务，请稍候…";
  $("rename-session").disabled = !session || state.busy;
  $("delete-session").disabled = !session || state.busy;
  $("open-memory").disabled = !state.storage;
  $("open-calendar").disabled = !state.storage;
  $("open-notes").disabled = !state.storage;
  $("open-reminders").disabled = !state.storage;
}
function renderSessions() {
  const list = $("session-list");
  list.replaceChildren();
  $("conversation-count").textContent = String(state.sessions.length);
  for (const session of state.sessions) {
    const button = action("", () => selectSession(session), "session-item");
    button.classList.toggle("active", state.current?.id === session.id);
    const title = document.createElement("span");
    title.textContent = session.title;
    const badge = document.createElement("small");
    const run = state.runs.get(session.id);
    badge.textContent = run
      ? run.waitingApproval
        ? "待确认"
        : "回答中"
      : state.unread.has(session.id)
        ? "有新消息"
        : session.persistent
          ? "已保存"
          : "临时";
    button.dataset.running = String(Boolean(run));
    button.dataset.unread = String(state.unread.has(session.id));
    button.append(icon("chat"), title, badge);
    button.title = session.title;
    list.append(button);
  }
  $("more-sessions").hidden = !state.cursor;
}
async function refreshSessions(more = false) {
  const version = ++state.sessionListVersion;
  const page = await api(
    `/api/sessions${more && state.cursor ? `?cursor=${encodeURIComponent(state.cursor)}` : ""}`,
  );
  if (version !== state.sessionListVersion) return;
  state.storageFailed = false;
  $("storage-recovery").hidden = true;
  state.sessions = more ? [...state.sessions, ...page.items] : page.items;
  state.sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  state.cursor = page.nextCursor;
  renderSessions();
}
async function selectSession(session) {
  const version = ++state.selectionVersion;
  if (state.current?.id === session.id) return;
  const cached = state.runs.get(session.id)?.view ?? state.backgroundViews.get(session.id);
  const data = cached ? null : await api(`/api/sessions/${session.id}/messages`);
  if (version !== state.selectionVersion) return;
  if (state.view && state.current) {
    state.view.messageCursor = state.messageCursor;
    state.view.scrollTop = $("conversation").scrollTop;
    state.drafts.set(state.current.id, {
      text: $("message-input").value,
      recall: $("recall-history").checked,
    });
  }
  window.SilverLifePlanning.reset();
  const view = cached ?? {
    session: data.session,
    messages: $("messages").cloneNode(false),
    approvals: $("approval-host").cloneNode(false),
    messageCursor: data.nextCursor,
    scrollTop: null,
  };
  state.backgroundViews.delete(session.id);
  state.unread.delete(session.id);
  $("messages").replaceWith(view.messages);
  $("approval-host").replaceWith(view.approvals);
  state.view = view;
  state.current = view.session;
  window.SilverLifeImages.select(session.id);
  state.messageCursor = view.messageCursor;
  if (data) for (const item of data.items) message(item.role, item.content, item);
  $("welcome").hidden = view.messages.children.length > 0;
  $("older-messages").hidden = !state.messageCursor;
  $("sidebar").classList.remove("open");
  const draft = state.drafts.get(session.id);
  $("message-input").value = draft?.text ?? "";
  $("recall-history").checked = draft?.recall ?? false;
  $("workflow-mode").value = "";
  try {
    window.localStorage.setItem("silverlife.session", session.id);
  } catch {
    /* Browser storage is optional. */
  }
  updateCurrent();
  renderSessions();
  if (view.scrollTop === null) scrollBottom();
  else $("conversation").scrollTop = view.scrollTop;
  $("message-input").focus();
  await window.SilverLifeAgenda.refresh();
  if (state.view !== view) return;
  await window.SilverLifePlanning.refresh();
}
async function createSession(persistent, title) {
  let session;
  try {
    session = await api("/api/sessions", "POST", {
      title: title || "新的对话",
      persistent,
      consent: persistent === true,
    });
  } catch (error) {
    if (persistent) {
      state.storageFailed = true;
      updateCurrent();
    }
    throw error;
  }
  state.sessionListVersion++;
  state.sessions = [session, ...state.sessions.filter((s) => s.id !== session.id)];
  await selectSession(session);
  return session;
}

async function send(routeChoice) {
  const images = window.SilverLifeImages.selected();
  if (window.SilverLifeImages.isPreparing()) return;
  if (images.length && (routeChoice?.workflowSelection || routeChoice?.formSubmission)) {
    notify(errors.IMAGE_WORKFLOW_UNSUPPORTED);
    return;
  }
  const input =
    $("message-input").value.trim() ||
    (images.length ? "请帮我看看发来的图片，简单说明图片内容；看不清的地方请告诉我。" : "");
  if (!input || state.busy || !state.ready || !state.current) return;
  const session = state.current;
  const view = state.view;
  const requestId = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const run = {
    session,
    view,
    requestId,
    progress: "正在思考…",
    cancelRequested: false,
    cancellation: null,
    finishing: false,
    waitingApproval: false,
  };
  state.runs.set(session.id, run);
  updateCurrent();
  renderSessions();
  const visible = () => state.view === view;
  const progress = (text) => {
    run.progress = text;
    if (visible()) updateCurrent();
  };
  let reply;
  let requiresWriteVerification = false;
  const showReply = (text) => {
    if (requiresWriteVerification)
      text = `**有一项操作的结果还未确认。请先到原服务查看记录，并联系管理员核对。核对前请勿重复操作。**\n\n${text}`;
    if (!reply) reply = message("assistant", text, { requestId, createdAt }, view.messages);
    else renderText(reply.content, text);
    return reply;
  };
  const recallHistory = $("recall-history").checked;
  const workflowTask = images.length
    ? undefined
    : (routeChoice?.workflowTask ?? window.SilverLifePlanning.selection());
  const workflowMode = images.length ? "" : $("workflow-mode").value;
  $("workflow-mode").value = "";
  $("message-input").value = "";
  $("recall-history").checked = false;
  window.SilverLifeImages.clear(session.id);
  message("user", input, { requestId, createdAt, images });
  scrollBottom();
  let completed = false;
  try {
    if (session.title === "新的对话") {
      const title = input.length > 22 ? input.slice(0, 22) + "…" : input;
      await api(`/api/sessions/${session.id}`, "PATCH", { title });
      session.title = title;
      updateCurrent();
      renderSessions();
    }
    if (run.cancelRequested) {
      showReply("已停止本次回复。");
      return;
    }
    const response = await fetch(`/api/sessions/${session.id}/chat`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", "X-SilverLife-CSRF": state.csrf },
      body: JSON.stringify({
        input,
        requestId,
        recallHistory,
        ...(images.length ? { images } : {}),
        ...(workflowTask ? { workflowTask } : {}),
        ...(routeChoice?.workflowSelection
          ? { workflowSelection: routeChoice.workflowSelection }
          : {}),
        ...(routeChoice?.formSubmission ? { formSubmission: routeChoice.formSubmission } : {}),
        ...(workflowMode ? { workflowMode } : {}),
      }),
    });
    if (!response.ok) {
      const data = await response.json();
      const error = new Error(data.error);
      error.code = data.error;
      throw error;
    }
    // A stop click can arrive before the server has reserved the operation.
    if (run.cancelRequested) await api(`/api/sessions/${session.id}/cancel`, "POST", {});
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      buffer += decoder.decode(item.value, { stream: true });
      let boundary;
      while ((boundary = buffer.indexOf("\n\n")) !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        for (const line of frame.split("\n")) {
          if (!line.startsWith("data: ")) continue;
          const event = JSON.parse(line.slice(6));
          if (event.type === "status") progress(event.text);
          if (event.type === "write_verification_required" && !requiresWriteVerification) {
            requiresWriteVerification = true;
            showReply("");
            if (visible()) scrollBottom();
          }
          if (event.type === "approval") {
            showApproval(run, event);
            run.waitingApproval = true;
            progress("等待你的确认…");
            renderSessions();
          }
          if (event.type === "artifact") {
            if (!reply) showReply("正在整理回复，请核对本条消息中的操作卡。");
            if (visible()) await window.SilverLifeAgenda.refresh();
            if (visible()) await window.SilverLifePlanning.refresh();
            if (visible()) scrollBottom();
          }
          if (event.type === "error") {
            const error = new Error(event.code);
            error.code = event.code;
            throw error;
          }
          if (event.type === "done") {
            completed = true;
            const added = showReply(event.text);
            if (!["completed", "waiting_for_input"].includes(event.status))
              added.row.classList.add("failed");
            if (visible()) scrollBottom();
          }
        }
      }
    }
    if (!completed) throw new Error("STREAM_INTERRUPTED");
  } catch (error) {
    const text = errorText(error);
    showReply(text).row.classList.add("failed");
    if (visible()) {
      notify(text);
      scrollBottom();
    }
  } finally {
    view.approvals.replaceChildren();
    run.finishing = true;
    run.waitingApproval = false;
    progress("正在更新记录…");
    try {
      await run.cancellation;
      if (!(state.storageFailed && !session.persistent)) await refreshSessions();
      if (visible()) await window.SilverLifeAgenda.refresh();
      if (visible()) await window.SilverLifePlanning.refresh();
    } catch {
      /* Keep the visible reply if storage is unavailable. */
    } finally {
      state.runs.delete(session.id);
      if (!visible()) {
        state.backgroundViews.set(session.id, view);
        while (state.backgroundViews.size > 12)
          state.backgroundViews.delete(state.backgroundViews.keys().next().value);
        state.unread.add(session.id);
      }
      renderSessions();
      updateCurrent();
      if (visible()) {
        $("message-input").focus();
        scrollBottom();
      }
    }
  }
}
function showApproval(run, request) {
  const sessionId = run.session.id;
  const card = document.createElement("div");
  card.className = "approval";
  const title = document.createElement("strong");
  title.textContent =
    request.toolName === "createReminder" ? "是否创建这个演示提醒？" : "这项操作需要你的确认";
  const description = document.createElement("p");
  description.textContent =
    request.toolName === "createReminder"
      ? "仅保存在当前程序内存，不会设置系统提醒或通知。"
      : `${request.description}。请核对具体内容，同意后才会执行。`;
  const details = document.createElement("pre");
  try {
    details.textContent = JSON.stringify(JSON.parse(request.argumentsJson), null, 2);
  } catch {
    details.textContent = request.argumentsJson;
  }
  const controls = document.createElement("div");
  controls.className = "approval-actions";
  const decide = async (approved) => {
    for (const button of controls.querySelectorAll("button")) button.disabled = true;
    try {
      await api(`/api/sessions/${sessionId}/approvals`, "POST", { id: request.id, approved });
      description.textContent = approved ? "已同意，等待执行结果。" : "已拒绝这次操作。";
      card.classList.add("approval-complete");
      run.waitingApproval = false;
      run.progress = "正在等待处理结果…";
      if (state.view === run.view) updateCurrent();
      renderSessions();
    } catch (error) {
      if (state.view === run.view) notify(errorText(error));
      description.textContent = "审批未提交或已过期，请等待本轮结果。";
    }
  };
  controls.append(
    action("拒绝", () => decide(false), "secondary-button"),
    action("确认执行", () => decide(true), "primary-button"),
  );
  card.append(title, description, details, controls);
  run.view.approvals.append(card);
}

function resetProfileForm() {
  state.editing = null;
  $("profile-form").reset();
  $("profile-category").disabled = false;
  $("profile-form-title").textContent = "添加一条偏好";
  $("cancel-profile-edit").hidden = true;
}
async function loadProfiles(more = false) {
  const page = await api(
    `/api/profiles${more && state.profileCursor ? `?cursor=${encodeURIComponent(state.profileCursor)}` : ""}`,
  );
  state.profiles = more ? [...state.profiles, ...page.items] : page.items;
  state.profileCursor = page.nextCursor;
  const list = $("profile-list");
  list.replaceChildren();
  if (!state.profiles.length) {
    const empty = document.createElement("p");
    empty.className = "empty-label";
    empty.textContent = "还没有保存偏好。你可以在下面添加，聊天内容不会自动变成记忆。";
    list.append(empty);
  }
  for (const fact of state.profiles) {
    const item = document.createElement("div");
    item.className = "profile-item";
    const header = document.createElement("div");
    header.className = "profile-item-header";
    const category = document.createElement("small");
    category.textContent =
      (labels[fact.category] || "其他") +
      (fact.expiresAt && Date.parse(fact.expiresAt) <= Date.now() ? " · 已过期" : "");
    const controls = document.createElement("div");
    controls.append(
      action("修改", () => {
        state.editing = fact;
        $("profile-category").value = fact.category;
        $("profile-category").disabled = true;
        $("profile-text").value = fact.text;
        $("profile-form-title").textContent = "修改这条偏好";
        $("cancel-profile-edit").hidden = false;
        $("profile-text").focus();
      }),
    );
    controls.append(
      action("忘记", async () => {
        if (!window.confirm("忘记这条偏好？这不会删除原来的聊天记录。")) return;
        await api("/api/profiles", "DELETE", {
          category: fact.category,
          key: fact.key,
          expectedVersion: fact.version,
          confirmed: true,
        });
        resetProfileForm();
        await loadProfiles();
      }),
    );
    header.append(category, controls);
    const text = document.createElement("p");
    text.textContent = fact.text;
    item.append(header, text);
    list.append(item);
  }
  $("more-profiles").hidden = !state.profileCursor;
}

$("chat-form").addEventListener("submit", (event) => {
  event.preventDefault();
  void send();
});
window.addEventListener("silverlife-images-change", () => updateCurrent());
$("message-input").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    void send();
  }
});
$("stop-button").addEventListener("click", () => {
  const run = state.runs.get(state.current?.id);
  if (!run || run.finishing || run.cancelRequested) return;
  run.cancelRequested = true;
  run.progress = "正在停止，等待请求结束…";
  updateCurrent();
  run.cancellation = api(`/api/sessions/${run.session.id}/cancel`, "POST", {}).catch((error) => {
    run.cancelRequested = false;
    if (state.view === run.view) {
      updateCurrent();
      notify(errorText(error));
    }
  });
});
$("new-chat").addEventListener("click", () => {
  $("sidebar").classList.remove("open");
  $("new-session-form").reset();
  $("save-session").checked = false;
  $("new-dialog").showModal();
});
window.addEventListener("silverlife-images-need-session", () => {
  if (state.storageFailed) {
    $("storage-recovery").hidden = false;
    $("temporary-chat").focus();
  } else $("new-chat").click();
});
$("temporary-chat").addEventListener("click", () => {
  const button = $("temporary-chat");
  button.disabled = true;
  void createSession(false)
    .then(() => {
      $("notice").hidden = true;
    })
    .catch((error) => notify(errorText(error)))
    .finally(() => (button.disabled = false));
});
$("retry-storage").addEventListener("click", () => {
  const button = $("retry-storage");
  button.disabled = true;
  void (async () => {
    await refreshSessions();
    if (!state.current) {
      let previous;
      try {
        previous = window.localStorage.getItem("silverlife.session");
      } catch {
        /* Browser storage is optional. */
      }
      const session = state.sessions.find((s) => s.id === previous);
      if (session) await selectSession(session);
      else await createSession(false);
    }
    $("notice").hidden = true;
  })()
    .catch(() => {
      state.storageFailed = true;
      notify("会话存储仍未连接，可以稍后重试，或开启临时聊天。");
    })
    .finally(() => {
      button.disabled = false;
      updateCurrent();
    });
});
$("new-session-form").addEventListener("submit", (event) => {
  event.preventDefault();
  $("create-session-button").disabled = true;
  void createSession($("save-session").checked, $("new-title").value.trim())
    .then(() => $("new-dialog").close())
    .catch((error) => notify(errorText(error)))
    .finally(() => {
      $("create-session-button").disabled = false;
    });
});
$("more-sessions").addEventListener("click", () => {
  void refreshSessions(true).catch((error) => notify(errorText(error)));
});
$("older-messages").addEventListener("click", () => {
  const view = state.view;
  if (!view || !state.messageCursor) return;
  void api(`/api/sessions/${view.session.id}/messages?beforeSeq=${state.messageCursor}`)
    .then(async (page) => {
      if (state.view !== view) return;
      const old = [...$("messages").children];
      $("messages").replaceChildren();
      for (const item of page.items) message(item.role, item.content, item);
      $("messages").append(...old);
      state.messageCursor = page.nextCursor;
      $("older-messages").hidden = !state.messageCursor;
      await window.SilverLifeAgenda.refresh();
      if (state.view !== view) return;
      await window.SilverLifePlanning.refresh();
    })
    .catch((error) => notify(errorText(error)));
});
$("rename-session").addEventListener("click", () => {
  if (!state.current || state.busy) return;
  $("rename-title").value = state.current.title;
  $("rename-dialog").showModal();
});
$("rename-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const title = $("rename-title").value.trim();
  const session = state.current;
  void api(`/api/sessions/${session.id}`, "PATCH", { title })
    .then(() => {
      session.title = title;
      updateCurrent();
      $("rename-dialog").close();
      return refreshSessions();
    })
    .catch((error) => notify(errorText(error)));
});
$("delete-session").addEventListener("click", () => {
  if (
    !state.current ||
    state.busy ||
    !window.confirm("删除当前对话及其已保存的消息和上下文？这个操作无法撤销。")
  )
    return;
  const id = state.current.id;
  void api(`/api/sessions/${id}`, "DELETE")
    .then(async () => {
      state.backgroundViews.delete(id);
      state.drafts.delete(id);
      window.SilverLifeImages.clear(id);
      state.unread.delete(id);
      await refreshSessions();
      if (state.current?.id === id) {
        state.current = null;
        state.view = null;
        await createSession(state.storage);
      }
    })
    .catch((error) => notify(errorText(error)));
});
$("open-memory").addEventListener("click", () => {
  resetProfileForm();
  $("memory-dialog").showModal();
  void loadProfiles().catch((error) => notify(errorText(error)));
});
$("more-profiles").addEventListener("click", () => {
  void loadProfiles(true).catch((error) => notify(errorText(error)));
});
$("cancel-profile-edit").addEventListener("click", resetProfileForm);
$("profile-form").addEventListener("submit", (event) => {
  event.preventDefault();
  $("save-profile-button").disabled = true;
  const old = state.editing;
  const category = $("profile-category").value;
  if (old && category !== old.category) {
    $("save-profile-button").disabled = false;
    notify("修改已有偏好时请保留原类别；如需更换类别，请新增一条后忘记旧偏好。");
    return;
  }
  void api("/api/profiles", "POST", {
    category,
    key: old?.key || `preference_${crypto.randomUUID().replaceAll("-", "")}`,
    text: $("profile-text").value.trim(),
    expectedVersion: old?.version || 0,
    confirmed: true,
  })
    .then(async () => {
      resetProfileForm();
      await loadProfiles();
    })
    .catch((error) => notify(errorText(error)))
    .finally(() => {
      $("save-profile-button").disabled = false;
    });
});
$("export-data").addEventListener("click", () => {
  $("export-data").disabled = true;
  void api("/api/export")
    .then((data) => {
      const url = URL.createObjectURL(
        new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }),
      );
      const link = document.createElement("a");
      link.href = url;
      link.download = "silverlife-memory.json";
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    })
    .catch((error) => notify(errorText(error)))
    .finally(() => {
      $("export-data").disabled = false;
    });
});
for (const button of document.querySelectorAll("[data-close-dialog]"))
  button.addEventListener("click", () => $(button.dataset.closeDialog).close());
for (const button of document.querySelectorAll("[data-prompt]"))
  button.addEventListener("click", () => {
    $("message-input").value = button.dataset.prompt;
    $("message-input").focus();
  });
$("toggle-sidebar").addEventListener("click", () => $("sidebar").classList.toggle("open"));
$("conversation").addEventListener("click", () => $("sidebar").classList.remove("open"));
$("close-notice").addEventListener("click", () => {
  $("notice").hidden = true;
});

async function connection() {
  const data = await api("/api/bootstrap");
  state.csrf = data.csrf;
  const account = $("account-avatar");
  account.hidden = !data.loginName;
  account.textContent = data.loginName?.slice(0, 1).toUpperCase() ?? "";
  account.title = data.loginName ?? "";
  account.setAttribute("aria-label", data.loginName ? `当前账号 ${data.loginName}` : "");
  state.ready = data.readiness === "ready";
  state.readiness = data.readiness;
  state.storage = data.storageAvailable;
  state.timeZone = data.timeZone ?? "Asia/Shanghai";
  $("demo-banner").hidden = !data.demo;
  $("save-session").disabled = !state.storage;
  if (!state.storage) $("save-session").checked = false;
  $("storage-config-hint").hidden = state.storage;
  $("connection").lastChild.textContent = state.ready
    ? "服务已就绪"
    : data.readiness === "failed"
      ? "连接失败"
      : "正在连接";
  $("connection").classList.toggle("error", data.readiness === "failed");
  const warnings = Array.isArray(data.serviceWarnings) ? data.serviceWarnings : [];
  $("service-warning").hidden = warnings.length === 0;
  $("service-warning").textContent = warnings.join(" ");
  if (data.readiness === "failed")
    notify(
      data.startupMessage ||
        "模型或工具初始化失败，请检查服务端 .env 配置和连接后重新启动。临时会话和界面仍可查看。",
    );
  updateCurrent();
  return data.readiness;
}
async function main() {
  const auth = await api("/api/auth/config");
  if (auth.required) {
    const authChangeKey = "silverlife.authChanged";
    const notifyOtherTabs = () => {
      try {
        window.localStorage.setItem(authChangeKey, crypto.randomUUID());
      } catch {
        /* API credentials still prevent stale tabs from reading another account. */
      }
    };
    window.addEventListener("storage", (event) => {
      if (event.key === authChangeKey) window.location.reload();
    });
    $("logout").hidden = false;
    $("logout").addEventListener(
      "click",
      () =>
        void (async () => {
          try {
            const device = window.localStorage.getItem("silverlife.pushDevice");
            if (device)
              await api(`/api/push/subscriptions/${device}`, "DELETE", {}).catch(() => {});
            const registration = await window.navigator.serviceWorker?.getRegistration("/");
            await (await registration?.pushManager.getSubscription())?.unsubscribe();
            window.localStorage.removeItem("silverlife.pushDevice");
          } catch {
            /* Browser push cleanup is best effort. */
          }
          await api("/api/auth/logout", "POST", {});
          notifyOtherTabs();
          window.location.reload();
        })().catch((error) => notify(errorText(error))),
    );
    try {
      await connection();
    } catch (error) {
      if (error.code !== "UNAUTHORIZED") throw error;
      const dialog = $("login-dialog");
      const loginForm = $("login-form");
      const signupForm = $("signup-form");
      const toggle = $("toggle-signup");
      const errorMessage = $("login-error");
      toggle.hidden = !auth.signup;
      toggle.addEventListener("click", () => {
        const signup = signupForm.hidden;
        loginForm.reset();
        signupForm.reset();
        loginForm.hidden = signup;
        signupForm.hidden = !signup;
        $("auth-title").textContent = signup ? "注册 SilverLife 账号" : "登录 SilverLife";
        $("auth-description").textContent = signup
          ? "设置自己的账号和密码。注册后会直接登录。"
          : "登录后可查看自己的对话、计划和提醒。";
        toggle.textContent = signup ? "已有账号，返回登录" : "注册账号";
        errorMessage.textContent = "";
        $(signup ? "signup-name" : "login-name").focus();
      });
      dialog.showModal();
      dialog.addEventListener("cancel", (event) => event.preventDefault());
      await new Promise((resolve) => {
        const submit = (mode, button, name, password) => {
          button.disabled = toggle.disabled = true;
          errorMessage.textContent = "";
          void api(`/api/auth/${mode}`, "POST", { name, password })
            .then(() => {
              notifyOtherTabs();
              loginForm.reset();
              signupForm.reset();
              dialog.close();
              resolve();
            })
            .catch((error) => {
              $(`${mode}-password`).value = "";
              if (mode === "signup") $("signup-password-confirm").value = "";
              const messages = {
                WEB_ACCOUNT_EXISTS: "这个账号名已有人使用，请换一个。",
                WEB_LOGIN_NAME_RESERVED: "这个账号名已有人使用，请换一个。",
                INVALID_WEB_LOGIN_NAME: "请按提示填写账号名。",
                PASSWORD_REQUIRES_12_TO_256_CHARACTERS: "密码需要 12 至 256 个字符。",
                SIGNUP_RATE_LIMITED: "注册请求较多，请稍后再试。",
                SIGNUP_DISABLED: "服务暂未开放注册。",
              };
              errorMessage.textContent =
                mode === "signup"
                  ? (messages[error.code] ?? "暂时无法注册，请稍后再试。")
                  : "登录失败，或尝试次数过多。请核对账号密码后稍候重试。";
            })
            .finally(() => (button.disabled = toggle.disabled = false));
        };
        loginForm.addEventListener("submit", (event) => {
          event.preventDefault();
          submit("login", event.submitter, $("login-name").value, $("login-password").value);
        });
        signupForm.addEventListener("submit", (event) => {
          event.preventDefault();
          const password = $("signup-password").value;
          if (password !== $("signup-password-confirm").value) {
            errorMessage.textContent = "两次输入的密码不一致，请再核对一下。";
            $("signup-password-confirm").focus();
            return;
          }
          submit("signup", event.submitter, $("signup-name").value, password);
        });
      });
    }
  }
  const ready = await connection();
  void window.SilverLifeReminders.start().catch((error) => notify(errorText(error)));
  if (ready === "loading") {
    const timer = setInterval(() => {
      void connection()
        .then((status) => {
          if (status !== "loading") clearInterval(timer);
        })
        .catch(() => {
          clearInterval(timer);
          notify("服务连接已中断，请重新启动后刷新页面。");
        });
    }, 2000);
  }
  try {
    await refreshSessions();
  } catch {
    state.storageFailed = true;
    updateCurrent();
    notify(
      "暂时无法读取数据库会话，请检查数据库连接后刷新。也可在新对话中取消勾选保存，开启临时聊天。",
    );
    return;
  }
  let previous;
  try {
    previous = window.localStorage.getItem("silverlife.session");
  } catch {
    /* Optional browser metadata. */
  }
  const selected = state.sessions.find((s) => s.id === previous);
  if (selected) await selectSession(selected);
  else await createSession(state.storage);
}
window.SilverLifeAgenda.setup({
  api,
  notice: notify,
  error: (error) => notify(errorText(error)),
  session: () => state.current,
  storage: () => state.storage,
  zone: () => state.timeZone,
  actionMount,
});
window.SilverLifeHealth.setup({
  api,
  error: (error) => notify(errorText(error)),
  notice: notify,
  storage: () => state.storage,
  zone: () => state.timeZone,
  compose: (text) => {
    $("message-input").value = text;
    $("message-input").focus();
  },
});
window.SilverLifeReminders.setup({
  api,
  notice: notify,
  error: (error) => notify(errorText(error)),
  storage: () => state.storage,
});
window.SilverLifePlanning.setup({
  submit: (text, choice) => {
    $("message-input").value = text;
    return send(choice);
  },
  api,
  notice: notify,
  error: (e) => notify(errorText(e)),
  session: () => state.current,
  compose: (text, replace = true) => {
    if (replace) $("message-input").value = text;
    $("message-input").focus();
  },
  mount: (result) => {
    const mount = actionMount(result);
    if (!mount) return null;
    let results = mount.parentElement.querySelector(".message-results");
    if (!results) {
      results = document.createElement("div");
      results.className = "message-results";
      mount.after(results);
    }
    return results;
  },
});
void main().catch((error) => notify(errorText(error)));
