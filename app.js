/* global marked, DOMPurify */
(() => {
  "use strict";

  const STATUS_LABELS = { awaiting: "待回复", replied: "已回复", acceptance: "待验收", rejected: "已拒绝", closed: "已关闭" };
  const MARK_COLORS = { blue: "蓝", orange: "橙", aqua: "青" };
  const REPO = "Jsheng2019/gitcode-requirements";
  const BRANCH = "main";
  const GITHUB_USER = "https://api.github.com/user";
  const ANNOTATIONS_API = `https://api.github.com/repos/${REPO}/contents/data/annotations.json`;
  const TOKEN_URL = "https://github.com/settings/personal-access-tokens/new";
  const TOKEN_KEY = "gitcode-requirements.token";
  const LOGIN_KEY = "gitcode-requirements.login";
  const CLAMP_HEIGHT = 420;

  const state = {
    status: "all",
    label: "",
    query: "",
    sort: "created_at",
    dir: "desc",
    annotations: { issues: {} },
    token: readSetting(TOKEN_KEY),
    login: readSetting(LOGIN_KEY),
    current: null,
  };
  let data = null;
  let followedLabels = new Set();
  const detailCache = new Map();

  const byId = (id) => document.getElementById(id);
  const tabsEl = byId("tabs");
  const labelEl = byId("label");
  const rowsEl = byId("rows");
  const resultEl = byId("result");
  const noticeEl = byId("notice");
  const tableEl = document.querySelector(".req-table");
  const sheetEl = byId("sheet");
  const sheetBodyEl = byId("sheet-body");

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function readSetting(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  function writeSetting(key, value) {
    try {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    } catch {
      // Storage can be unavailable in a private window; the page still works without it.
    }
  }

  async function fetchJSON(url, options, timeout) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  function describeHttp(status) {
    const reasons = {
      401: "令牌无效",
      403: "令牌不可用，或没有这个仓库的写入权限",
      404: "找不到标注文件，或令牌没有这个仓库的访问权限",
    };
    return reasons[status] || `GitHub 返回了 ${status}`;
  }

  function friendly(error) {
    if (error.name === "AbortError") return "连接 GitHub 超时，请检查网络";
    if (error instanceof TypeError) return "无法连接 GitHub，请检查网络";
    return error.message;
  }

  function nowText() {
    return new Date().toLocaleString("sv-SE", { timeZone: "Asia/Shanghai" }).slice(0, 16);
  }

  function setStatus(node, text, isError) {
    node.textContent = text;
    node.classList.toggle("is-error", Boolean(isError));
  }

  // Annotations are stored in data/annotations.json inside this site's own repository.

  function toBase64(text) {
    const bytes = new TextEncoder().encode(text);
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  }

  function fromBase64(text) {
    const binary = atob(text.replace(/\s/g, ""));
    return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
  }

  function normalizeAnnotations(data) {
    const issues = {};
    const records = data && typeof data.issues === "object" ? data.issues : {};
    for (const [number, record] of Object.entries(records)) {
      if (!record || typeof record !== "object") continue;
      issues[number] = {
        label: typeof record.label === "string" ? record.label : "",
        note: typeof record.note === "string" ? record.note : "",
        color: record.color in MARK_COLORS ? record.color : "blue",
        updated_at: typeof record.updated_at === "string" ? record.updated_at : "",
        updated_by: typeof record.updated_by === "string" ? record.updated_by : "",
      };
    }
    return { issues };
  }

  async function readAnnotations(token) {
    const response = await fetchJSON(
      ANNOTATIONS_API,
      { headers: token ? { Authorization: `Bearer ${token}` } : {}, cache: "no-store" },
      token ? 15000 : 6000,
    );
    if (response.status === 404) return { sha: null, data: { issues: {} } };
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const file = await response.json();
    return { sha: file.sha, data: normalizeAnnotations(JSON.parse(fromBase64(file.content))) };
  }

  // The copy served with the page shows at once, and can lag behind the saved annotations by several minutes.
  async function servedAnnotations() {
    try {
      const response = await fetchJSON("data/annotations.json", { cache: "no-cache" }, 6000);
      if (response.ok) return normalizeAnnotations(await response.json());
    } catch {
      // A missing copy leaves the page without annotations until the GitHub API answers.
    }
    return { issues: {} };
  }

  // The GitHub API answers with the newest annotations; it is only unreachable or slow.
  async function loadAnnotations() {
    try {
      return (await readAnnotations(state.token)).data;
    } catch {
      return null;
    }
  }

  async function writeAnnotation(number, record) {
    // Someone else may save in between: re-read and apply this change on top of theirs.
    for (let attempt = 0; attempt < 3; attempt++) {
      const file = await readAnnotations(state.token);
      if (record) file.data.issues[number] = record;
      else delete file.data.issues[number];
      const response = await fetchJSON(
        ANNOTATIONS_API,
        {
          method: "PUT",
          headers: { Authorization: `Bearer ${state.token}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            message: record ? `Annotate #${number}` : `Remove annotation for #${number}`,
            content: toBase64(JSON.stringify(file.data, null, 1) + "\n"),
            branch: BRANCH,
            ...(file.sha ? { sha: file.sha } : {}),
          }),
        },
        20000,
      );
      if (response.ok) {
        state.annotations = file.data;
        return;
      }
      if (response.status !== 409 && response.status !== 422) throw new Error(describeHttp(response.status));
    }
    throw new Error("标注刚被别人改动，请再试一次");
  }

  async function fetchLogin(token) {
    const response = await fetchJSON(GITHUB_USER, { headers: { Authorization: `Bearer ${token}` } }, 10000);
    if (!response.ok) throw new Error(describeHttp(response.status));
    return (await response.json()).login;
  }

  async function ensureLogin() {
    if (state.login) return;
    state.login = await fetchLogin(state.token);
    writeSetting(LOGIN_KEY, state.login);
  }

  function annotationOf(number) {
    return state.annotations.issues[number] || null;
  }

  function markChip(record) {
    const chip = el("span", "mark");
    chip.style.setProperty("--mark", `var(--mark-${record.color})`);
    chip.append(el("i"), record.label);
    return chip;
  }

  // Rendered Markdown

  function renderMarkdown(container, markdown) {
    const template = document.createElement("template");
    template.innerHTML = DOMPurify.sanitize(marked.parse(markdown, { gfm: true }), {
      USE_PROFILES: { html: true },
    });
    const content = template.content;
    for (const img of content.querySelectorAll("img")) {
      const link = el("a", "attachment");
      link.href = img.getAttribute("src") || "#";
      link.title = link.href;
      const needsLogin = /(?:gitcode|atomgit)\.com$/.test(link.hostname);
      link.textContent = needsLogin ? "图片附件（需登录 GitCode 查看）" : "图片附件";
      img.replaceWith(link);
    }
    for (const table of content.querySelectorAll("table")) {
      const wrap = el("div", "table-wrap");
      table.replaceWith(wrap);
      wrap.append(table);
    }
    for (const link of content.querySelectorAll("a[href]")) {
      link.target = "_blank";
      link.rel = "noopener noreferrer";
    }
    container.append(content);
  }

  function clampLongBlocks(container) {
    for (const block of container.querySelectorAll(".reply .md:not(.measured)")) {
      block.classList.add("measured");
      if (block.scrollHeight <= CLAMP_HEIGHT) continue;
      const button = el("button", "expand", "展开全文");
      button.type = "button";
      button.setAttribute("aria-expanded", "false");
      button.addEventListener("click", () => {
        const open = button.getAttribute("aria-expanded") === "true";
        block.classList.toggle("clamp", open);
        button.setAttribute("aria-expanded", String(!open));
        button.textContent = open ? "展开全文" : "收起";
      });
      block.classList.add("clamp");
      block.after(button);
    }
  }

  // Requirements table

  function statusBadge(issue) {
    return el("span", `status status-${issue.status}`, STATUS_LABELS[issue.status]);
  }

  function buildRow(issue) {
    const row = el("tr", "row");
    row.dataset.status = issue.status;
    row.dataset.number = issue.number;
    row.title = issue.title;
    const record = annotationOf(issue.number);

    const titleButton = el("button", "title-btn");
    titleButton.type = "button";
    if (record) {
      const dot = el("span", "title-dot");
      dot.style.setProperty("--mark", record.label ? `var(--mark-${record.color})` : "var(--line-strong)");
      titleButton.append(dot);
    }
    titleButton.append(el("span", "num", `#${issue.number}`), el("span", "title-text", issue.title));
    const sub = [STATUS_LABELS[issue.status], issue.author, issue.reply_count ? `${issue.reply_count} 条回复` : null, record && record.label];
    const titleCell = el("td", "c-title");
    titleCell.append(titleButton, el("span", "row-sub", sub.filter(Boolean).join(" · ")));

    const statusCell = el("td", "c-status");
    statusCell.append(statusBadge(issue));

    const labelsCell = el("td", "c-labels");
    const labels = issue.labels
      .slice()
      .sort((a, b) => Number(followedLabels.has(b.name.toLowerCase())) - Number(followedLabels.has(a.name.toLowerCase())));
    for (const label of labels.slice(0, 2)) {
      const chip = el("button", "label-chip", label.name);
      chip.type = "button";
      chip.title = `只看带有“${label.name}”标签的需求`;
      chip.addEventListener("click", (event) => {
        event.stopPropagation();
        setLabelFilter(label.name);
      });
      labelsCell.append(chip);
    }
    if (labels.length > 2) labelsCell.append(el("span", "more-labels", `+${labels.length - 2}`));

    const markCell = el("td", "c-mark");
    if (record) {
      if (record.label) markCell.append(markChip(record));
      else {
        const chip = el("span", "mark");
        chip.append(el("i", "plain"));
        markCell.append(chip);
      }
      if (record.note) markCell.append(el("span", "mark-note", record.note));
    }

    row.append(
      statusCell,
      titleCell,
      labelsCell,
      el("td", "c-author", issue.author),
      el("td", "c-date", issue.created_at.slice(0, 10)),
      el("td", "c-date c-updated", issue.updated_at.slice(0, 10)),
      markCell,
    );
    row.addEventListener("click", () => openSheet(issue, row));
    return row;
  }

  function searchText(issue) {
    const record = annotationOf(issue.number);
    return [
      issue.number,
      issue.title,
      issue.type,
      ...issue.tags,
      ...issue.labels.map((label) => label.name),
      issue.author,
      STATUS_LABELS[issue.status],
      record ? record.label : "",
      record ? record.note : "",
    ]
      .join(" ")
      .toLowerCase();
  }

  function visibleIssues() {
    const query = state.query.trim().toLowerCase();
    const factor = state.dir === "desc" ? -1 : 1;
    return data.issues
      .filter(
        (issue) =>
          (state.status === "all" || issue.status === state.status) &&
          (!state.label || issue.labels.some((label) => label.name.toLowerCase() === state.label)) &&
          (!query || issue.search.includes(query)),
      )
      .sort((a, b) => factor * a[state.sort].localeCompare(b[state.sort]));
  }

  function renderRows() {
    const shown = visibleIssues();
    const query = state.query.trim();
    const filtered = state.status !== "all" || state.label !== "" || query !== "";
    rowsEl.replaceChildren(...shown.map(buildRow));
    tableEl.hidden = shown.length === 0;
    noticeEl.hidden = shown.length !== 0;
    if (!shown.length) noticeEl.textContent = query ? `没有找到与“${query}”匹配的需求` : "没有符合筛选条件的需求";
    if (state.current) {
      rowsEl.querySelector(`.row[data-number="${state.current.number}"]`)?.classList.add("is-selected");
    }
    resultEl.replaceChildren();
    if (filtered) {
      resultEl.append(document.createTextNode(`筛选出 ${shown.length} 条`));
      const clear = el("button", "link-button", "清除筛选");
      clear.type = "button";
      clear.addEventListener("click", clearFilters);
      resultEl.append(clear);
    }
  }

  function syncSortHeaders() {
    for (const button of document.querySelectorAll(".sort")) {
      const cell = button.closest("th");
      if (button.dataset.key === state.sort) {
        cell.setAttribute("aria-sort", state.dir === "desc" ? "descending" : "ascending");
      } else cell.removeAttribute("aria-sort");
    }
  }

  function applySort(key) {
    if (state.sort === key) state.dir = state.dir === "desc" ? "asc" : "desc";
    else Object.assign(state, { sort: key, dir: "desc" });
    syncSortHeaders();
    renderRows();
  }

  function clearFilters() {
    Object.assign(state, { status: "all", label: "", query: "" });
    byId("search").value = "";
    labelEl.value = "";
    syncTabs();
    renderRows();
  }

  function syncTabs() {
    for (const tab of tabsEl.children) tab.setAttribute("aria-pressed", String(tab.dataset.status === state.status));
  }

  function buildTabs() {
    const counts = { all: data.issues.length };
    for (const key of Object.keys(STATUS_LABELS)) counts[key] = 0;
    for (const issue of data.issues) counts[issue.status] += 1;
    tabsEl.replaceChildren(
      ...["all", ...Object.keys(STATUS_LABELS)].map((key) => {
        const tab = el("button", "tab");
        tab.type = "button";
        tab.dataset.status = key;
        tab.append(el("span", "", key === "all" ? "全部" : STATUS_LABELS[key]), el("span", "count", counts[key]));
        tab.addEventListener("click", () => {
          state.status = key;
          syncTabs();
          renderRows();
        });
        return tab;
      }),
    );
    syncTabs();
  }

  // The labels the page follows come first in the list; the rest follow by how often they occur.
  // Labels that differ only in case (CANN and cann) are one choice, named after their more common spelling.
  function buildLabelOptions() {
    const spellings = new Map();
    const totals = new Map();
    for (const issue of data.issues) {
      for (const key of new Set(issue.labels.map((label) => label.name.toLowerCase()))) {
        totals.set(key, (totals.get(key) || 0) + 1);
      }
      for (const label of issue.labels) spellings.set(label.name, (spellings.get(label.name) || 0) + 1);
    }
    const keys = [...totals.keys()].sort(
      (a, b) =>
        Number(followedLabels.has(b)) - Number(followedLabels.has(a)) ||
        totals.get(b) - totals.get(a),
    );
    const shown = (key) =>
      [...spellings.keys()]
        .filter((name) => name.toLowerCase() === key)
        .sort((a, b) => spellings.get(b) - spellings.get(a))[0];
    labelEl.replaceChildren(
      new Option("全部标签", ""),
      ...keys.map((key) => new Option(`${shown(key)}（${totals.get(key)}）`, key)),
    );
  }

  function setLabelFilter(name) {
    state.label = name.toLowerCase();
    labelEl.value = state.label;
    renderRows();
  }

  // Record sheet

  function fact(term, value) {
    const cell = el("dd");
    if (typeof value === "string") cell.textContent = value;
    else cell.append(value);
    const row = el("div");
    row.append(el("dt", "", term), cell);
    return row;
  }

  function labelChips(labels) {
    const chips = el("span", "chips");
    for (const label of labels) {
      const chip = el("span", "chip");
      const dot = el("i");
      if (/^#[0-9a-f]{3,8}$/i.test(label.color)) dot.style.setProperty("--chip", label.color);
      chip.append(dot, label.name);
      chips.append(chip);
    }
    return chips;
  }

  function sectionTitle(text) {
    return el("h3", "section-title", text);
  }

  function followReason(issue) {
    const matched = issue.labels.map((label) => label.name).filter((name) => followedLabels.has(name.toLowerCase()));
    const reasons = [];
    for (const reason of issue.followed_by) {
      if (reason === "author") reasons.push(`提交人 ${issue.author}`);
      if (reason === "label") reasons.push(`标签 ${matched.join("、")}`);
      if (reason === "keyword") reasons.push(`标题含${data.follow.keywords.map((word) => `“${word}”`).join("、")}`);
    }
    return reasons.join("；");
  }

  function buildFacts(issue) {
    const facts = el("dl", "facts");
    facts.append(fact("提交人", issue.author), fact("提交时间", issue.created_at || ""), fact("最近更新", issue.updated_at || ""));
    if (issue.closed_at) facts.append(fact("关闭时间", issue.closed_at));
    facts.append(
      fact("回复", issue.reply_count ? `${issue.reply_count} 条` : "暂无"),
      fact("关注原因", followReason(issue)),
      fact("标签", labelChips(issue.labels)),
    );
    return facts;
  }

  function buildReplies(comments) {
    const list = el("ol", "replies");
    for (const comment of comments) {
      const item = el("li", "reply");
      const head = el("div", "reply-head");
      head.append(el("span", "reply-author", comment.author || "已注销用户"));
      if (comment.is_author) head.append(el("span", "tag", "本人"));
      head.append(el("time", "", comment.created_at || ""));
      item.append(head, el("div", "md"));
      list.append(item);
      renderMarkdown(item.lastElementChild, comment.body);
    }
    return list;
  }

  // The description and replies of each record are separate files, loaded when its row is opened.
  function loadDetail(issue) {
    if (!detailCache.has(issue.number)) {
      const pending = fetch(`data/details/${issue.number}.json`, { cache: "no-cache" })
        .then((response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          return response.json();
        })
        .catch((error) => {
          detailCache.delete(issue.number);
          throw error;
        });
      detailCache.set(issue.number, pending);
    }
    return detailCache.get(issue.number);
  }

  function renderDetail(container, detail, facts, issue) {
    if (detail.priority) facts.append(fact("优先级", detail.priority));
    if (detail.internal_record) {
      const link = el("a", "", "查看内部记录");
      link.href = detail.internal_record;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      facts.append(fact("内部记录", link));
    }
    if (detail.body) {
      const description = el("div", "md");
      container.append(sectionTitle(`${issue.type}描述`), description);
      renderMarkdown(description, detail.body);
    }
    if (detail.comments.length) container.append(sectionTitle("回复记录"), buildReplies(detail.comments));
    clampLongBlocks(container);
  }

  function openSheet(issue, row) {
    rowsEl.querySelector(".is-selected")?.classList.remove("is-selected");
    row.classList.add("is-selected");
    // Closing the sheet returns focus here, so the row stays usable from the keyboard.
    row.querySelector(".title-btn").focus({ preventScroll: true });
    state.current = issue;
    byId("sheet-number").textContent = `#${issue.number}`;
    byId("sheet-link").href = issue.url;

    const body = el("div");
    const statusLine = el("div", "sheet-status");
    statusLine.append(statusBadge(issue), el("span", "sheet-kind", [issue.type, ...issue.tags].join(" · ")));
    const title = el("h2", "sheet-title", issue.title);
    title.id = "sheet-title";
    const facts = buildFacts(issue);
    const details = el("div", "sheet-details");
    const loading = el("p", "hint", "正在加载描述和回复…");
    details.append(loading);
    body.append(statusLine, title, facts, annotationSection(issue), details);
    sheetBodyEl.replaceChildren(body);
    if (!sheetEl.open) sheetEl.showModal();
    sheetEl.focus({ preventScroll: true });

    loadDetail(issue).then(
      (detail) => {
        if (state.current !== issue) return;
        loading.remove();
        renderDetail(details, detail, facts, issue);
      },
      () => {
        if (state.current !== issue) return;
        loading.textContent = "描述和回复加载失败，请刷新页面重试，或到 GitCode 上查看。";
      },
    );
  }

  // Annotation editing

  function annotationSection(issue) {
    const section = el("section");
    const holder = el("div");
    section.append(sectionTitle("标注"), holder);
    renderAnnotationView(issue, holder);
    return section;
  }

  function renderAnnotationView(issue, holder) {
    holder.replaceChildren();
    const record = annotationOf(issue.number);
    if (!record) {
      const add = el("button", "btn-quiet", "添加标注");
      add.type = "button";
      add.addEventListener("click", () => startEditing(issue, holder));
      holder.append(add);
      return;
    }
    const view = el("div", "annot-view");
    if (record.label) view.append(markChip(record));
    if (record.note) view.append(el("p", "annot-note", record.note));
    const meta = [record.updated_by, record.updated_at && `标注于 ${record.updated_at}`].filter(Boolean).join(" ");
    if (meta) view.append(el("div", "annot-meta", meta));
    const edit = el("button", "btn-quiet", "编辑");
    edit.type = "button";
    edit.addEventListener("click", () => startEditing(issue, holder));
    const remove = el("button", "btn-quiet btn-danger", "删除");
    remove.type = "button";
    remove.addEventListener("click", async () => {
      if (!remove.classList.contains("is-arming")) {
        remove.classList.add("is-arming");
        remove.textContent = "再点一次确认删除";
        setTimeout(() => {
          remove.classList.remove("is-arming");
          remove.textContent = "删除";
        }, 4000);
        return;
      }
      remove.disabled = true;
      try {
        await writeAnnotation(issue.number, null);
        renderRows();
        renderAnnotationView(issue, holder);
      } catch (error) {
        setStatus(status, `删除失败：${friendly(error)}`, true);
      }
      remove.disabled = false;
    });
    const status = el("p", "form-status");
    status.setAttribute("role", "status");
    const actions = el("div", "annot-actions");
    actions.append(edit, remove, status);
    view.append(actions);
    holder.append(view);
  }

  function startEditing(issue, holder) {
    if (state.token) renderAnnotationEditor(issue, holder);
    else renderTokenForm(issue, holder);
  }

  function renderTokenForm(issue, holder) {
    const form = el("form", "annot-form");
    const input = el("input", "text-input");
    Object.assign(input, { type: "password", required: true, autocomplete: "off" });
    input.placeholder = "GitHub 个人访问令牌";
    const verify = el("button", "btn", "验证并继续");
    verify.type = "submit";
    const cancel = el("button", "btn-quiet", "取消");
    cancel.type = "button";
    cancel.addEventListener("click", () => renderAnnotationView(issue, holder));
    const row = el("div", "form-row");
    row.append(input, verify, cancel);
    const status = el("p", "form-status");
    status.setAttribute("role", "status");
    const need = el("p", "hint");
    need.append(document.createTextNode(`保存标注需要一个对仓库 ${REPO} 有写入权限的 GitHub 个人访问令牌。令牌只保存在当前浏览器里。`));
    const create = el("p", "hint");
    const link = el("a", "", "在 GitHub 上创建");
    link.href = TOKEN_URL;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    create.append(document.createTextNode("还没有令牌？"), link, document.createTextNode("。创建时只授权这一个仓库，并把 Contents 权限设为读写。"));
    form.append(need, create, row, status);
    holder.replaceChildren(form);
    input.focus();
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const token = input.value.trim();
      verify.disabled = true;
      setStatus(status, "正在验证令牌…");
      try {
        const login = await fetchLogin(token);
        state.token = token;
        state.login = login;
        writeSetting(TOKEN_KEY, token);
        writeSetting(LOGIN_KEY, login);
        renderAnnotationEditor(issue, holder);
      } catch (error) {
        setStatus(status, `令牌未通过验证：${friendly(error)}`, true);
      }
      verify.disabled = false;
    });
  }

  function field(name, control) {
    const row = el(control.matches("input, textarea") ? "label" : "div", "field");
    row.append(el("span", "form-label", name), control);
    return row;
  }

  function renderAnnotationEditor(issue, holder) {
    const existing = annotationOf(issue.number) || { color: "blue" };
    const form = el("form", "annot-form");

    const swatches = el("div", "swatches");
    swatches.setAttribute("role", "radiogroup");
    swatches.setAttribute("aria-label", "标记颜色");
    for (const [color, name] of Object.entries(MARK_COLORS)) {
      const option = el("label", "swatch");
      option.style.setProperty("--mark", `var(--mark-${color})`);
      const radio = el("input");
      radio.type = "radio";
      radio.name = "mark-color";
      radio.value = color;
      radio.checked = color === existing.color;
      radio.setAttribute("aria-label", `${name}色`);
      option.append(radio);
      swatches.append(option);
    }

    const labelInput = el("input", "text-input");
    Object.assign(labelInput, { type: "text", maxLength: 20 });
    labelInput.placeholder = "标记，如“重点”，可留空";
    labelInput.value = existing.label || "";
    const noteInput = el("textarea", "text-input");
    Object.assign(noteInput, { rows: 3, maxLength: 1000 });
    noteInput.placeholder = "备注，可留空";
    noteInput.value = existing.note || "";

    const picks = el("div", "picks");
    const used = new Map();
    for (const record of Object.values(state.annotations.issues)) {
      if (record.label && !used.has(record.label)) used.set(record.label, record.color);
    }
    if (used.size) {
      picks.append(el("span", "form-label", "已用过的标记"));
      for (const [label, color] of used) {
        const pick = el("button", "pick");
        pick.type = "button";
        pick.style.setProperty("--mark", `var(--mark-${color})`);
        pick.append(el("i"), label);
        pick.addEventListener("click", () => {
          labelInput.value = label;
          swatches.querySelector(`input[value="${color}"]`).checked = true;
        });
        picks.append(pick);
      }
    }

    const status = el("p", "form-status");
    status.setAttribute("role", "status");
    const save = el("button", "btn", "保存");
    save.type = "submit";
    const cancel = el("button", "btn-quiet", "取消");
    cancel.type = "button";
    cancel.addEventListener("click", () => renderAnnotationView(issue, holder));
    const forget = el("button", "link-button", "清除本浏览器的令牌");
    forget.type = "button";
    forget.addEventListener("click", () => {
      state.token = null;
      state.login = null;
      writeSetting(TOKEN_KEY, null);
      writeSetting(LOGIN_KEY, null);
      renderAnnotationView(issue, holder);
    });
    const actions = el("div", "form-row");
    actions.append(save, cancel, status, forget);

    form.append(field("颜色", swatches), picks, field("标记", labelInput), field("备注", noteInput), actions);
    holder.replaceChildren(form);
    labelInput.focus();

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const label = labelInput.value.trim();
      const note = noteInput.value.trim();
      if (!label && !note) return setStatus(status, "标记和备注至少填一项。", true);
      save.disabled = true;
      setStatus(status, "正在保存…");
      try {
        await ensureLogin();
        await writeAnnotation(issue.number, {
          label,
          note,
          color: swatches.querySelector("input:checked").value,
          updated_at: nowText(),
          updated_by: state.login,
        });
        renderRows();
        renderAnnotationView(issue, holder);
      } catch (error) {
        setStatus(status, `保存失败：${friendly(error)}`, true);
      }
      save.disabled = false;
    });
  }

  // Start

  function renderHead() {
    const repo = el("a", "", data.repo);
    repo.href = data.repo_url;
    repo.target = "_blank";
    repo.rel = "noopener noreferrer";
    const followed = data.follow;
    const quoted = followed.keywords.map((word) => `“${word}”`).join("、");
    byId("lede").replaceChildren(
      document.createTextNode("关注 "),
      repo,
      document.createTextNode(
        ` 中提交人为 ${followed.authors.join("、")}、带有 ${followed.labels.join("、")} 标签，或标题含 ${quoted} 的需求与问题。`,
      ),
    );
    byId("stamp").textContent = `共 ${data.issues.length} 条，数据导出于 ${data.generated_at}（北京时间）`;
  }

  async function main() {
    // The annotations are requested alongside the issue list, so they add no round trip.
    const served = servedAnnotations();
    try {
      const response = await fetch("data/issues.json", { cache: "no-cache" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      data = await response.json();
    } catch (error) {
      noticeEl.textContent = `需求数据加载失败（${error.message}）。请通过网页地址访问本页面，而不是直接打开本地文件。`;
      byId("lede").textContent = "需求数据未能加载。";
      return;
    }
    followedLabels = new Set(data.follow.labels.map((name) => name.toLowerCase()));
    const refresh = () => {
      for (const issue of data.issues) issue.search = searchText(issue);
      renderRows();
    };
    renderHead();
    buildTabs();
    buildLabelOptions();
    byId("search").addEventListener("input", (event) => {
      state.query = event.target.value;
      refresh();
    });
    labelEl.addEventListener("change", (event) => setLabelFilter(event.target.value));
    for (const button of document.querySelectorAll(".sort")) button.addEventListener("click", () => applySort(button.dataset.key));
    byId("sheet-close").addEventListener("click", () => sheetEl.close());
    sheetEl.addEventListener("click", (event) => {
      if (event.target === sheetEl) sheetEl.close();
    });
    sheetEl.addEventListener("close", () => {
      state.current = null;
      rowsEl.querySelector(".is-selected")?.classList.remove("is-selected");
    });
    state.annotations = await servedAnnotations();
    refresh();
    const newest = await loadAnnotations();
    if (newest) {
      state.annotations = newest;
      refresh();
    }
  }

  main();
})();
