/* global window, document, crypto, createImageBitmap */
(() => {
  const $ = (id) => document.getElementById(id);
  const drafts = new Map();
  const preparing = new Set();
  let current = null;
  let disabled = true;
  const maxBytes = 1536 * 1024;
  const changed = () => {
    renderDraft();
    window.dispatchEvent(new window.Event("silverlife-images-change"));
  };
  function preview(src, name) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "image-preview-button";
    button.setAttribute("aria-label", `放大查看图片：${name}`);
    const img = document.createElement("img");
    img.src = src;
    img.alt = name;
    img.loading = "lazy";
    button.append(img);
    button.addEventListener("click", () => {
      $("image-viewer-image").src = src;
      $("image-viewer-image").alt = name;
      $("image-viewer-name").textContent = name;
      $("image-viewer").showModal();
    });
    return button;
  }
  function renderDraft() {
    const host = $("image-drafts");
    host.replaceChildren();
    const images = drafts.get(current) ?? [];
    host.hidden = !images.length && !preparing.has(current);
    for (const image of images) {
      const item = document.createElement("div");
      item.className = "image-draft";
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "text-button";
      remove.textContent = "移除";
      remove.setAttribute("aria-label", `移除图片：${image.name}`);
      remove.addEventListener("click", () => {
        drafts.set(
          current,
          images.filter((x) => x.id !== image.id),
        );
        changed();
      });
      item.append(preview(image.dataUrl, image.name), remove);
      host.append(item);
    }
    if (preparing.has(current)) {
      const text = document.createElement("p");
      text.textContent = "正在准备图片…";
      host.append(text);
    }
    $("add-image").disabled = disabled || preparing.has(current) || images.length >= 3;
  }
  async function convert(file) {
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type))
      throw new Error("请选择照片或截图（JPG、PNG、WebP）。");
    if (file.size > 15 * 1024 * 1024) throw new Error("这张图片超过15MB，请先缩小后再选择。");
    const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    try {
      if (bitmap.width * bitmap.height > 40_000_000)
        throw new Error("图片尺寸太大，请截取需要查看的部分。");
      const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      let dataUrl = canvas.toDataURL("image/jpeg", 0.88);
      if (dataUrl.length > (maxBytes * 4) / 3 + 24) dataUrl = canvas.toDataURL("image/jpeg", 0.7);
      if (dataUrl.length > (maxBytes * 4) / 3 + 24)
        throw new Error("图片仍然太大，请截取需要查看的部分。");
      return {
        id: crypto.randomUUID(),
        name: file.name.replace(/[\p{Cc}/\\]/gu, "_").slice(0, 120) || "照片.jpg",
        dataUrl,
      };
    } finally {
      bitmap.close();
    }
  }
  $("add-image").addEventListener("click", () => {
    if (!current) {
      window.dispatchEvent(new window.Event("silverlife-images-need-session"));
      return;
    }
    $("image-input").click();
  });
  $("image-input").addEventListener("change", () => {
    const sessionId = current;
    const files = [...$("image-input").files];
    $("image-input").value = "";
    if (!sessionId || preparing.has(sessionId) || !files.length) return;
    const count = (drafts.get(sessionId) ?? []).length;
    if (count + files.length > 3) {
      $("image-status").textContent = "每次最多发送3张图片，请减少选择。";
      return;
    }
    preparing.add(sessionId);
    changed();
    void (async () => {
      try {
        const added = [];
        for (const file of files) added.push(await convert(file));
        drafts.set(sessionId, [...(drafts.get(sessionId) ?? []), ...added]);
        if (current === sessionId)
          $("image-status").textContent = "图片已准备好，输入问题后发送，也可以只发图片。";
      } catch (error) {
        if (current === sessionId)
          $("image-status").textContent = error.message || "图片打不开，请换一张照片。";
      } finally {
        preparing.delete(sessionId);
        changed();
      }
    })();
  });
  $("image-viewer").addEventListener("close", () => $("image-viewer-image").removeAttribute("src"));
  window.SilverLifeImages = {
    select(sessionId) {
      current = sessionId;
      $("image-status").textContent = "每次最多3张，发送前可移除；图片会交给当前模型分析。";
      renderDraft();
    },
    needsSession() {
      $("image-status").textContent =
        "请先选择对话；存储连接失败时，可以点击“开启临时聊天”后添加图片。";
    },
    setDisabled(value) {
      disabled = value;
      renderDraft();
    },
    isPreparing() {
      return preparing.has(current);
    },
    selected() {
      return [...(drafts.get(current) ?? [])];
    },
    clear(sessionId) {
      drafts.delete(sessionId);
      if (current === sessionId) changed();
    },
    render(images, sessionId) {
      const host = document.createElement("div");
      host.className = "message-images";
      for (const image of images) {
        if (!/^[a-f0-9-]{36}$/.test(image.id)) continue;
        const src = image.dataUrl?.startsWith("data:image/jpeg;base64,")
          ? image.dataUrl
          : `/api/sessions/${encodeURIComponent(sessionId)}/images/${image.id}`;
        host.append(preview(src, image.name));
      }
      return host;
    },
  };
})();
