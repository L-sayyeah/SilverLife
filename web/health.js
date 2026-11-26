/* global window,document,crypto,URL,URLSearchParams */
(() => {
  const contexts = {
    unspecified: "测量情境未注明",
    fasting: "空腹",
    post_meal_2h: "餐后2小时",
    random: "随机",
    resting: "静息",
    after_activity: "活动后",
  };
  const sources = {
    user_report: "本人提供",
    device_report: "设备读数",
    medical_report: "检查报告",
  };
  const node = (tag, text) => {
    const n = document.createElement(tag);
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const button = (text, fn, error) => {
    const b = node("button", text);
    b.type = "button";
    b.onclick = () => {
      b.disabled = true;
      void Promise.resolve()
        .then(fn)
        .catch(error)
        .finally(() => (b.disabled = false));
    };
    return b;
  };
  function recordText(d) {
    return `${d.dateExpression} ${d.time ?? "未注明时刻"}（${d.timeZone}）\n${d.title}：${d.reading} ${d.unit}\n${contexts[d.measurementContext] ?? "情境未注明"} · ${sources[d.source] ?? "来源未注明"}${d.note ? "\n备注：" + d.note : ""}`;
  }
  function editForm(container, data, save) {
    const form = node("form"),
      inputs = {};
    for (const [key, label, type, value] of [
      ["reading", "读数", "text", data.reading],
      ["unit", "单位", "text", data.unit],
      ["dateExpression", "测量日期", "date", data.dateExpression],
      ["time", "测量时间（不知道可留空）", "time", data.time ?? ""],
      ["note", "备注（可选）", "text", data.note],
    ]) {
      const id = "health-" + crypto.randomUUID(),
        lab = node("label", label),
        input = node("input");
      lab.htmlFor = id;
      input.id = id;
      input.type = type;
      input.value = value;
      input.dataset.field = key;
      input.maxLength = key === "note" ? 1000 : 60;
      input.required = !["time", "note"].includes(key);
      inputs[key] = input;
      form.append(lab, input);
    }
    const submit = node("button", "保存修改并重新核对");
    submit.type = "submit";
    form.append(
      submit,
      button(
        "收起编辑",
        () => form.remove(),
        () => {},
      ),
    );
    form.onsubmit = (e) => {
      e.preventDefault();
      submit.disabled = true;
      const changes = Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, v.value]));
      void save(changes)
        .catch((error) => {
          let p = form.querySelector(".health-error");
          if (!p) {
            p = node("p");
            p.className = "health-error";
            p.setAttribute("role", "alert");
            form.append(p);
          }
          const failures = {
            HEALTH_UNIT_REQUIRED: "单位不适用于这类记录，请核对，例如血压用mmHg、体重用公斤或斤。",
            INVALID_HEALTH_READING: "读数格式无效，请重新核对；血压填写两个数值，例如130/80。",
            HEALTH_TIME_IN_FUTURE: "测量日期或时间在未来，请核对后重新保存。",
            ACTION_VERSION_CONFLICT: "记录已经变化，请关闭后重新打开查看。",
            AGENDA_VERSION_CONFLICT: "记录已经变化，请关闭后重新打开查看。",
          };
          p.textContent =
            failures[error.code] ?? "修改未保存，请核对单位、读数和日期，或刷新后重新打开。";
        })
        .finally(() => (submit.disabled = false));
    };
    container.append(form);
  }
  function draw(group, container) {
    const points = group.points;
    if (points.length < 2) {
      container.append(node("p", "不足两条同口径记录，暂不连线。"));
      return;
    }
    if (
      points.some((p, i) =>
        points.some(
          (other, j) =>
            i !== j &&
            p.data.dateExpression === other.data.dateExpression &&
            (!p.data.time || !other.data.time || p.data.time === other.data.time),
        ),
      )
    ) {
      container.append(node("p", "同日部分记录缺少时刻或时刻相同，先后不能确定，仅展示明细。"));
      return;
    }
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 600 180");
    svg.setAttribute("role", "img");
    svg.setAttribute(
      "aria-label",
      "按记录先后排列的实际读数，纵轴单位" + group.unit + "；完整数值见下表",
    );
    svg.classList.add("health-chart");
    const values = points.flatMap((p) => p.data.values);
    const min = Math.min(...values),
      max = Math.max(...values),
      span = max - min || 1;
    for (let series = 0; series < points[0].data.values.length; series++) {
      const line = document.createElementNS(svg.namespaceURI, "polyline");
      line.setAttribute(
        "points",
        points
          .map(
            (p, i) =>
              `${40 + (i * 520) / (points.length - 1)},${145 - ((p.data.values[series] - min) * 120) / span}`,
          )
          .join(" "),
      );
      line.setAttribute("fill", "none");
      line.setAttribute("stroke", series ? "#a34413" : "#245d99");
      line.setAttribute("stroke-width", "3");
      svg.append(line);
    }
    const text = (x, y, value) => {
      const t = document.createElementNS(svg.namespaceURI, "text");
      t.setAttribute("x", x);
      t.setAttribute("y", y);
      t.textContent = value;
      svg.append(t);
    };
    text("2", "22", String(max));
    text("2", "150", String(min));
    text("40", "175", "较早测量");
    text("470", "175", "较晚测量");
    container.append(
      svg,
      node(
        "small",
        "横轴按测量日期及时刻排序、等距展示，不代表等长时间间隔。" +
          (points[0].data.metric === "blood_pressure" ? "血压蓝线为收缩压，橙线为舒张压。" : ""),
      ),
    );
  }
  function renderTrend(trend, container, host) {
    container.append(
      node("p", `${trend.query.from} 至 ${trend.query.to} · 共 ${trend.count} 条已确认记录`),
      node("p", trend.notice),
    );
    if (!trend.count) container.append(node("p", "所选范围没有已确认记录。"));
    for (const g of trend.groups) {
      container.append(
        node(
          "h4",
          `${g.unit} · ${contexts[g.measurementContext]} · ${sources[g.source]} · ${g.timeZone}`,
        ),
      );
      draw(g, container);
      const wrap = node("div"),
        table = node("table"),
        caption = node("caption", "实际测量记录");
      wrap.className = "health-table-wrap";
      table.className = "health-table";
      table.append(caption);
      const head = node("thead"),
        hr = node("tr");
      for (const text of ["日期与时间", "读数", "操作"]) hr.append(node("th", text));
      head.append(hr);
      table.append(head);
      const body = node("tbody");
      for (const p of g.points) {
        const row = node("tr"),
          actions = node("td");
        actions.append(
          button("查看或纠正", () => window.SilverLifeAgenda.openHealth(p.id), host.error),
        );
        row.append(
          node("td", `${p.data.dateExpression} ${p.data.time ?? "时刻未注明"}`),
          node("td", `${p.data.reading} ${g.unit}`),
          actions,
        );
        body.append(row);
      }
      table.append(body);
      wrap.append(table);
      container.append(wrap);
    }
    container.append(node("small", "删除健康记录与删除原聊天分别进行。本图不提供诊断或用药建议。"));
  }
  function card(r, host) {
    const card = node("article"),
      details = node("details"),
      content = node("div");
    card.className = "agenda-card business-card health-card";
    card.dataset.resultId = r.id;
    card.append(node("h3", r.data.title));
    details.append(
      node("summary", r.kind === "health_trend" ? "查看健康记录与趋势" : "查看科普与官方来源"),
      content,
    );
    card.append(details);
    let loading = false;
    async function refresh() {
      if (loading) return;
      loading = true;
      try {
        const result = await host.api(`/api/sessions/${r.sessionId}/results/${r.id}`);
        content.replaceChildren();
        if (r.kind === "health_trend") renderTrend(result.healthTrend, content, host);
        else {
          for (const g of result.data.guides) {
            content.append(node("h4", g.title));
            const ul = node("ul");
            for (const s of g.summary) ul.append(node("li", s));
            content.append(ul, node("p", g.scope));
            const u = new URL(g.source.url);
            if (
              ["www.nhs.uk", "www.cdc.gov", "www.nia.nih.gov"].includes(u.hostname) &&
              u.protocol === "https:"
            ) {
              const a = node("a", `${g.source.publisher}：${g.source.title}`);
              a.href = u.href;
              a.target = "_blank";
              a.rel = "noopener noreferrer";
              content.append(a);
            }
            content.append(
              node(
                "small",
                `来源更新/复核：${g.source.reviewedAt}；本项目核对：${g.source.checkedAt}`,
              ),
            );
          }
          for (const m of result.data.missing) content.append(node("p", m));
        }
      } catch (error) {
        content.replaceChildren(node("p", "读取未完成，请刷新重试。"));
        host.error(error);
      } finally {
        loading = false;
      }
    }
    details.addEventListener("toggle", () => {
      if (details.open) void refresh();
    });
    if (r.kind === "health_trend") card.append(button("刷新最新记录", refresh, host.error));
    return card;
  }
  const $ = (id) => document.getElementById(id);
  const metrics = {
    blood_pressure: "血压",
    blood_glucose: "血糖",
    weight: "体重",
    sleep: "睡眠",
    activity: "运动",
  };
  let panelHost,
    version = 0,
    trendVersion = 0,
    records = [],
    cursor = null,
    initialized = false;
  const panelQuery = () => ({
    from: $("health-from").value,
    to: $("health-to").value,
    ...($("health-metric").value ? { metric: $("health-metric").value } : {}),
  });
  const queryString = (q) => new URLSearchParams(q).toString();
  function clearTrend() {
    trendVersion++;
    $("health-trend").hidden = true;
    $("health-trend").open = false;
    $("health-trend-body").replaceChildren();
  }
  function renderRecords() {
    const list = $("health-list");
    list.replaceChildren();
    if (!records.length)
      list.append(
        node("p", "这段时间没有已保存的健康记录。可以在对话中告诉我，例如“记录今天体重65公斤”。"),
      );
    for (const r of records) {
      const row = node("article");
      row.className = "health-record-row";
      row.dataset.recordId = r.id;
      row.append(
        node("h3", `${r.data.title}：${r.data.reading} ${r.data.unit}`),
        node("p", `${r.data.dateExpression} ${r.data.time ?? "未注明时刻"} · ${r.data.timeZone}`),
        node("small", `${contexts[r.data.measurementContext]} · ${sources[r.data.source]}`),
      );
      if (r.data.note)
        row.append(node("p", r.data.note.slice(0, 120) + (r.data.note.length > 120 ? "…" : "")));
      row.append(
        button("查看详情", () => window.SilverLifeAgenda.openHealth(r.id), panelHost.error),
      );
      list.append(row);
    }
  }
  async function loadRecords(more = false) {
    if (!$("health-search").reportValidity()) return;
    const current = ++version,
      q = panelQuery();
    clearTrend();
    if (!more) {
      records = [];
      cursor = null;
      $("health-list").replaceChildren();
      $("health-more").hidden = true;
    }
    $("health-status").textContent = "正在读取已保存的记录…";
    $("health-more").disabled = true;
    $("health-show-trend").disabled = !q.metric;
    $("health-trend-hint").textContent = q.metric
      ? `点击“查看趋势”可展开${metrics[q.metric]}记录。修改、删除会请你再次确认。`
      : "选择一种记录类型后可查看趋势。修改、删除会请你再次确认。";
    try {
      const result = await panelHost.api(
        `/api/health/records?${queryString({ ...q, ...(more && cursor ? { cursor } : {}) })}`,
      );
      if (current !== version || !$("health-dialog").open) return;
      records = more ? [...records, ...result.items] : result.items;
      cursor = result.nextCursor;
      renderRecords();
      $("health-more").hidden = !cursor;
      $("health-status").textContent =
        `${q.from} 至 ${q.to} · 已加载 ${records.length} 条${cursor ? "，还有更多记录" : ""}`;
    } catch (error) {
      if (current !== version || !$("health-dialog").open) return;
      $("health-status").textContent = "记录读取未完成，请刷新重试。";
      panelHost.error(error);
    } finally {
      if (current === version) $("health-more").disabled = false;
    }
  }
  async function loadTrend() {
    if (!$("health-search").reportValidity()) return;
    const q = panelQuery();
    if (!q.metric) return;
    const current = ++trendVersion,
      details = $("health-trend"),
      body = $("health-trend-body");
    details.hidden = false;
    details.open = true;
    body.replaceChildren(node("p", "正在读取实际记录…"));
    try {
      const result = await panelHost.api(`/api/health/trend?${queryString(q)}`);
      if (current !== trendVersion || !$("health-dialog").open) return;
      body.replaceChildren();
      renderTrend(result, body, panelHost);
    } catch (error) {
      if (current !== trendVersion || !$("health-dialog").open) return;
      body.replaceChildren(node("p", "趋势未能读取，请缩小日期范围或稍后重试。"));
      panelHost.error(error);
    }
  }
  function setup(options) {
    panelHost = options;
    $("open-health").addEventListener("click", () => {
      if (!panelHost.storage()) return panelHost.notice("请配置数据库后查看健康记录。");
      if (!initialized) {
        const parts = Object.fromEntries(
          new Intl.DateTimeFormat("en-CA", {
            timeZone: panelHost.zone(),
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
          })
            .formatToParts(new Date())
            .map((p) => [p.type, p.value]),
        );
        const today = `${parts.year}-${parts.month}-${parts.day}`,
          start = new Date(today + "T00:00:00Z");
        start.setUTCDate(start.getUTCDate() - 29);
        $("health-from").value = start.toISOString().slice(0, 10);
        $("health-to").value = today;
        initialized = true;
      }
      $("health-dialog").showModal();
      void loadRecords();
    });
    $("health-search").addEventListener("submit", (e) => {
      e.preventDefault();
      void loadRecords();
    });
    $("health-metric").addEventListener("change", () => void loadRecords());
    for (const id of ["health-from", "health-to"])
      $(id).addEventListener("change", () => {
        version++;
        records = [];
        cursor = null;
        clearTrend();
        $("health-list").replaceChildren();
        $("health-more").hidden = true;
        $("health-status").textContent = "日期已调整，请点击“查看记录”。";
      });
    $("health-refresh").addEventListener("click", () => void loadRecords());
    $("health-more").addEventListener("click", () => void loadRecords(true));
    $("health-show-trend").addEventListener("click", () => void loadTrend());
    $("health-add").addEventListener("click", () => {
      $("health-dialog").close();
      panelHost.compose(`帮我记录今天的${metrics[$("health-metric").value] ?? "健康数据"}：`);
    });
    $("health-dialog").addEventListener("close", () => {
      version++;
      clearTrend();
      records = [];
      cursor = null;
      $("health-list").replaceChildren();
      $("health-status").textContent = "";
    });
  }
  window.SilverLifeHealth = { recordText, editForm, card, setup };
})();
