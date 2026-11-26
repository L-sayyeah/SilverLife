/* global window,document,crypto,URL */
(() => {
  let host,
    version = 0,
    selected = null,
    activeRequestId = null,
    activeTasks = [],
    mapAvailability;
  const node = (tag, text, cls) => {
    const n = document.createElement(tag);
    if (text !== undefined) n.textContent = text;
    if (cls) n.className = cls;
    return n;
  };
  const button = (text, fn) => {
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
  };
  const source = (r) =>
    `${r.source.provider} · ID：${r.id ?? "未提供"} · 份量：${r.servings ?? "未提供"}`;
  const choiceState = (r) => {
    const task = activeTasks.find((t) => t.choiceResultId === r.id || t.formResultId === r.id);
    if (task?.needsVerification) return activeRequestId ? "preparing" : "blocked";
    if (task) return "active";
    if (activeRequestId === r.requestId) return "preparing";
    return r.taskId ? "closed" : "standalone";
  };
  function recipe(r) {
    const ui = window.SilverLifePresentation,
      card = node("section");
    card.className = "recipe-panel";
    card.append(
      node("h4", r.name),
      node("small", `${r.steps.length}个制作步骤 · 份量：${r.servings ?? "来源未提供"}`),
      node("h5", "准备食材"),
    );
    const ingredients = node("ul");
    ingredients.className = "ingredient-list";
    for (const x of r.ingredients) {
      const li = node("li");
      li.append(node("span", x.name), node("strong", x.quantity || "用量未提供"));
      ingredients.append(li);
    }
    card.append(ingredients, node("h5", "制作步骤"), ui.steps(r.steps.slice(0, 3)));
    if (r.steps.length > 3) {
      const remaining = ui.steps(r.steps.slice(3));
      remaining.start = 4;
      card.append(
        ui.disclosure(`继续查看剩余${r.steps.length - 3}步`, remaining, "remaining-steps"),
      );
    }
    if (!r.steps.length) card.append(node("p", "来源未提供制作步骤。"));
    card.append(node("small", "请核对食材与过敏原；此菜谱未验证营养和过敏安全性。"));
    card.append(ui.disclosure("查看来源与菜谱编号", node("small", source(r))));
    return card;
  }
  function render(data, container, result, alternative = 0) {
    if (data.kind === "recipes") for (const r of data.recipes) container.append(recipe(r));
    if (data.kind === "menu") {
      const labels = { breakfast: "早餐", lunch: "午餐", dinner: "晚餐" };
      for (const [index, day] of data.days.entries()) {
        const d = node(data.days.length === 1 ? "section" : "details", undefined, "menu-day");
        if (data.days.length > 1) {
          const s = node("summary", day.day);
          d.append(s);
          d.open = index === 0;
          s.append(
            node("small", day.meals.flatMap((m) => m.recipes.map((r) => r.name)).join(" · ")),
          );
        }
        for (const m of day.meals) {
          const meal = node("section", undefined, "menu-meal");
          meal.append(node("h4", labels[m.meal] || m.meal));
          for (const r of m.recipes) {
            const detail = window.SilverLifePresentation.disclosure(
              r.name,
              () => recipe(r),
              "menu-recipe",
            );
            detail
              .querySelector("summary")
              .append(node("small", `${r.steps.length}个步骤 · 点击查看食材与做法`));
            meal.append(detail);
          }
          if (!m.recipes.length) meal.append(node("p", "此餐缺少可核实菜品，请补充查询。"));
          d.append(meal);
        }
        container.append(d);
      }
      const shopping = node("ul");
      shopping.className = "shopping-list";
      for (const item of data.shoppingList) shopping.append(node("li", item));
      container.append(
        node("h4", "购物清单"),
        window.SilverLifePresentation.disclosure(`查看${data.shoppingList.length}项食材`, shopping),
      );
      if (data.unavailableRecipes?.length)
        container.append(
          node(
            "p",
            `本次未查到完整做法：${data.unavailableRecipes.join("、")}。这些菜没有加入菜单，也没有自动继续重试。`,
          ),
        );
    }
    if (data.kind === "route")
      for (const [i, a] of data.alternatives.entries()) {
        if (i !== alternative) continue;
        const panel = node("section");
        panel.className = "route-alternative";
        panel.append(
          node("h4", `方案${i + 1}`),
          window.SilverLifePresentation.metrics(a, data.mode),
        );
        const steps = node("ol");
        steps.className = "route-timeline";
        for (const leg of a.legs?.length
          ? a.legs
          : a.instructions.map((instruction) => ({ instruction }))) {
          const li = node("li"),
            info = [];
          li.dataset.mode = leg.kind || data.mode;
          li.append(
            node(
              "span",
              { walking: "步行", driving: "驾车", transit: "乘车", railway: "铁路" }[
                leg.kind || data.mode
              ],
              "route-leg-label",
            ),
          );
          li.append(node("strong", leg.instruction));
          if (leg.from || leg.to)
            li.append(node("p", `${leg.from || "上车站未提供"} → ${leg.to || "下车站未提供"}`));
          if (leg.distanceMeters != null)
            info.push(window.SilverLifePresentation.distance(leg.distanceMeters));
          if (leg.durationSeconds != null)
            info.push(window.SilverLifePresentation.duration(leg.durationSeconds));
          if (leg.stops != null) info.push(`途经${leg.stops}站`);
          if (info.length) li.append(node("small", info.join(" · ")));
          if (leg.viaStops?.length)
            li.append(
              window.SilverLifePresentation.disclosure(
                "查看沿途站点",
                node("p", leg.viaStops.join(" → ")),
              ),
            );
          steps.append(li);
        }
        if (!steps.children.length)
          panel.append(node("p", "来源没有提供分段指引，请在高德地图核实。"));
        panel.append(steps);
        if (result) panel.append(routeMap(data, result, i));
        container.append(panel);
      }
    if (data.kind === "nutrition") {
      container.append(node("p", `来源：USDA；重量口径：${data.basis ?? "未提供"}`));
      for (const f of data.foods)
        container.append(node("p", `${f.name} · FDC ID ${f.fdcId} · ${f.dataType ?? "类型未知"}`));
      const table = node("table");
      for (const value of data.values) {
        const row = node("tr");
        row.append(
          node("th", value.nutrient),
          node("td", value.values.map((x) => x ?? "缺失").join(" / ")),
          node("td", value.unit ?? "未提供单位"),
        );
        table.append(row);
      }
      container.append(
        window.SilverLifePresentation.tableFrame(table),
        node("p", "缺失值不等于0；生熟和加工状态须与实际食物一致。"),
      );
    }
    if (data.missing?.length)
      container.append(node("p", "部分字段来源未提供或尚待核对；没有补造缺失信息。"));
  }
  function routeMap(data, r, index) {
    const figure = node("figure");
    figure.className = "route-map";
    figure.hidden = true;
    mapAvailability ??= host.api("/api/maps/status").catch(() => ({ available: false }));
    void mapAvailability.then((config) => {
      figure.hidden = !config.available;
    });
    const status = node("p", "A 为出发地，B 为目的地。点击加载高德地图。"),
      load = button("加载路线地图", async () => {
        status.textContent = "正在加载地图…";
        const config = await host.api("/api/maps/status");
        if (!config.available) {
          status.textContent = "地图图片尚未配置，可使用上方路线步骤或“在高德地图查看”。";
          return;
        }
        const img = node("img");
        img.alt = `${data.origin.name}至${data.destination.name}的高德地图，A为起点，B为终点`;
        img.width = 760;
        img.height = 420;
        await new Promise((resolve) => {
          img.addEventListener(
            "load",
            () => {
              figure.prepend(img);
              status.textContent =
                "高德地图 · A 出发地 / B 目的地；仅绘制来源可用的部分线路，完整指引以上方步骤为准。";
              load.hidden = true;
              resolve();
            },
            { once: true },
          );
          img.addEventListener(
            "error",
            () => {
              status.textContent = "地图图片暂时无法加载，仍可查看完整路线步骤或打开高德导航。";
              load.textContent = "重试加载地图";
              resolve();
            },
            { once: true },
          );
          img.src = `/api/sessions/${r.sessionId}/results/${r.id}/map?alternative=${index}`;
        });
      });
    figure.append(load, status);
    status.setAttribute("role", "status");
    return figure;
  }
  async function save(r, target, alternative) {
    let dateExpression, time, reminderMinutesBefore;
    if (target === "calendar") {
      // Use an in-page form instead of browser prompts; submit creates a pending B1 card.
      const dialog = node("dialog"),
        form = node("form"),
        title = node("h3", "关联日历"),
        date = node("input"),
        clock = node("input"),
        reminder = node("input");
      date.type = "date";
      date.value = r.data.departure?.date ?? "";
      date.required = true;
      date.setAttribute("aria-label", "计划日期");
      clock.type = "time";
      clock.value = r.data.departure?.time ?? "";
      clock.setAttribute("aria-label", "计划时间（可选）");
      reminder.type = "number";
      reminder.min = "0";
      reminder.max = "10080";
      reminder.step = "1";
      reminder.placeholder = "留空不提醒，0为准时";
      reminder.setAttribute("aria-label", "提前多少分钟提醒（可选）");
      const submit = node("button", "生成确认卡");
      submit.type = "submit";
      form.append(
        title,
        node("label", "计划日期"),
        date,
        node("label", "时间（可选）"),
        clock,
        node("label", "提前多少分钟提醒（可选）"),
        reminder,
        submit,
        button("取消", () => dialog.close()),
      );
      dialog.append(form);
      document.body.append(dialog);
      dialog.addEventListener("close", () => dialog.remove(), { once: true });
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        dateExpression = date.value;
        time = clock.value || undefined;
        reminderMinutesBefore = reminder.value === "" ? undefined : Number(reminder.value);
        submit.disabled = true;
        void propose()
          .then(() => dialog.close())
          .catch(host.error)
          .finally(() => (submit.disabled = false));
      });
      dialog.showModal();
      return;
    }
    await propose();
    async function propose() {
      await host.api(`/api/sessions/${r.sessionId}/results/${r.id}/save`, "POST", {
        target,
        requestId: crypto.randomUUID(),
        ...(dateExpression ? { dateExpression } : {}),
        ...(time ? { time } : {}),
        ...(reminderMinutesBefore !== undefined ? { reminderMinutesBefore } : {}),
        alternative,
      });
      await window.SilverLifeAgenda.refresh();
      host.notice("已生成确认卡，请核对后确认保存。");
    }
  }
  function card(r) {
    if (r.kind === "history_sources") {
      const card = node("article"),
        details = node("details"),
        body = node("div");
      card.className = "agenda-card business-card history-card";
      card.dataset.resultId = r.id;
      card.append(node("h3", r.data.title));
      details.append(node("summary", "查看历史来源"), body);
      card.append(details);
      details.addEventListener("toggle", () => {
        if (!details.open) return;
        body.textContent = "正在核对来源…";
        void host
          .api(`/api/sessions/${r.sessionId}/results/${r.id}`)
          .then((result) => {
            body.replaceChildren();
            if (!result.historySources.length) body.append(node("p", "没有找到匹配的已保存对话。"));
            for (const s of result.historySources) {
              const section = node("section");
              section.append(
                node("h4", s.missing ? "原对话已删除或不可用" : s.title),
                node("small", new Date(s.createdAt).toLocaleString("zh-CN")),
              );
              if (!s.missing) section.append(node("p", s.content + (s.truncated ? "…" : "")));
              body.append(section);
            }
            body.append(node("small", "这里只引用当时的用户原话，不代表当前偏好或权限。"));
          })
          .catch((error) => {
            body.textContent = "来源读取未完成，请收起后重试。";
            host.error(error);
          });
      });
      return card;
    }
    if (r.kind === "health_trend" || r.kind === "health_knowledge")
      return window.SilverLifeHealth.card(r, host);
    if (r.data.kind === "task_form") return formCard(r);
    if (r.data.kind === "place_choices") return placeCard(r);
    const d = r.data,
      card = node("article");
    card.className = "agenda-card business-card";
    card.dataset.kind = d.kind;
    if (d.kind === "recipes") card.dataset.recipeCount = String(d.recipes.length);
    card.dataset.resultId = r.id;
    card.dataset.stale = String(r.stale);
    card.append(
      node("h3", d.kind === "recipes" && d.recipes.length === 1 ? d.recipes[0].name : d.title),
    );
    if (r.stale) card.append(node("p", "历史路线：起终点或交通方式已变更，请使用最新路线。"));
    if (d.constraints)
      card.append(
        node(
          "p",
          `${d.constraints.peopleCount}人 · 过敏原：${d.constraints.allergies.join("、") || "未提供"} · 忌口：${d.constraints.avoidItems.join("、") || "未提供"}`,
          "card-meta",
        ),
      );
    if (d.constraints?.preferences?.length)
      card.append(
        node("p", `制作要求：${d.constraints.preferences.join("、")}`, "card-preferences"),
      );
    if (d.kind === "recipes" && d.recipes.length !== 1)
      card.append(node("p", d.recipes.map((x) => x.name).join("、") || "没有可核实的匹配菜谱"));
    if (d.kind === "menu")
      card.append(
        node(
          "p",
          `${d.days.length}天菜单 · ${d.shoppingList.length}项购物清单 · 来源：HowToCook`,
          "card-meta",
        ),
      );
    if (d.kind === "route")
      card.append(
        node(
          "p",
          `来源：高德 · 查询于 ${new Date(r.createdAt).toLocaleString("zh-CN")}`,
          "card-meta",
        ),
      );
    let summaryMetrics;
    if (d.kind === "route" && d.alternatives[0]) {
      summaryMetrics = window.SilverLifePresentation.metrics(d.alternatives[0], d.mode);
      card.append(summaryMetrics);
    }
    if (d.kind === "route" && d.departure)
      card.append(
        node(
          "p",
          `计划出发：${d.departure.date ?? "日期待定"} ${d.departure.time ?? "时刻未指定"}。班次和运营安排请在出发前核实。`,
        ),
      );
    const details = node("details"),
      content = node("div");
    let alternative = 0,
      fullData;
    details.append(
      node(
        "summary",
        d.kind === "route"
          ? "展开路线与方案"
          : d.kind === "menu"
            ? "展开菜单、做法与购物清单"
            : "展开完整详情",
      ),
      content,
    );
    details.addEventListener("toggle", () => {
      if (!details.open || details.dataset.loaded) return;
      details.dataset.loaded = "loading";
      content.textContent = "正在读取详情…";
      void host
        .api(`/api/sessions/${r.sessionId}/results/${r.id}`)
        .then((result) => {
          content.replaceChildren();
          fullData = result.data;
          render(fullData, content, r, alternative);
          details.dataset.loaded = "yes";
        })
        .catch((e) => {
          delete details.dataset.loaded;
          content.textContent = "读取失败，请合上后重试。";
          host.error(e);
        });
    });
    card.append(details);
    if (d.kind === "route" && d.alternatives.length > 1) {
      const label = node("label", "选择路线方案", "route-choice"),
        select = node("select");
      select.setAttribute("aria-label", "选择路线方案");
      for (let i = 0; i < d.alternatives.length; i++) {
        const a = d.alternatives[i],
          opt = node(
            "option",
            `方案${i + 1} · ${window.SilverLifePresentation.duration(a.durationSeconds)} · ${window.SilverLifePresentation.distance(a.distanceMeters)}`,
          );
        opt.value = String(i);
        select.append(opt);
      }
      select.addEventListener("change", () => {
        alternative = Number(select.value);
        const next = window.SilverLifePresentation.metrics(d.alternatives[alternative], d.mode);
        summaryMetrics.replaceWith(next);
        summaryMetrics = next;
        if (fullData) {
          content.replaceChildren();
          render(fullData, content, r, alternative);
        }
      });
      label.append(select);
      details.before(label);
    }
    const actions = node("div", undefined, "agenda-card-actions business-card-actions");
    if (d.kind === "route") {
      try {
        const url = new URL(d.mapUrl);
        if (url.origin === "https://uri.amap.com" && url.pathname === "/navigation") {
          const a = node("a", "在高德地图查看");
          a.href = url.href;
          a.target = "_blank";
          a.rel = "noopener noreferrer";
          actions.append(a);
        }
      } catch {
        /* untrusted URLs are never linked */
      }
    }
    if (["recipes", "menu", "route"].includes(d.kind)) {
      actions.append(
        button(d.kind === "route" ? "调整路线" : "换菜 / 调整条件", () =>
          host.compose(
            d.kind === "route"
              ? "请调整这条路线，新的起点是："
              : `请调整${d.title}（结果ID：${r.id}），保留过敏原和忌口，我想换成：`,
          ),
        ),
      );
      if (host.session()?.persistent && !r.stale) {
        actions.append(
          button("申请保存备忘录", () => save(r, "note", alternative)),
          button("关联日历", () => save(r, "calendar", alternative)),
        );
      }
    }
    if (actions.children.length) card.append(actions);
    return card;
  }
  async function refresh() {
    const current = ++version,
      s = host.session();
    if (!s) return;
    const data = await host.api(`/api/sessions/${s.id}/results`);
    if (current !== version || host.session()?.id !== s.id) return;
    activeTasks = data.tasks;
    activeRequestId = data.activeRequestId ?? null;
    const existing = new Map(
      [...document.querySelectorAll(".business-card")].map((n) => [n.dataset.resultId, n]),
    );
    for (const n of document.querySelectorAll(".message-results")) n.replaceChildren();
    for (const r of data.items) {
      // Old failed searches stay in storage but do not render as empty, saveable cards.
      if (r.data.kind === "recipes" && !r.data.recipes.length) continue;
      const mount = host.mount(r),
        old = existing.get(r.id);
      if (mount)
        mount.append(
          old &&
            old.dataset.stale === String(r.stale) &&
            (!["place_choices", "task_form"].includes(r.data.kind) ||
              old.dataset.choiceState === choiceState(r))
            ? old
            : card(r),
        );
    }
    let tasks = document.getElementById("task-list");
    if (!tasks) {
      tasks = node("section");
      tasks.id = "task-list";
      tasks.setAttribute("aria-label", "待处理任务");
      document.getElementById("workflow-mode-label").parentElement.before(tasks);
    }
    tasks.replaceChildren();
    if (
      selected &&
      !data.tasks.some((t) => t.runId === selected.runId && t.revision === selected.revision)
    )
      selected = null;
    for (const task of data.tasks) {
      const c = node("details");
      c.append(
        node(
          "summary",
          `${task.workflowId === "meal-planning" ? "菜单规划" : task.workflowId === "trip-planning" || task.choiceResultId ? "出行规划" : task.formResultId ? "补充信息" : task.workflowId} · ${task.status === "running" && activeRequestId ? "处理中" : task.needsVerification ? "需要核查" : task.paused ? "已暂停" : "等待补充"}`,
        ),
        node("p", task.prompt || "步骤结果尚未确认，不会自动重放。"),
      );
      if (!task.needsVerification)
        c.append(
          button("继续此任务", () => {
            selected = { runId: task.runId, revision: task.revision };
            document.getElementById("workflow-mode").value = "resume";
            host.compose("", false);
            host.notice("已选择此任务，请输入补充信息并发送。后续普通消息默认作为新任务。");
          }),
          button("暂停", () => control(task, "pause")),
          button("取消任务", () => control(task, "cancel")),
        );
      tasks.append(c);
    }
    async function control(task, action) {
      await host.api(`/api/sessions/${s.id}/tasks/${task.runId}`, "POST", {
        revision: task.revision,
        action,
      });
      if (selected?.runId === task.runId) selected = null;
      await refresh();
    }
  }
  function placeCard(r) {
    const d = r.data,
      c = node("article");
    c.className = "agenda-card business-card place-card";
    c.dataset.resultId = r.id;
    c.dataset.stale = String(r.stale);
    c.dataset.choiceState = choiceState(r);
    if (["preparing", "blocked"].includes(c.dataset.choiceState)) {
      c.append(
        node("h3", "确认地点"),
        node(
          "p",
          c.dataset.choiceState === "preparing"
            ? "正在准备地点选项，请稍候…"
            : "这一步的结果尚未确认，请先从任务卡核查状态。",
        ),
      );
      return c;
    }
    if (c.dataset.choiceState === "closed") {
      c.append(
        node("h3", "已结束的地点选择"),
        node("p", "此选项属于此前的出行任务。请查看后续路线，或直接告诉我新的出行需求。"),
      );
      return c;
    }
    c.append(
      node("h3", "请确认您要去的地点"),
      node("p", "按名称和地址选择即可，我会自动查找位置。也可以直接告诉我校区、出入口或附近地标。"),
    );
    let origin = d.origins.length === 1 ? d.origins[0] : null,
      destination = d.destinations.length === 1 ? d.destinations[0] : null;
    const selectedText = node("p"),
      go = button("按所选地点规划路线", async () => {
        const task = activeTasks.find((t) => t.choiceResultId === r.id && !t.needsVerification);
        const mode = { walking: "步行", driving: "开车", transit: "公交或地铁" }[d.request.mode];
        selected = null;
        await host.submit(
          `从${origin.name}${origin.address ? `（${origin.address}）` : ""}出发，到${destination.name}${destination.address ? `（${destination.address}）` : ""}，${mode}。${d.departure?.date ? `计划${d.departure.date} ${d.departure.time ?? ""}出发。` : ""}`,
          task
            ? {
                workflowTask: { runId: task.runId, revision: task.revision },
                workflowSelection: {
                  resultId: r.id,
                  originId: origin.id,
                  destinationId: destination.id,
                },
              }
            : undefined,
        );
      });
    const update = () => {
      selectedText.textContent = `出发地：${origin?.name ?? "请选择"}；目的地：${destination?.name ?? "请选择"}`;
      go.disabled = !origin || !destination;
    };
    for (const [role, label, list, query] of [
      ["origin", "出发地", d.origins, d.request.origin],
      ["destination", "目的地", d.destinations, d.request.destination],
    ]) {
      const group = node("section");
      group.className = "place-options";
      group.append(node("h4", `${label}：${query}`));
      if (!list.length)
        group.append(
          node("p", `暂未找到「${query}」。请补充所在城市、校区、出入口或附近地标。`),
          button("补充地址", () => {
            const task = activeTasks.find((t) => t.choiceResultId === r.id && !t.needsVerification);
            if (task) selected = { runId: task.runId, revision: task.revision };
            host.compose(`${label}改为：`);
          }),
        );
      for (const p of list) {
        const b = button(`${p.name}${p.address ? ` · ${p.address}` : ""}`, () => {
          if (role === "origin") origin = p;
          else destination = p;
          for (const x of group.querySelectorAll("button"))
            x.setAttribute("aria-pressed", String(x === b));
          update();
        });
        b.className = "place-option";
        b.setAttribute("aria-pressed", String(list.length === 1));
        group.append(b);
      }
      c.append(group);
    }
    c.append(selectedText, go);
    update();
    return c;
  }
  function formCard(r) {
    const c = node("article"),
      d = r.data;
    c.className = "agenda-card business-card task-form-card";
    c.dataset.resultId = r.id;
    c.dataset.stale = String(r.stale);
    c.dataset.choiceState = choiceState(r);
    c.append(node("h3", d.title));
    if (["preparing", "blocked"].includes(c.dataset.choiceState)) {
      c.append(
        node(
          "p",
          c.dataset.choiceState === "preparing"
            ? "正在准备信息表，请稍候…"
            : "这一步的结果尚未确认，请先从任务卡核查状态。",
        ),
      );
      return c;
    }
    if (c.dataset.choiceState !== "active") {
      c.append(node("p", "这张信息表已提交或结束。请查看后续结果，需要调整时直接告诉我。"));
      return c;
    }
    c.append(node("p", "补充下面几项即可继续，已知内容已填好。"));
    const form = node("form"),
      table = node("table"),
      body = node("tbody"),
      controls = new Map();
    table.className = "task-input-table";
    for (const f of d.fields) {
      const row = node("tr"),
        label = node("label", f.label + (f.required ? "" : "（可选）")),
        th = node("th"),
        td = node("td");
      const control = node(
        f.type === "select"
          ? "select"
          : f.key === "content" || f.key === "description"
            ? "textarea"
            : "input",
      );
      control.id = `field-${r.id}-${f.key}`;
      label.htmlFor = control.id;
      control.name = f.key;
      control.required = f.required;
      if (f.type === "select") {
        const empty = node("option", "请选择");
        empty.value = "";
        control.append(empty);
        for (const o of f.options ?? []) {
          const option = node("option", o.label);
          option.value = o.value;
          control.append(option);
        }
      } else if (control.tagName === "INPUT")
        control.type =
          f.type === "date" && f.value && !/^\d{4}-\d{2}-\d{2}$/u.test(f.value)
            ? "text"
            : f.type === "number"
              ? "number"
              : f.type === "date"
                ? "date"
                : f.type === "time" && (!f.value || /^\d{2}:\d{2}$/u.test(f.value))
                  ? "time"
                  : "text";
      if (f.value !== undefined) control.value = f.value;
      if (control.tagName !== "SELECT") control.maxLength = 2000;
      controls.set(f.key, control);
      th.append(label);
      td.append(control);
      row.append(th, td);
      body.append(row);
    }
    table.append(body);
    const submit = node("button", "提交并继续");
    submit.type = "submit";
    form.append(
      table,
      submit,
      button("稍后再填", () => host.compose("", false)),
    );
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (!form.reportValidity()) return;
      const task = activeTasks.find((t) => t.formResultId === r.id && !t.needsVerification);
      if (!task) {
        host.notice("表格状态已更新，请刷新后查看。");
        return;
      }
      const values = Object.fromEntries([...controls].map(([key, n]) => [key, n.value]));
      const summary = d.fields
        .map(
          (f) =>
            `${f.label}：${f.options?.find((o) => o.value === values[f.key])?.label ?? (values[f.key] || "未填写")}`,
        )
        .join("；");
      submit.disabled = true;
      void host
        .submit(`已填写${d.title}：${summary}`, {
          workflowTask: { runId: task.runId, revision: task.revision },
          formSubmission: { resultId: r.id, values },
        })
        .catch(host.error)
        .finally(() => (submit.disabled = false));
    });
    c.append(form, node("p", "提交后继续查询；如需保存日历或备忘录，还会请您确认。"));
    return c;
  }
  window.SilverLifePlanning = {
    setup(options) {
      host = options;
    },
    refresh,
    selection() {
      const s = selected;
      selected = null;
      return s;
    },
    reset() {
      selected = null;
      activeTasks = [];
      activeRequestId = null;
      version++;
      document.getElementById("task-list")?.replaceChildren();
    },
  };
})();
