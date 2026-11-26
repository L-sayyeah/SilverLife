/* global window, document, URL */
(() => {
  const node = (tag, text, cls) => {
    const e = document.createElement(tag);
    if (text !== undefined) e.textContent = text;
    if (cls) e.className = cls;
    return e;
  };
  function disclosure(label, content, cls = "content-disclosure", openLabel) {
    const d = node("details", undefined, cls);
    const summary = node("summary", label);
    d.append(summary);
    if (typeof content !== "function") d.append(content);
    d.addEventListener("toggle", () => {
      if (d.open && typeof content === "function") {
        d.append(content());
        content = null;
      }
      if (openLabel) summary.textContent = d.open ? openLabel : label;
    });
    return d;
  }
  function inline(parent, value) {
    // Render a small Markdown subset using DOM nodes. HTML and images stay text.
    const pattern = /\*\*([^*\n]+)\*\*|`([^`\n]+)`|(!?)\[([^\]\n]+)\]\(([^\s)]+)\)/gu;
    let offset = 0;
    for (const match of value.matchAll(pattern)) {
      parent.append(document.createTextNode(value.slice(offset, match.index)));
      if (match[1]) {
        const strong = node("strong");
        inline(strong, match[1]);
        parent.append(strong);
      } else if (match[2]) parent.append(node("code", match[2]));
      else {
        let url;
        try {
          url = new URL(match[5]);
        } catch {
          /* Invalid URLs remain readable text. */
        }
        if (!match[3] && url && ["https:", "http:"].includes(url.protocol)) {
          const link = node("a", match[4]);
          link.href = url.href;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          parent.append(link);
        } else parent.append(document.createTextNode(match[0]));
      }
      offset = match.index + match[0].length;
    }
    parent.append(document.createTextNode(value.slice(offset)));
  }
  const cells = (line) =>
    line
      .trim()
      .replace(/^\||(?<!\\)\|$/gu, "")
      .split(/(?<!\\)\|/u)
      .map((s) => s.trim().replace(/\\\|/gu, "|"));
  const separator = (line) => cells(line).every((s) => /^:?-{3,}:?$/u.test(s));
  function tableFrame(table) {
    const frame = node("div", undefined, "table-scroll");
    frame.tabIndex = 0;
    frame.setAttribute("role", "region");
    frame.setAttribute("aria-label", "表格，内容较宽时可左右滑动");
    frame.append(table);
    return frame;
  }
  function prose(text) {
    const root = node("div", undefined, "readable-prose");
    let list = null,
      paragraph = null;
    const lines = String(text).replace(/\r\n?/gu, "\n").split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*```/u.test(line)) {
        const code = [];
        while (++i < lines.length && !/^\s*```/u.test(lines[i])) code.push(lines[i]);
        const pre = node("pre");
        pre.append(node("code", code.join("\n")));
        root.append(pre);
        list = paragraph = null;
        continue;
      }
      if (line.includes("|") && lines[i + 1]?.includes("|") && separator(lines[i + 1])) {
        const table = node("table"),
          head = node("thead"),
          body = node("tbody"),
          columns = cells(line);
        const row = (values, header = false) => {
          const tr = node("tr");
          for (const value of values) {
            const cell = node(header ? "th" : "td");
            if (header) cell.scope = "col";
            inline(cell, value);
            tr.append(cell);
          }
          return tr;
        };
        head.append(row(columns, true));
        i++;
        while (lines[i + 1]?.trim() && lines[i + 1].includes("|"))
          body.append(row(cells(lines[++i])));
        table.append(head, body);
        root.append(tableFrame(table));
        list = paragraph = null;
        continue;
      }
      if (!line.trim()) {
        list = null;
        paragraph = null;
        continue;
      }
      const ordered = /^\s*(?:\d+\\?[.)]\s+|\d+、\s*)/u.test(line),
        marker = ordered ? /^\s*(?:\d+\\?[.)]\s+|\d+、\s*)/u : /^\s*[-*+]\s+/u;
      if (marker.test(line)) {
        if (!list || list.tagName !== (ordered ? "OL" : "UL")) {
          list = node(ordered ? "ol" : "ul");
          if (ordered) list.start = Number(line.trim().match(/^\d+/u)[0]);
          root.append(list);
        }
        const item = node("li");
        inline(item, line.replace(marker, ""));
        list.append(item);
        paragraph = null;
      } else {
        list = null;
        if (/^#{1,6}\s/u.test(line)) {
          const heading = node("h4");
          inline(heading, line.replace(/^#{1,6}\s+/u, ""));
          root.append(heading);
          paragraph = null;
        } else if (/^\s*>\s?/u.test(line)) {
          const quote = node("blockquote");
          inline(quote, line.replace(/^\s*>\s?/u, ""));
          root.append(quote);
          paragraph = null;
        } else if (/^\s*(?:---+|\*\*\*+)\s*$/u.test(line)) {
          root.append(node("hr"));
          paragraph = null;
        } else {
          if (!paragraph) {
            paragraph = node("p");
            root.append(paragraph);
          } else paragraph.append(document.createTextNode("\n"));
          inline(paragraph, line);
        }
      }
    }
    return root;
  }
  function compactText(text, limit = 260) {
    if (text.length <= limit) return prose(text);
    const root = node("div", undefined, "compact-content");
    root.append(
      node("p", text.slice(0, limit) + "…", "content-preview"),
      disclosure("展开完整内容", () => prose(text), "content-disclosure", "收起完整内容"),
    );
    return root;
  }
  function reply(text, fold = true) {
    if (!fold || text.length <= 1800) return prose(text);
    const root = node("div", undefined, "folded-reply"),
      preview = node("div", undefined, "reply-preview");
    preview.append(prose(text.slice(0, 600) + "…"));
    root.append(
      preview,
      disclosure("展开完整回复", () => prose(text), "reply-continuation", "收起完整回复"),
    );
    return root;
  }
  const distance = (n) =>
    n === null || n === undefined
      ? "距离未提供"
      : n >= 1000
        ? `${(n / 1000).toFixed(1)}公里`
        : `${Math.round(n)}米`;
  const duration = (n) => {
    if (n === null || n === undefined) return "耗时未提供";
    const m = Math.ceil(n / 60);
    return m < 60 ? `${m}分钟` : `${Math.floor(m / 60)}小时${m % 60 ? `${m % 60}分钟` : ""}`;
  };
  function metrics(a, mode) {
    const list = node("dl", undefined, "route-metrics");
    const values = [
      ["预计用时", duration(a.durationSeconds)],
      ["全程", distance(a.distanceMeters)],
      ["步行", a.walkingMeters == null ? "未提供" : distance(a.walkingMeters)],
      ["换乘", a.transfers == null ? "未提供" : `${a.transfers}次`],
    ];
    for (const [label, value] of mode && mode !== "transit" ? values.slice(0, 2) : values) {
      const cell = node("div");
      cell.append(node("dt", label), node("dd", value));
      list.append(cell);
    }
    return list;
  }
  function steps(values, cls = "recipe-steps") {
    const list = node("ol", undefined, cls);
    for (const text of values) {
      const li = node("li");
      li.append(compactText(text, 240));
      list.append(li);
    }
    return list;
  }
  window.SilverLifePresentation = {
    node,
    disclosure,
    prose,
    reply,
    tableFrame,
    compactText,
    distance,
    duration,
    metrics,
    steps,
  };
})();
