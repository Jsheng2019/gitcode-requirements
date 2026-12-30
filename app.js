/* global marked, DOMPurify */
(() => {
  "use strict";

  const STATUS_LABELS = { awaiting: "待回复", replied: "已回复", acceptance: "待验收", closed: "已关闭" };
  const CLAMP_HEIGHT = 420;
  const CHEVRON =
    '<svg class="chevron" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">' +
    '<path d="M3.5 6l4.5 4.5L12.5 6" fill="none" stroke="currentColor" stroke-width="1.6" ' +
    'stroke-linecap="round" stroke-linejoin="round"/></svg>';

  const state = { status: "all", query: "", sort: "created" };
  let data = null;

  const byId = (id) => document.getElementById(id);
  const tabsEl = byId("tabs");
  const listEl = byId("list");
  const resultEl = byId("result");

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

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

  function fact(term, value) {
    const cell = el("dd");
    if (typeof value === "string") cell.textContent = value;
    else cell.append(value);
    const row = el("div");
    row.append(el("dt", "", term), cell);
    return row;
  }

  function buildReplies(issue) {
    const section = el("section");
    section.append(el("h3", "", "回复记录"));
    const list = el("ol", "replies");
    for (const comment of issue.comments) {
      const item = el("li", "reply");
      const head = el("div", "reply-head");
      head.append(el("span", "reply-author", comment.author || "已注销用户"));
      if (comment.is_author) head.append(el("span", "tag", "本人"));
      head.append(el("time", "", comment.created_at || ""));
      item.append(head, el("div", "md"));
      list.append(item);
      renderMarkdown(item.lastElementChild, comment.body);
    }
    section.append(list);
    return section;
  }

  function buildDetail(issue, detail) {
    const facts = el("dl", "facts");
    const kind = [issue.type, ...issue.tags].join(" · ");
    facts.append(fact("类型", kind), fact("优先级", issue.priority || "未填写"));
    facts.append(fact("标签", labelChips(issue.labels)));
    facts.append(fact("提交时间", issue.created_at || ""), fact("最近更新", issue.updated_at || ""));
    if (issue.closed_at) facts.append(fact("关闭时间", issue.closed_at));
    if (issue.internal_record) {
      const link = el("a", "", issue.internal_record);
      link.href = issue.internal_record;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      facts.append(fact("内部记录", link));
    }
    detail.append(facts, el("h3", "", `${issue.type}描述`), el("div", "md"));
    renderMarkdown(detail.lastElementChild, issue.body);
    if (issue.comments.length) detail.append(buildReplies(issue));

    const source = el("a", "ghost", `在 GitCode 查看 #${issue.number} ↗`);
    source.href = issue.url;
    source.target = "_blank";
    source.rel = "noopener noreferrer";
    detail.append(source);
  }

  function clampLongBlocks(detail) {
    for (const block of detail.querySelectorAll(".reply .md:not(.measured)")) {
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

  function buildCard(issue) {
    const article = el("article", "req");
    const detail = el("div", "req-detail");
    detail.id = `req-${issue.number}`;
    detail.hidden = true;

    const toggle = el("button", "req-toggle");
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", "false");
    toggle.setAttribute("aria-controls", detail.id);
    toggle.addEventListener("click", () => {
      const open = toggle.getAttribute("aria-expanded") === "true";
      toggle.setAttribute("aria-expanded", String(!open));
      detail.hidden = open;
      if (open) return;
      if (!detail.childElementCount) buildDetail(issue, detail);
      clampLongBlocks(detail);
    });

    const head = el("span", "req-head");
    head.append(el("span", `status status-${issue.status}`, STATUS_LABELS[issue.status]), el("span", "tag", issue.type));
    for (const tag of issue.tags) head.append(el("span", "tag", tag));
    if (issue.priority) head.append(el("span", "tag", `优先级 ${issue.priority}`));

    const meta = el("span", "req-meta");
    meta.append(el("span", "num", `#${issue.number}`), el("span", "", `${issue.created_at.slice(0, 10)} 提交`));
    meta.append(el("span", "", `${issue.updated_at.slice(0, 10)} 更新`));
    meta.append(el("span", "", issue.reply_count ? `${issue.reply_count} 条回复` : "暂无回复"));

    const main = el("span", "req-main");
    main.append(head, el("span", "req-title", issue.title));
    if (issue.summary) main.append(el("span", "req-summary", issue.summary));
    main.append(meta);
    const chevron = el("span");
    chevron.innerHTML = CHEVRON;
    toggle.append(main, chevron);
    article.append(toggle, detail);
    return article;
  }

  function searchText(issue) {
    const labels = issue.labels.map((label) => label.name).join(" ");
    return [issue.number, issue.title, issue.summary, issue.body, issue.type, ...issue.tags, labels, STATUS_LABELS[issue.status]]
      .join(" ")
      .toLowerCase();
  }

  function visibleIssues() {
    const query = state.query.trim().toLowerCase();
    const shown = data.issues.filter(
      (issue) =>
        (state.status === "all" || issue.status === state.status) &&
        (!query || issue.search.includes(query)),
    );
    const key = state.sort === "updated" ? "updated_at" : "created_at";
    return shown.slice().sort((a, b) => b[key].localeCompare(a[key]));
  }

  function renderList() {
    const shown = visibleIssues();
    const query = state.query.trim();
    const filtered = state.status !== "all" || query !== "";
    listEl.replaceChildren(...shown.map(buildCard));
    resultEl.replaceChildren(document.createTextNode(filtered ? `筛选出 ${shown.length} 条` : `共 ${shown.length} 条`));
    if (!shown.length) {
      const message = query ? `没有找到与“${query}”匹配的需求` : "这个状态下暂无需求";
      resultEl.firstChild.textContent = message;
      listEl.replaceChildren(el("p", "notice", message));
    }
    if (filtered) {
      const clear = el("button", "link-button", "清除筛选");
      clear.type = "button";
      clear.addEventListener("click", clearFilters);
      resultEl.append(clear);
    }
  }

  function clearFilters() {
    state.status = "all";
    state.query = "";
    byId("search").value = "";
    syncTabs();
    renderList();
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
          renderList();
        });
        return tab;
      }),
    );
    syncTabs();
  }

  function renderHead() {
    const repo = el("a", "", data.repo);
    repo.href = data.repo_url;
    repo.target = "_blank";
    repo.rel = "noopener noreferrer";
    byId("lede").replaceChildren(
      document.createTextNode(`${data.author} 提交到 GitCode 仓库 `),
      repo,
      document.createTextNode(` 的需求与问题，共 ${data.issues.length} 条。`),
    );
    byId("stamp").textContent = `数据导出于 ${data.generated_at}，是导出时的快照；最新状态以 GitCode 上的 issue 为准。`;
  }

  async function main() {
    try {
      const response = await fetch("data/issues.json", { cache: "no-cache" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      data = await response.json();
    } catch (error) {
      listEl.replaceChildren(
        el("p", "notice", `需求数据加载失败（${error.message}）。请通过网页地址访问本页面，而不是直接打开本地文件。`),
      );
      byId("lede").textContent = "需求数据未能加载。";
      return;
    }
    for (const issue of data.issues) issue.search = searchText(issue);
    renderHead();
    buildTabs();
    byId("search").addEventListener("input", (event) => {
      state.query = event.target.value;
      renderList();
    });
    byId("sort").addEventListener("change", (event) => {
      state.sort = event.target.value;
      renderList();
    });
    renderList();
  }

  main();
})();
