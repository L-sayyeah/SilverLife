/* global window,document,crypto */
(() => {
  const $ = (id) => document.getElementById(id);
  let host,
    selectedDay,
    calendar,
    month,
    notesCursor = null,
    currentNotes = [];
  let refreshVersion = 0,
    actionSession = null;
  const actionLabels = {
    createPreference: "记住偏好",
    updatePreference: "修改偏好",
    deletePreference: "忘记偏好",
    createCalendarEvent: "添加计划",
    updateCalendarEvent: "修改计划",
    deleteCalendarEvent: "删除计划",
    createNote: "保存记录",
    updateNote: "修改记录",
    deleteNote: "删除记录",
    createHealthRecord: "保存健康记录",
    updateHealthRecord: "纠正健康记录",
    deleteHealthRecord: "删除健康记录",
  };
  const statuses = {
    pending: "等待你的确认",
    completed: "已完成",
    cancelled: "已取消",
    expired: "已过期",
    conflict: "记录已变化，请重新核对",
  };
  const node = (tag, text, cls) => {
    const e = document.createElement(tag);
    if (text !== undefined) e.textContent = text;
    if (cls) e.className = cls;
    return e;
  };
  const button = (title, fn) => {
    const b = node("button", title);
    b.type = "button";
    b.addEventListener("click", () => {
      b.disabled = true;
      void Promise.resolve()
        .then(fn)
        .catch(host.error)
        .finally(() => {
          b.disabled = false;
        });
    });
    return b;
  };
  function summary(d) {
    if (!d?.title) return "内容已清理";
    if (d.kind === "preference")
      return `${d.title}：${d.text}\n${d.expiresAt ? "有效期至 " + new Date(d.expiresAt).toLocaleString("zh-CN") : "确认后用于后续对话，可在记忆管理中查看或忘记。"}`;
    if (d.kind === "health") return window.SilverLifeHealth.recordText(d);
    return d.content !== undefined
      ? `${d.kind === "diary" ? "日记" : "备忘录"}${d.dateExpression ? " · " + d.dateExpression : ""}\n${d.content}`
      : `${d.dateExpression} ${d.time ?? "当天计划，未指定具体时间"}${d.endDateExpression ? " 至 " + d.endDateExpression + (d.endTime ? " " + d.endTime : "") : d.endTime ? " 至 " + d.endTime : ""}\n${d.location ? "地点：" + d.location + "\n" : ""}${d.description ?? ""}${d.timeZone ? "\n时区：" + d.timeZone : ""}${d.reminderMinutesBefore === undefined ? "\n提醒：未设置" : d.reminderMinutesBefore === 0 ? "\n提醒：准时" : `\n提醒：提前 ${d.reminderMinutesBefore} 分钟`}${d.repeatFrequency ? `\n重复：${d.repeatFrequency === "daily" ? "每天" : "每周"}，至 ${d.repeatUntil}（含当天）` : ""}`;
  }
  function today() {
    const p = Object.fromEntries(
      new Intl.DateTimeFormat("en-CA", {
        timeZone: host.zone(),
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      })
        .formatToParts(new Date())
        .map((v) => [v.type, v.value]),
    );
    return `${p.year}-${p.month}-${p.day}`;
  }
  function preview(data, full = false) {
    const ui = window.SilverLifePresentation;
    if (data.content !== undefined) {
      const root = node("section", undefined, "note-content");
      root.append(
        node(
          "small",
          `${data.kind === "diary" ? "日记" : "备忘录"}${data.dateExpression ? " · " + data.dateExpression : ""}`,
          "record-meta",
        ),
        full ? ui.prose(data.content) : ui.compactText(data.content, 240),
      );
      return root;
    }
    if (data.kind === "preference" || data.kind === "health" || !data.dateExpression)
      return node("p", summary(data), "agenda-detail-text");
    const root = node("section"),
      fields = node("dl", undefined, "record-fields");
    for (const [label, value] of [
      ["日期", data.dateExpression],
      ["时间", data.time ?? "当天计划 · 未指定时间"],
      [
        "结束",
        data.endDateExpression || data.endTime
          ? `${data.endDateExpression ?? data.dateExpression} ${data.endTime ?? ""}`
          : null,
      ],
      ["地点", data.location],
      [
        "提醒",
        data.reminderMinutesBefore === undefined
          ? "未设置"
          : data.reminderMinutesBefore === 0
            ? "准时提醒"
            : `提前${data.reminderMinutesBefore}分钟`,
      ],
      [
        "重复",
        data.repeatFrequency
          ? `${data.repeatFrequency === "daily" ? "每天" : "每周"}，至 ${data.repeatUntil}`
          : null,
      ],
    ]) {
      if (!value) continue;
      const row = node("div");
      row.append(node("dt", label), node("dd", value));
      fields.append(row);
    }
    root.append(fields);
    if (data.description)
      root.append(full ? ui.prose(data.description) : ui.compactText(data.description));
    root.append(node("small", `时区：${data.timeZone ?? host.zone()}`));
    return root;
  }
  async function refresh() {
    const version = ++refreshVersion;
    const session = host.session();
    if (actionSession !== session?.id) {
      $("workflow-mode-label").hidden = true;
      actionSession = session?.id ?? null;
    }
    if (!session?.persistent) return;
    const data = await host.api(`/api/actions?sessionId=${encodeURIComponent(session.id)}`);
    if (host.session()?.id !== session.id || version !== refreshVersion) return;
    for (const container of document.querySelectorAll("#messages .message-actions"))
      container.replaceChildren();
    $("workflow-mode-label").hidden = !data.waitingWorkflow;
    for (const a of data.items.sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
    )) {
      const container = host.actionMount(a);
      if (container) container.append(renderAction(a));
    }
  }
  function renderAction(a) {
    const card = node("article", undefined, "agenda-card");
    card.dataset.actionId = a.id;
    card.dataset.status = a.status;
    card.append(
      node("h3", `${actionLabels[a.toolName] ?? "操作"}：${a.preview.title ?? "内容已清理"}`),
      node(
        "small",
        `${a.status === "completed" ? (a.toolName.startsWith("delete") ? "已删除" : "已保存") : statuses[a.status]} · ${a.createdAt.slice(0, 10)}`,
      ),
    );
    card.append(preview(a.preview));
    card.querySelector("small").classList.add("action-status");
    if (a.before?.title) {
      const details = node("details");
      details.append(node("summary", "查看修改前内容"), node("p", summary(a.before)));
      card.append(details);
    }
    if (a.args.scope)
      card.append(
        node(
          "strong",
          a.args.scope === "series"
            ? "操作范围：整个重复计划"
            : `操作范围：仅 ${a.args.occurrenceDate} 这一次`,
        ),
      );
    if (
      a.preview.reminderMinutesBefore !== undefined &&
      ["pending", "completed"].includes(a.status)
    )
      card.append(
        node(
          "small",
          a.toolName.startsWith("delete")
            ? "删除计划会同步取消尚未投递的提醒。"
            : a.status === "completed"
              ? "提醒设置已保存；请保持后台服务运行，关页推送需在“提醒”中主动开启。"
              : "确认后保存提醒；后台服务到期生成站内通知。关页推送需在“提醒”中主动开启。",
        ),
      );
    const actions = node("div", undefined, "agenda-card-actions");
    if (a.preview.kind === "preference")
      card.append(
        node("small", "这是长期偏好，确认后才生效。忘记偏好不会同时删除原聊天中的文字。"),
      );
    if (a.preview.kind === "health")
      card.append(
        node(
          "small",
          "敏感健康记录：确认后单独保存。删除记录会移除相关操作卡正文，原聊天中的文字需在会话中另行管理。",
        ),
      );
    if (a.status === "pending") {
      if (!a.toolName.startsWith("delete"))
        actions.append(
          button("编辑", () =>
            editForm(card, a.preview, async (changes) => {
              await host.api(`/api/actions/${a.id}`, "PATCH", {
                expectedVersion: a.version,
                changes,
              });
              await refresh();
            }),
          ),
        );
      actions.append(
        button("确认", async () => {
          const result = await host.api(`/api/actions/${a.id}/confirm`, "POST", {
            expectedVersion: a.version,
          });
          await refresh();
          if (result.status === "conflict")
            host.notice("记录已变化，请查看最新内容后重新提出操作。");
          if ($("calendar-dialog").open) await loadCalendar();
        }),
        button("取消", async () => {
          await host.api(`/api/actions/${a.id}/cancel`, "POST", { expectedVersion: a.version });
          await refresh();
        }),
      );
      actions.querySelectorAll("button").forEach((b) => {
        if (b.textContent === "确认") b.classList.add("confirm-action");
      });
      card.append(
        node(
          "small",
          `确认有效期至 ${new Date(a.expiresAt).toLocaleString("zh-CN", { timeZone: host.zone() })}，过期后需重新提出。`,
        ),
      );
    }
    if (a.status === "completed" && a.result && !a.result.deleted && a.preview.title)
      actions.append(
        button("查看已保存内容", () =>
          showResource(
            a.toolName.endsWith("Preference")
              ? "preference"
              : a.toolName.endsWith("HealthRecord")
                ? "health"
                : a.toolName.endsWith("Note")
                  ? "note"
                  : "event",
            a.result.resourceId,
          ),
        ),
      );
    actions.append(button("刷新状态", refresh));
    card.append(actions);
    return card;
  }
  function editForm(container, data, save) {
    container.querySelector("form")?.remove();
    if (data.kind === "preference") {
      const form = node("form"),
        label = node("label", "希望记住的偏好"),
        input = node("textarea"),
        submit = node("button", "保存修改并重新核对"),
        error = node("p");
      label.htmlFor = input.id = "preference-" + crypto.randomUUID();
      input.value = data.text;
      input.required = true;
      input.maxLength = 2048;
      input.dataset.field = "text";
      submit.type = "submit";
      error.setAttribute("role", "alert");
      form.append(
        label,
        input,
        submit,
        button("收起编辑", () => form.remove()),
        error,
      );
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        submit.disabled = true;
        void save({ text: input.value })
          .catch(() => (error.textContent = "修改未保存，请核对内容或刷新后重试。"))
          .finally(() => (submit.disabled = false));
      });
      container.append(form);
      return;
    }
    if (data.kind === "health") return window.SilverLifeHealth.editForm(container, data, save);
    const form = node("form");
    const isNote = data.content !== undefined;
    const inputs = {};
    const add = (key, label, type = "text", value = "", max = 200) => {
      const id = "agenda-field-" + crypto.randomUUID();
      const lab = node("label", label);
      lab.htmlFor = id;
      const input = node(type === "textarea" ? "textarea" : "input");
      input.id = id;
      if (type !== "textarea") input.type = type;
      input.value = value;
      input.maxLength = max;
      input.dataset.field = key;
      inputs[key] = input;
      form.append(lab, input);
    };
    add("title", "标题", "text", data.title ?? "");
    add(
      "dateExpression",
      isNote ? "关联日期（可留空）" : "日期",
      "date",
      data.dateExpression ?? "",
    );
    if (isNote) {
      add("content", "内容", "textarea", data.content ?? "", 8000);
    } else {
      add("time", "开始时间（留空表示当天计划）", "time", data.time ?? "");
      add(
        "endDateExpression",
        "结束日期（可选，全天计划为不包含的结束日）",
        "date",
        data.endDateExpression ?? "",
      );
      add("endTime", "结束时间（可选）", "time", data.endTime ?? "");
      add("location", "地点", "text", data.location ?? "", 500);
      add("description", "说明", "textarea", data.description ?? "", 4000);
      add(
        "reminderMinutesBefore",
        "提前多少分钟提醒（0为准时，留空不提醒）",
        "number",
        data.reminderMinutesBefore ?? "",
      );
      inputs.reminderMinutesBefore.min = "0";
      inputs.reminderMinutesBefore.max = "10080";
      const repeat = node("select");
      repeat.dataset.field = "repeatFrequency";
      for (const [value, text] of [
        ["none", "不重复"],
        ["daily", "每天"],
        ["weekly", "每周"],
      ]) {
        const option = node("option", text);
        option.value = value;
        repeat.append(option);
      }
      repeat.value = data.repeatFrequency ?? "none";
      inputs.repeatFrequency = repeat;
      const label = node("label", "重复安排");
      label.append(repeat);
      form.append(label);
      add("repeatUntil", "重复结束日期（必填，最长一年）", "date", data.repeatUntil ?? "");
    }
    const submit = node("button", "保存修改并重新核对");
    submit.type = "submit";
    const cancel = button("收起编辑", () => form.remove());
    form.append(submit, cancel);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const changes = Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, v.value]));
      if (!isNote)
        changes.reminderMinutesBefore =
          changes.reminderMinutesBefore === "" ? null : Number(changes.reminderMinutesBefore);
      submit.disabled = true;
      void save(changes)
        .catch(host.error)
        .finally(() => {
          submit.disabled = false;
        });
    });
    container.append(form);
  }
  async function showResource(kind, id, occurrenceDate) {
    const data = await host.api(
      kind === "event"
        ? `/api/calendar/events/${id}${occurrenceDate ? "?occurrenceDate=" + encodeURIComponent(occurrenceDate) : ""}`
        : kind === "preference"
          ? `/api/preferences/${id}`
          : kind === "health"
            ? `/api/health/records/${id}`
            : `/api/notes/${id}`,
    );
    const dialog = $("agenda-detail-dialog"),
      body = $("agenda-detail-body");
    body.replaceChildren();
    $("agenda-detail-title").textContent = data.data.title;
    body.append(preview(data.data, true));
    const propose = async (name, changes) => {
      const session = host.session();
      if (!session?.persistent)
        throw Object.assign(new Error(), { code: "AGENDA_REQUIRES_SAVED_SESSION" });
      const draft = await host.api("/api/actions", "POST", {
        sessionId: session.id,
        requestId: crypto.randomUUID(),
        toolName: name,
        args: { id: data.id, expectedVersion: data.version, ...changes },
      });
      dialog.close();
      $("calendar-dialog").close();
      $("notes-dialog").close();
      $("health-dialog").close();
      await refresh();
      document
        .querySelector(`[data-action-id="${draft.id}"]`)
        ?.scrollIntoView({ behavior: "instant", block: "start" });
    };
    const suffix =
      kind === "preference"
        ? "Preference"
        : kind === "health"
          ? "HealthRecord"
          : kind === "event"
            ? "CalendarEvent"
            : "Note";
    const repeated = Boolean(data.data.repeatFrequency);
    body.append(
      button(repeated ? "修改整组" : "修改", async () => {
        const root = repeated ? await host.api(`/api/calendar/events/${id}`) : data;
        editForm(body, root.data, (changes) =>
          propose("update" + suffix, { ...changes, ...(repeated ? { scope: "series" } : {}) }),
        );
      }),
      button(repeated ? "删除整组" : "删除", () =>
        propose("delete" + suffix, repeated ? { scope: "series" } : {}),
      ),
    );
    if (repeated && occurrenceDate) {
      const single = { ...data.data };
      delete single.repeatFrequency;
      delete single.repeatUntil;
      body.append(
        button("仅修改这一次", () =>
          editForm(body, single, (changes) =>
            propose("update" + suffix, {
              ...changes,
              repeatFrequency: "none",
              scope: "occurrence",
              occurrenceDate,
            }),
          ),
        ),
        button("仅删除这一次", () =>
          propose("delete" + suffix, { scope: "occurrence", occurrenceDate }),
        ),
      );
    }
    if (!dialog.open) dialog.showModal();
  }
  function listResources(container, items, kind) {
    container.replaceChildren();
    if (!items.length)
      container.append(
        node(
          "p",
          kind === "event"
            ? "这一天还没有安排。可以直接在聊天中告诉我新的计划。"
            : "没有找到记录。试试其他关键词，或在聊天中添加一条备忘录。",
          "record-empty",
        ),
      );
    for (const item of [...items].sort((a, b) =>
      kind === "event" ? (a.data.time ?? "").localeCompare(b.data.time ?? "") : 0,
    )) {
      const row = node("div", undefined, "agenda-list-item");
      const open = button("", () => showResource(kind, item.id, item.occurrenceDate));
      const meta =
        kind === "event"
          ? (item.data.time ?? "全天")
          : item.data.kind === "diary"
            ? "日记"
            : "备忘录";
      const heading = node("span", undefined, "record-list-heading");
      heading.append(
        node("span", meta, "record-tag"),
        node("span", "查看详情 ›", "record-open-hint"),
      );
      open.append(
        heading,
        node("strong", item.data.title),
        node(
          "small",
          [item.data.dateExpression, kind === "event" ? item.data.location : null]
            .filter(Boolean)
            .join(" · "),
        ),
      );
      if (kind === "note" && item.data.content)
        open.append(
          node(
            "p",
            item.data.content.replace(/\s+/gu, " ").slice(0, 110) +
              (item.data.content.length > 110 ? "…" : ""),
            "note-excerpt",
          ),
        );
      row.append(open);
      container.append(row);
    }
  }
  function occurs(e, day) {
    return (
      e.data.dateExpression <= day &&
      (e.data.endDateExpression
        ? e.data.precision === "date"
          ? e.data.endDateExpression > day
          : e.data.endDateExpression >= day
        : e.data.dateExpression === day)
    );
  }
  function selectDay(day) {
    selectedDay = day;
    for (const b of $("calendar-grid").querySelectorAll("[data-date]"))
      b.setAttribute("aria-pressed", String(b.dataset.date === day));
    const count = calendar.items.filter((e) => occurs(e, day)).length;
    const dateLabel = new Date(`${day}T00:00:00Z`).toLocaleDateString("zh-CN", {
      timeZone: "UTC",
      month: "long",
      day: "numeric",
      weekday: "long",
    });
    $("calendar-selected").textContent =
      `${dateLabel} · ${count}项安排${calendar.nextCursor ? "（已加载）" : ""}`;
    listResources(
      $("calendar-events"),
      calendar.items.filter((e) => occurs(e, day)),
      "event",
    );
  }
  async function loadCalendar(more = false) {
    const selectedMonth = $("calendar-month").value;
    if (!/^\d{4}-\d{2}$/.test(selectedMonth)) return;
    const [y, m] = selectedMonth.split("-").map(Number);
    const end = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const query = `from=${selectedMonth}-01&to=${selectedMonth}-${end}`;
    const result = await host.api(
      `/api/calendar?${query}${more && calendar?.nextCursor ? "&cursor=" + encodeURIComponent(calendar.nextCursor) : ""}`,
    );
    if ($("calendar-month").value !== selectedMonth) return;
    calendar = { ...result, items: more ? [...calendar.items, ...result.items] : result.items };
    month = selectedMonth;
    $("calendar-coverage").replaceChildren();
    for (const c of result.holidays.coverage) {
      if (c.verified) {
        const link = node("a", `${c.year}年放假调休已核实（${c.version}）`);
        link.href = c.source;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        $("calendar-coverage").append(link);
      } else $("calendar-coverage").append(node("span", c.message));
    }
    const grid = $("calendar-grid");
    grid.replaceChildren();
    for (const day of ["一", "二", "三", "四", "五", "六", "日"])
      grid.append(node("span", day, "weekday"));
    const offset = (new Date(`${month}-01T00:00:00Z`).getUTCDay() + 6) % 7;
    for (let i = 0; i < offset; i++) grid.append(node("span"));
    for (let day = 1; day <= end; day++) {
      const date = `${month}-${String(day).padStart(2, "0")}`;
      const h = calendar.holidays.days.find((h) => h.date === date);
      const count = calendar.items.filter((e) => occurs(e, date)).length;
      const b = button("", () => {
        selectDay(date);
        if (window.matchMedia("(max-width: 750px)").matches)
          $("calendar-selected").scrollIntoView({ block: "start" });
      });
      b.className =
        "calendar-day" +
        (h?.type === "holiday" ? " holiday" : "") +
        (h?.type === "workday" ? " workday" : "") +
        (date === today() ? " is-today" : "");
      b.dataset.date = date;
      if (date === today()) b.setAttribute("aria-current", "date");
      b.setAttribute(
        "aria-label",
        `${date}${h ? " " + h.name : ""}${count ? `，有${count}项安排` : ""}`,
      );
      b.append(node("span", String(day)));
      if (h) b.append(node("small", h.name, "calendar-holiday"));
      if (count) b.append(node("small", `${count}项`, "calendar-event-count"));
      const first = calendar.items.find((e) => occurs(e, date));
      if (first) {
        b.title = first.data.title + (count > 1 ? ` 等${count}项` : "");
        b.append(node("span", first.data.title, "calendar-event-preview"));
      }
      grid.append(b);
    }
    $("calendar-more").hidden = !calendar.nextCursor;
    selectDay(
      selectedDay?.startsWith(month)
        ? selectedDay
        : today().startsWith(month)
          ? today()
          : month + "-01",
    );
  }
  async function loadNotes(more = false) {
    const query = $("notes-query").value;
    const r = await host.api(
      `/api/notes?query=${encodeURIComponent(query)}${more && notesCursor ? "&cursor=" + encodeURIComponent(notesCursor) : ""}`,
    );
    if ($("notes-query").value !== query) return;
    currentNotes = more ? [...currentNotes, ...r.items] : r.items;
    notesCursor = r.nextCursor;
    listResources($("notes-list"), currentNotes, "note");
    $("notes-count").textContent =
      `${currentNotes.length}条${notesCursor ? "（已加载，可继续加载）" : "记录"}`;
    $("notes-more").hidden = !notesCursor;
  }
  function setup(options) {
    host = options;
    $("open-calendar").addEventListener("click", () => {
      if (!host.storage()) return host.notice("请配置数据库后查看个人日历。");
      $("calendar-month").value = today().slice(0, 7);
      $("calendar-dialog").showModal();
      void loadCalendar().catch(host.error);
    });
    $("calendar-month").addEventListener("change", () => void loadCalendar().catch(host.error));
    for (const [id, delta] of [
      ["calendar-previous", -1],
      ["calendar-next", 1],
    ])
      $(id).addEventListener("click", () => {
        const d = new Date($("calendar-month").value + "-01T00:00:00Z");
        d.setUTCMonth(d.getUTCMonth() + delta);
        $("calendar-month").value = d.toISOString().slice(0, 7);
        void loadCalendar().catch(host.error);
      });
    $("calendar-today").addEventListener("click", () => {
      selectedDay = today();
      $("calendar-month").value = selectedDay.slice(0, 7);
      void loadCalendar().catch(host.error);
    });
    $("calendar-more").addEventListener("click", () => void loadCalendar(true).catch(host.error));
    $("open-notes").addEventListener("click", () => {
      $("notes-dialog").showModal();
      void loadNotes().catch(host.error);
    });
    $("notes-search").addEventListener("submit", (e) => {
      e.preventDefault();
      void loadNotes().catch(host.error);
    });
    $("notes-more").addEventListener("click", () => void loadNotes(true).catch(host.error));
  }
  window.SilverLifeAgenda = {
    setup,
    refresh,
    openEvent: (id, date) => showResource("event", id, date),
    openHealth: (id) => showResource("health", id),
  };
})();
