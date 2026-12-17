// core/checklist.ts
var NONE = "(none)";
function checklistShown(chosen, items) {
  const ticked = chosen.length === 0 ? [...items] : items.filter((item) => chosen.includes(item));
  return { all: ticked.length === items.length && items.length > 0, ticked };
}
function toggleChecklist(chosen, items, item, on) {
  if (item === "all")
    return on ? [] : [NONE];
  const { ticked } = checklistShown(chosen, items);
  const next = items.filter((i) => i === item ? on : ticked.includes(i));
  if (next.length === items.length)
    return [];
  return next.length === 0 ? [NONE] : next;
}

// core/ignored.ts
var IGNORED_KEY = "pr-watch/ignored";
function readIgnored(text) {
  try {
    const parsed = JSON.parse(text ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((id) => typeof id === "string") : [];
  } catch {
    return [];
  }
}
var toggleIgnored = (ignored, id, ignore) => ignore ? [...new Set([...ignored, id])] : ignored.filter((i) => i !== id);

// core/panel-tab.ts
var PRS_TAB = { id: "mine", title: "PRs", pinned: true, fallback: true };

// core/my-prs.ts
var ownerOf = (repo) => repo.slice(0, repo.indexOf("/"));
var organisationsOf = (prs) => [...new Set(prs.map((pr) => ownerOf(pr.repo)))].sort();
var timeOf = (pr) => Date.parse(pr.closedAt ?? pr.createdAt);
var newer = (a, b) => timeOf(b) - timeOf(a) || b.number - a.number;
var linesOf = (pr) => pr.size ? pr.size.additions + pr.size.deletions : -1;
var comparePrs = (sort) => (a, b) => sort === "oldest" ? newer(b, a) : sort === "size" ? linesOf(b) - linesOf(a) || newer(a, b) : newer(a, b);
function byRepo(prs, organisation, sort = "name", drafts = true) {
  const groups = new Map;
  for (const pr of prs) {
    if (organisation && ownerOf(pr.repo) !== organisation)
      continue;
    if (!drafts && pr.draft)
      continue;
    groups.set(pr.repo, [...groups.get(pr.repo) ?? [], pr]);
  }
  const order = comparePrs(sort);
  const listed = [...groups].map(([repo, list]) => ({
    repo,
    prs: [...list].sort(order)
  }));
  if (sort === "name")
    return listed.sort((a, b) => a.repo.localeCompare(b.repo));
  return listed.sort((a, b) => order(a.prs[0], b.prs[0]));
}
var prSessionPrompt = (pr) => `PR #${pr.number} on ${pr.repo}: ${pr.title} (${pr.url}). Summarize it.`;
function matchesSearch(pr, search) {
  const haystack = `${pr.title} ${pr.repo} #${pr.number}`.toLowerCase();
  return search.toLowerCase().split(/\s+/).filter(Boolean).every((word) => haystack.includes(word));
}
var prList = (prs) => prs.map((pr) => `- ${pr.title}: ${pr.url}`).join(`
`);
var PR_WATCH = /^(.+\/.+)#(\d+)$/;
var runWatches = (rows) => rows.filter((row) => !PR_WATCH.test(row.id));
function allPrs(prs, organisation, sort = "name", drafts = true) {
  return byRepo(prs, organisation, "name", drafts).flatMap((group) => group.prs).sort((a, b) => sort === "name" ? 0 : comparePrs(sort)(a, b));
}
function watchedIn(prs, rows, sessionID) {
  const ids = new Set(rows.filter((row) => row.sessionID === sessionID).map((row) => row.id));
  return prs.filter((pr) => ids.has(`${pr.repo}#${pr.number}`));
}

// core/panel-operations.ts
function errorText(err) {
  if (err instanceof Error)
    return err.message;
  if (typeof err === "string")
    return err;
  const found = [err, err?.error, err?.data].map((e) => e?.message).find((m) => typeof m === "string" && m !== "");
  if (found)
    return found;
  try {
    return JSON.stringify(err) ?? String(err);
  } catch {
    return String(err);
  }
}
var message = errorText;
function panelOperations(port, apply, feedback) {
  const { track, say } = feedback;
  const act = async (work, failure) => {
    try {
      await work();
      return true;
    } catch (err) {
      say(`${failure}: ${message(err)}`);
      return false;
    }
  };
  return {
    refreshWatches: async () => {
      const { rows, me, paused } = await port.watches();
      apply({ kind: "rows", rows });
      if (me)
        apply({ kind: "me", me });
      apply({ kind: "paused", ...paused ? { text: paused } : {} });
    },
    refreshPrs: async (merged, sources) => {
      const loaded = await track("Loading your PRs…", port.myPrs(merged, sources));
      apply({
        kind: "prs",
        open: loaded.open,
        ...merged && loaded.merged ? { merged: loaded.merged } : {},
        ...loaded.requested ? { requested: loaded.requested } : {},
        ...loaded.involved ? { involved: loaded.involved } : {}
      });
    },
    loadTopics: (sessionID, merged, hasTopics) => track(hasTopics ? "Updating the topics…" : "Sorting your PRs into topics…", port.myPrTopics(sessionID, merged)),
    watch: (sessionID, pr) => {
      const id = `${pr.repo}#${pr.number}`;
      return act(async () => say((await track(`Starting watching ${id}…`, port.watch(sessionID, id))).split(". ")[0]), `Could not watch ${id}`);
    },
    checkNow: () => act(async () => {
      const checking = await track("Asking every watch to check GitHub…", port.checkNow());
      say(checking ? "Every watch is checking GitHub now." : "The watches checked GitHub less than 20 seconds ago.");
    }, "Could not ask the watches to check"),
    stop: (id) => act(async () => {
      await track(`Stopping watching ${id}…`, port.unwatch(id));
      say(`Stopped watching ${id}.`);
    }, `Could not stop watching ${id}`),
    startSession: (from, pr) => act(() => track(`Starting a session about ${pr.repo}#${pr.number}…`, (async () => {
      const current = await port.session(from.id);
      const id = await port.createSession({ title: `PR #${pr.number} on ${pr.repo}`, directory: from.directory, model: current.model, agent: current.agent });
      await port.prompt(id, prSessionPrompt({ ...pr, draft: false, createdAt: "" }));
      port.openSession(from.server.id, id);
    })()), "Could not start a session"),
    copy: (name, prs) => act(async () => {
      await port.copy(prList(prs));
      say(`Copied ${prs.length} PR${prs.length === 1 ? "" : "s"} from ${name}.`);
    }, "Could not copy")
  };
}
function activities(onChange) {
  let running = [];
  let next = 0;
  const changed = () => onChange(running.map((a) => a.text));
  return {
    track(text, work) {
      const id = ++next;
      running = [...running, { id, text }];
      changed();
      return work.finally(() => {
        running = running.filter((a) => a.id !== id);
        changed();
      });
    }
  };
}

// core/demo.ts
var DEMO_KEY = "pr-watch.demo";
var DAY = 86400000;
var ago = (now, days) => new Date(now - days * DAY).toISOString();
var url = (repo, n) => `https://github.com/${repo}/pull/${n}`;
function demoData(sessionID, now) {
  const pr = (repo, number, title, days, extra = {}) => ({
    repo,
    number,
    title,
    url: url(repo, number),
    draft: false,
    createdAt: ago(now, days),
    ...extra
  });
  const open = [
    pr("acme/shop", 412, "Add gift cards to checkout", 2),
    pr("acme/shop", 418, "Cache product images at the edge", 0),
    pr("acme/shop", 405, "Try a new search ranking", 9, { draft: true }),
    pr("acme/api", 77, "Rate limit the public endpoints", 4),
    pr("acme/api", 81, "Upgrade the web framework", 1),
    pr("acme/infra", 23, "Move the database to the new region", 6)
  ];
  const merged = [
    pr("acme/shop", 399, "Fix rounding in the cart total", 5, { closedAt: ago(now, 1) }),
    pr("acme/api", 70, "Log request IDs", 8, { closedAt: ago(now, 3) })
  ];
  const here = { sessionID, sessionTitle: "Checkout work" };
  const sessionRows = [
    { id: "acme/shop#412", label: "acme/shop#412 Add gift cards to checkout", url: url("acme/shop", 412), detail: "deploying 3/5 · prod", tone: "pending", runUrl: "https://github.com/acme/shop/actions/runs/1", author: "demo", state: "OPEN", ...here },
    { id: "acme/api#77", label: "acme/api#77 Rate limit the public endpoints", url: url("acme/api", 77), detail: "waiting for code review", tone: "waiting", author: "demo", state: "OPEN", ...here },
    { id: "acme/api#81", label: "acme/api#81 Upgrade the web framework", url: url("acme/api", 81), detail: "checks failed: integration-tests", tone: "failed", runUrl: "https://github.com/acme/api/actions/runs/2", author: "demo", state: "OPEN", ...here }
  ];
  const rows = [
    ...sessionRows,
    { id: "acme/infra#23", label: "acme/infra#23 Move the database to the new region", url: url("acme/infra", 23), detail: "ready for merge", tone: "done", author: "demo", state: "OPEN", sessionID: "ses_other", sessionTitle: "Database move" },
    { id: "acme/shop#420", label: "acme/shop#420 Bump the image library from 4.1 to 4.2", url: url("acme/shop", 420), detail: "checks running 4/6", tone: "pending", author: "dependabot", state: "OPEN", sessionID: "ses_other", sessionTitle: "Dependency updates" },
    { id: "acme/shop run 9001", label: "acme/shop run 9001 Nightly end-to-end tests", url: "https://github.com/acme/shop/actions/runs/9001", detail: "running 12/20 jobs", tone: "pending", runUrl: "https://github.com/acme/shop/actions/runs/9001", ...here }
  ];
  return { open, merged, rows, sessionRows, me: "demo" };
}
function demoPort(sessionID, now) {
  return {
    myPrs: async (merged) => {
      const data = demoData(sessionID(), now());
      return { open: data.open, ...merged ? { merged: data.merged } : {} };
    },
    watches: async () => {
      const data = demoData(sessionID(), now());
      return { rows: data.rows, me: data.me };
    },
    myPrTopics: async () => [
      { name: "Checkout", prs: ["acme/shop#412", "acme/shop#399", "acme/shop#405"] },
      { name: "Performance", prs: ["acme/shop#418", "acme/api#77"] },
      { name: "Upgrades and infrastructure", prs: ["acme/api#81", "acme/shop#420", "acme/infra#23", "acme/api#70"] }
    ],
    watch: async (_, pr) => `Watching ${pr}. Demo mode`,
    unwatch: async () => {
      return;
    },
    checkNow: async () => true,
    session: async () => ({ model: undefined, agent: undefined }),
    createSession: async () => "ses_demo",
    prompt: async () => {
      return;
    },
    openSession: () => {
      return;
    },
    copy: async () => {
      return;
    }
  };
}

// core/store.ts
var emptyStore = () => ({ rows: [], rowsLoaded: false });
function update(store, change) {
  switch (change.kind) {
    case "rows":
      return { ...store, rows: change.rows, rowsLoaded: true };
    case "row": {
      const at = store.rows.findIndex((r) => r.id === change.id);
      if (!change.row)
        return at < 0 ? store : { ...store, rows: store.rows.filter((r) => r.id !== change.id) };
      const rows = at < 0 ? [...store.rows, change.row] : store.rows.map((r, i) => i === at ? change.row : r);
      return { ...store, rows };
    }
    case "prs":
      return {
        ...store,
        open: change.open,
        ...change.merged ? { merged: change.merged } : {},
        ...change.requested ? { requested: change.requested } : {},
        ...change.involved ? { involved: change.involved } : {}
      };
    case "me":
      return { ...store, me: change.me };
    case "paused": {
      const { paused: _gone, ...rest } = store;
      return change.text ? { ...rest, paused: change.text } : rest;
    }
  }
}
var sessionRows = (rows, sessionID) => rows.filter((row) => row.sessionID === sessionID);

// core/panel-text.ts
var age = (iso, now) => {
  const days = Math.floor((now - Date.parse(iso)) / 86400000);
  return days < 1 ? "today" : days === 1 ? "1 day" : `${days} days`;
};
function lineDetail(pr, merged, watchDetail, now) {
  const when = merged && pr.closedAt ? `merged ${age(pr.closedAt, now)} ago` : pr.createdAt ? `${pr.draft ? "draft · " : ""}open ${age(pr.createdAt, now)}` : "";
  return [watchDetail, when, pr.size ? sizeText(pr.size) : undefined].filter(Boolean).join(" · ");
}
function prOfRow(row) {
  const match = row.id.match(/^(.+)#(\d+)$/);
  return match ? { repo: match[1], number: Number(match[2]), title: row.label.slice(row.id.length + 1), url: row.url } : undefined;
}
function pillView(rows) {
  if (rows.length === 0)
    return;
  const worst = rows.some((r) => r.tone === "failed") ? "failed" : rows.some((r) => r.tone === "waiting") ? "waiting" : "pending";
  return { label: `${rows.length} PR${rows.length === 1 ? "" : "s"} watched`, worst };
}
var copyItems = (rows) => rows.map((row) => ({ title: prOfRow(row)?.title ?? row.label, url: row.url }));
var lines = (n) => n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k` : String(n);
var sizeText = (size) => `+${lines(size.additions)} −${lines(size.deletions)} · ${size.files} file${size.files === 1 ? "" : "s"}`;

// core/topics.ts
var prID = (pr) => `${pr.repo}#${pr.number}`;
var OTHER = "Other";
function byTopic(prs, topics, organisation, sort = "name", drafts = true) {
  const topicOf = new Map(topics.flatMap((topic) => topic.prs.map((id) => [id, topic.name])));
  const groups = new Map(topics.map((topic) => [topic.name, []]));
  for (const pr of prs) {
    if (organisation && !pr.repo.startsWith(`${organisation}/`))
      continue;
    if (!drafts && pr.draft)
      continue;
    const name = topicOf.get(prID(pr)) ?? OTHER;
    groups.set(name, [...groups.get(name) ?? [], pr]);
  }
  return [...groups].filter(([, list]) => list.length > 0).map(([name, list]) => ({ name, prs: [...list].sort(comparePrs(sort)) }));
}

// core/prs-view.ts
var ALL_STATUSES = ["needs-me", "review", "approval", "progress", "done", "unwatched"];
var STATUS_LABELS = {
  "needs-me": "Needs me",
  review: "Waiting for review",
  approval: "Waiting for approval",
  progress: "In progress",
  done: "Done",
  unwatched: "Not watched"
};
function toggleStatus(chosen, status, on) {
  if (status === "all")
    return on ? ALL_STATUSES : [];
  return ALL_STATUSES.filter((s) => s === status ? on : chosen.includes(s));
}
function statusSummary(chosen) {
  if (chosen.length === ALL_STATUSES.length)
    return "Status: All";
  if (chosen.length === 0)
    return "Status: None";
  return chosen.length === 1 ? `Status: ${STATUS_LABELS[chosen[0]]}` : `Status: ${chosen.length} of ${ALL_STATUSES.length}`;
}
function statusOf(row) {
  if (!row)
    return "unwatched";
  if (row.waitingFor === "code-review")
    return "review";
  if (row.waitingFor === "run-approval")
    return "approval";
  return row.tone === "pending" ? "progress" : row.tone === "done" ? "done" : "needs-me";
}
var WATCHED_LABELS = { any: "All PRs", "any-session": "Watched", "this-session": "Watched in this session" };
function readWatched(stored, sessionOnly) {
  if (stored === "any" || stored === "any-session" || stored === "this-session")
    return stored;
  return sessionOnly === "true" ? "this-session" : "any";
}
var SOURCES = ["mine", "requested", "involved", "watched"];
var SOURCE_LABELS = { mine: "Mine", requested: "Review requested", involved: "Other: Involved", watched: "Other: Watched" };
function readSources(stored, others) {
  if (stored !== null)
    return SOURCES.filter((s) => stored.split(",").includes(s));
  return others === "false" ? ["mine"] : ["mine", "watched"];
}
function prsView(data, choices, sessionID, topics, ignored = []) {
  const ignoredIds = new Set(ignored);
  const notIgnored = (prs) => choices.showIgnored ? prs : prs.filter((pr) => !ignoredIds.has(idOf(pr)));
  const rows = data.rows;
  const searched = data.open ?? [];
  const found = new Set(searched.map(idOf));
  const mine = (row) => data.me ? row.author === data.me : found.has(row.id);
  const watchedExtra = rows.filter((row) => PR_ROW.test(row.id) && !found.has(row.id) && (row.state === "MERGED" ? row.tone !== "done" : row.state !== "CLOSED") && true);
  const requested = (data.requested ?? []).filter((pr) => !found.has(idOf(pr)));
  const requestedIds = new Set(requested.map(idOf));
  const involved = (data.involved ?? []).filter((pr) => !found.has(idOf(pr)) && !requestedIds.has(idOf(pr)));
  const involvedIds = new Set(involved.map(idOf));
  const extra = watchedExtra.filter((row) => !requestedIds.has(row.id) && !involvedIds.has(row.id));
  const bySource = {
    mine: [...searched, ...extra.filter(mine).map(prOfWatch)],
    requested,
    involved,
    watched: extra.filter((row) => !mine(row)).map(prOfWatch)
  };
  const unsearched = SOURCES.filter((s) => s === "requested" && !data.requested || s === "involved" && !data.involved);
  const listed = SOURCES.flatMap((source) => choices.sources.includes(source) ? bySource[source] : []);
  const shownOpen = new Set(listed.map(idOf));
  const watchedIds = new Set(rows.flatMap((row) => [row.id, ...row.forPr ? [row.forPr] : []]));
  const byWatch = (prs) => choices.watched === "this-session" ? watchedIn(prs, rows, sessionID) : choices.watched === "any-session" ? prs.filter((pr) => watchedIds.has(idOf(pr))) : prs;
  const unfilteredOpen = byWatch(listed);
  const recent = data.merged?.filter((pr) => !shownOpen.has(idOf(pr)));
  const unfilteredMerged = recent && byWatch(recent);
  const repos = [...new Set([...unfilteredOpen, ...unfilteredMerged ?? []].map((pr) => pr.repo))].filter((repo) => !choices.organisation || repo.startsWith(`${choices.organisation}/`)).sort();
  const noRepos = choices.repos.includes(NONE);
  const repoFilter = noRepos ? [NONE] : choices.repos.filter((r) => repos.includes(r));
  const inRepo = (prs) => noRepos ? [] : repoFilter.length > 0 ? prs.filter((pr) => repoFilter.includes(pr.repo)) : prs;
  const open = notIgnored(inRepo(unfilteredOpen));
  const merged = unfilteredMerged && notIgnored(inRepo(unfilteredMerged));
  const byTopicNow = choices.grouping === "topic" && topics !== undefined;
  const effectiveSort = choices.grouping === "topic" && choices.sort === "name" ? "newest" : choices.sort;
  const organisation = choices.organisation || undefined;
  const watched = new Map([...rows.filter((row) => row.forPr).map((row) => [row.forPr, row]), ...rows.map((row) => [row.id, row])]);
  const watchOf = (pr) => watched.get(`${pr.repo}#${pr.number}`);
  const shownStatus = (row) => choices.statuses.includes(statusOf(row));
  const group = (prs) => {
    const found = prs.filter((pr) => matchesSearch(pr, choices.search) && shownStatus(watchOf(pr)));
    if (choices.grouping === "none") {
      const all = allPrs(found, organisation, choices.sort, choices.drafts);
      return all.length > 0 ? [{ name: "All PRs", kind: "all", prs: all }] : [];
    }
    if (byTopicNow)
      return byTopic(found, topics, organisation, effectiveSort, choices.drafts).map((g) => ({ ...g, kind: "topic" }));
    return byRepo(found, organisation, choices.sort, choices.drafts).map((g) => ({ name: g.repo, kind: "repo", prs: g.prs }));
  };
  const listedIds = new Set([...open, ...merged ?? []].map(idOf));
  const searching = choices.search.trim() !== "" || choices.statuses.length < ALL_STATUSES.length;
  const openGroups = group(open);
  const total = SOURCES.reduce((n, source) => n + bySource[source].length, 0);
  const shownCount = openGroups.reduce((n, g) => n + g.prs.length, 0);
  const mergedFound = merged?.filter((pr) => matchesSearch(pr, choices.search));
  const mergedList = mergedFound && allPrs(mergedFound, organisation, "newest", true);
  const mergedGroups = mergedList && (mergedList.length > 0 ? [{ name: "Recently merged", kind: "all", prs: mergedList }] : []);
  return {
    openCount: {
      shown: shownCount,
      total,
      groups: openGroups.length,
      ...openGroups[0] && openGroups[0].kind !== "all" ? { groupKind: openGroups[0].kind } : {}
    },
    runs: runWatches(rows).filter((row) => !(row.forPr && listedIds.has(row.forPr)) && (choices.watched !== "this-session" || row.sessionID === sessionID) && shownStatus(row)),
    open: openGroups,
    ...openGroups.length === 0 ? { openEmpty: searching ? "No open PRs match." : choices.watched === "this-session" ? "No PRs watched in this session." : choices.watched === "any-session" ? "No watched PRs." : "No open PRs." } : {},
    ...mergedGroups ? { merged: mergedGroups } : {},
    ...mergedGroups && mergedGroups.length === 0 ? { mergedEmpty: choices.search.trim() !== "" ? "None match." : "None." } : {},
    organisations: organisationsOf([...unfilteredOpen, ...unfilteredMerged ?? []]),
    repos,
    repoFilter,
    isIgnored: (pr) => ignoredIds.has(`${pr.repo}#${pr.number}`),
    sourceCounts: Object.fromEntries(SOURCES.filter((s) => !unsearched.includes(s)).map((s) => [s, bySource[s].length])),
    unsearched,
    effectiveSort,
    sortByNameDisabled: choices.grouping === "topic",
    repoOnLine: byTopicNow || choices.grouping === "none",
    watchOf
  };
}
var CHOICE_KEYS = {
  organisation: "pr-watch.my-prs.organisation",
  repos: "pr-watch.my-prs.repos",
  grouping: "pr-watch.my-prs.grouping",
  sort: "pr-watch.my-prs.sort",
  drafts: "pr-watch.my-prs.drafts",
  others: "pr-watch.my-prs.others",
  sources: "pr-watch.my-prs.sources",
  sessionOnly: "pr-watch.my-prs.session-only",
  watched: "pr-watch.my-prs.watched",
  showIgnored: "pr-watch.my-prs.show-ignored",
  statuses: "pr-watch.my-prs.statuses"
};
var GROUPINGS = ["repo", "topic", "none"];
var SORTS = ["name", "newest", "oldest", "size"];
function readChoices(stored) {
  const grouping = stored(CHOICE_KEYS.grouping);
  const sort = stored(CHOICE_KEYS.sort);
  return {
    organisation: stored(CHOICE_KEYS.organisation) ?? "",
    repos: (stored(CHOICE_KEYS.repos) ?? "").split(",").filter(Boolean),
    grouping: GROUPINGS.find((g) => g === grouping) ?? "repo",
    sort: SORTS.find((s) => s === sort) ?? "name",
    drafts: stored(CHOICE_KEYS.drafts) !== "false",
    sources: readSources(stored(CHOICE_KEYS.sources), stored(CHOICE_KEYS.others)),
    showIgnored: stored(CHOICE_KEYS.showIgnored) === "true",
    watched: readWatched(stored(CHOICE_KEYS.watched), stored(CHOICE_KEYS.sessionOnly)),
    search: "",
    statuses: readStatuses(stored(CHOICE_KEYS.statuses))
  };
}
function readSessionChoices(stored, sessionID) {
  return readChoices((key) => stored(`${key}/${sessionID}`) ?? stored(key));
}
function choiceWrites(key, value, sessionID) {
  if (!(key in CHOICE_KEYS))
    return [];
  const plain = CHOICE_KEYS[key];
  const text = Array.isArray(value) ? value.join(",") : String(value);
  return [[`${plain}/${sessionID}`, text], [plain, text]];
}
function readStatuses(stored) {
  if (stored === null)
    return ALL_STATUSES;
  const chosen = stored.split(",");
  return ALL_STATUSES.filter((status) => chosen.includes(status));
}
var PR_ROW = /^(.+)#(\d+)$/;
var idOf = (pr) => `${pr.repo}#${pr.number}`;
function prOfWatch(row) {
  const [, repo, number] = row.id.match(PR_ROW);
  return { repo, number: Number(number), title: row.label.slice(row.id.length + 1), url: row.url, draft: row.draft ?? false, createdAt: "", ...row.size ? { size: row.size } : {} };
}

// core/pr-facts.ts
var DEPLOY_START_GRACE_MS = 15 * 60000;
var FAILED = new Set(["FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"]);
var PENDING = new Set(["PENDING", "EXPECTED", "QUEUED", "IN_PROGRESS", "WAITING", "REQUESTED"]);
var DEFAULT_BOOKKEEPING = ["detect changes", "changes", "paths-filter", "paths filter", "build status", "ci status", "all checks"];
var bookkeepingPattern = (names) => new RegExp(`(^|/\\s*)(${names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\b`, "i");
var BOOKKEEPING = bookkeepingPattern(DEFAULT_BOOKKEEPING);

// core/progress.ts
var STAGE_MARKS = { done: "✓", running: "…", waiting: "⏸", failed: "✗", upcoming: "" };

// core/collapsed-groups.ts
var COLLAPSED_GROUPS_KEY = "pr-watch/collapsed-groups";
var groupKey = (kind, name, merged) => `${merged ? "merged" : "open"}:${kind}:${name}`;
function readCollapsed(text) {
  try {
    const parsed = JSON.parse(text ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((key) => typeof key === "string") : [];
  } catch {
    return [];
  }
}
var toggleCollapsed = (collapsed, key) => collapsed.includes(key) ? collapsed.filter((k) => k !== key) : [...collapsed, key];
function pruneCollapsed(collapsed, existing) {
  return collapsed.filter((key) => {
    const known = existing.find((e) => key.startsWith(`${e.list}:${e.kind}:`));
    return !known || known.names.includes(key.slice(`${known.list}:${known.kind}:`.length));
  });
}
var topicGroupNames = (topics) => [...new Set([...topics.map((t) => t.name), OTHER])];
var setAllCollapsed = (collapsed, keys, collapse) => collapse ? [...new Set([...collapsed, ...keys])] : collapsed.filter((key) => !keys.includes(key));

// core/row-buttons.ts
var ROW_BUTTONS = [
  { id: "run", label: "Open the workflow run" },
  { id: "session", label: "Open the watching session" },
  { id: "watch", label: "Watch or stop watching", hint: "When hidden, only unwatch_pr stops a watch" },
  { id: "new-session", label: "New session about this PR" },
  { id: "github", label: "Open the PR on GitHub" }
];
var HIDDEN_BUTTONS_KEY = "pr-watch.hiddenButtons";
function readHiddenButtons(stored) {
  if (!stored)
    return [];
  const names = stored.split(",");
  return ROW_BUTTONS.map((b) => b.id).filter((id) => names.includes(id));
}
function toggleButton(hidden, button, show) {
  return ROW_BUTTONS.map((b) => b.id).filter((id) => id === button ? !show : hidden.includes(id));
}

// src/gui/init.ts
var plugin = require("@opencode/plugin");
var ui = require("@opencode/ui");
var RPC_ID = "pr-watch";
var TITLE = "Watched pull requests";
var LOOK = {
  pending: { icon: "status-active" },
  waiting: { icon: "circle-exclamation", tone: "warning" },
  failed: { icon: "circle-x", tone: "danger" },
  done: { icon: "circle-check", tone: "success" }
};
var BUTTON_ICONS = {
  session: "speech-bubble",
  run: "settings-gear",
  watch: "eye",
  "new-session": "new-session",
  github: "github"
};
var STAGE_COLOR = {
  done: "status-success",
  running: undefined,
  waiting: "status-warning",
  failed: "status-danger",
  upcoming: "text-weaker"
};
var SOURCE_HINTS = {
  mine: "PRs you opened",
  requested: "PRs where your review is requested, directly or through a team",
  involved: "PRs you've commented on, reviewed, been mentioned or assigned in",
  watched: "PRs a session watches that are none of the above (bots, colleagues)"
};
var SORTS2 = [
  { value: "name", label: "Sort by: Name" },
  { value: "newest", label: "Sort by: Newest PR" },
  { value: "oldest", label: "Sort by: Oldest PR" },
  { value: "size", label: "Sort by: Largest PR" }
];
var MUTED = Object.freeze({ size: 12, color: "text-weak" });
var BOLD = Object.freeze({ weight: "semibold", color: "text-strong" });
var sourceTooltip = (sources) => ["The list is made of the ticked sources:", ...SOURCES.map((s) => `${sources.includes(s) ? "☑" : "☐"} ${SOURCE_LABELS[s]}: ${SOURCE_HINTS[s]}`)].join(`
`);
var repoSummary = (filter, repos) => {
  const { all, ticked } = checklistShown(filter, repos);
  return all ? "Repo: All" : ticked.length === 0 ? "Repo: None" : ticked.length === 1 ? `Repo: ${ticked[0]}` : `Repos: ${ticked.length}`;
};
var sourceSummary = (sources) => sources.length === SOURCES.length ? "Show: All" : sources.length === 0 ? "Show: None" : sources.length === 1 ? `Show: ${SOURCE_LABELS[sources[0]]}` : `Show: ${SOURCE_LABELS[sources[0]]} + ${sources.length - 1}`;
module.exports = plugin.defineWindow((ctx) => {
  const { Server, Store, Sessions, Tabs, System, Menu, I18n, Dialog, Popover } = ctx.services;
  const changed = ctx.CreateSignal();
  const now = () => System.Now();
  const kv = Store.Value("kv", {});
  const storage = {
    getItem: (key) => kv.Get()[key] ?? null,
    setItem: (key, text) => kv.Set({ ...kv.Get(), [key]: text })
  };
  const hiddenButtons = () => readHiddenButtons(storage.getItem(HIDDEN_BUTTONS_KEY));
  const collapsed = () => readCollapsed(storage.getItem(COLLAPSED_GROUPS_KEY));
  const ignored = () => readIgnored(storage.getItem(IGNORED_KEY));
  const shown = (button) => !hiddenButtons().includes(button);
  const setCollapsed = (next) => storage.setItem(COLLAPSED_GROUPS_KEY, JSON.stringify(next));
  const demo = storage.getItem(DEMO_KEY) === "true";
  let store = emptyStore();
  const apply = (change) => {
    store = update(store, change);
    changed.Fire();
  };
  const rpc = async (method, input) => {
    const res = await Server.RpcAsync(RPC_ID, method, input);
    if (!res.ok)
      throw new Error(res.error ?? (res.text || `HTTP ${res.status}`));
    return res.json?.output;
  };
  const request = async (method, path, body) => {
    const res = await Server.RequestAsync(method, path, body);
    if (!res.ok)
      throw new Error(res.error ?? (res.text || `HTTP ${res.status}`));
    return res.json?.data;
  };
  const appPort = {
    myPrs: async (merged, sources) => await rpc("myPrs", { merged, ...sources ? { sources: [...sources] } : {} }),
    watches: async () => await rpc("watches", {}),
    myPrTopics: async (sessionID, merged) => (await rpc("myPrTopics", { sessionID, merged })).topics,
    watch: async (sessionID, pr) => (await rpc("watch", { sessionID, pr })).message,
    unwatch: async (id) => void await rpc("unwatch", { id }),
    checkNow: async () => (await rpc("checkNow", {})).checking,
    session: async (sessionID) => {
      const current = await request("GET", `/api/session/${sessionID}`);
      return { model: current.model, agent: current.agent };
    },
    createSession: async (input) => (await request("POST", "/api/session", { title: input.title, location: { directory: input.directory }, model: input.model, agent: input.agent })).id,
    prompt: async (sessionID, text) => void await request("POST", `/api/session/${sessionID}/prompt`, { text }),
    openSession: (server, sessionID) => void Tabs.Open({ server, sessionId: sessionID, focus: true }),
    copy: async (text) => System.CopyText(text)
  };
  const port = demo ? demoPort(() => Sessions.Routed()?.id ?? "", now) : appPort;
  let running = [];
  const tracker = activities((next) => {
    running = next;
    changed.Fire();
  });
  let status;
  const say = (text) => {
    status = text;
    changed.Fire();
    task.delay(6, () => {
      if (status !== text)
        return;
      status = undefined;
      changed.Fire();
    });
  };
  const ops = panelOperations(port, apply, { track: (text, work) => tracker.track(text, work), say });
  const refreshWatches = () => void ops.refreshWatches().catch(() => {
    return;
  });
  const every = (seconds, work) => {
    const loop = () => task.delay(seconds, () => {
      work();
      loop();
    });
    loop();
  };
  refreshWatches();
  Server.OnEvent(`rpc.${RPC_ID}.changed`).Connect((event) => {
    const data = event.data ?? {};
    if (data.id)
      apply({ kind: "row", id: data.id, ...data.row ? { row: data.row } : {} });
    else
      refreshWatches();
  });
  every(30, refreshWatches);
  let myPrsError;
  let myPrsLoading = 0;
  let loadedAt;
  let showMerged = false;
  let moreFilters = false;
  let shownSources;
  let topics;
  let topicsError;
  const choiceStore = {};
  const choicesFor = (sessionID) => choiceStore[sessionID] ?? readSessionChoices(storage.getItem, sessionID);
  const chooseFor = (sessionID, key, value) => {
    choiceStore[sessionID] = { ...choicesFor(sessionID), [key]: value };
    for (const [storageKey, text] of choiceWrites(key, value, sessionID))
      storage.setItem(storageKey, text);
    changed.Fire();
  };
  const busy = (delta) => {
    myPrsLoading += delta;
    changed.Fire();
  };
  const forgetGoneGroups = () => {
    const { open, merged } = store;
    const repos = (prs) => [...new Set(prs.map((pr) => pr.repo))];
    const topicNames = topics && topicGroupNames(topics);
    const existing = [
      ...open ? [{ list: "open", kind: "repo", names: repos(open) }] : [],
      ...merged ? [{ list: "merged", kind: "repo", names: repos(merged) }] : [],
      ...topicNames ? ["open", "merged"].map((list) => ({ list, kind: "topic", names: topicNames })) : []
    ];
    const kept = pruneCollapsed(collapsed(), existing);
    if (kept.length !== collapsed().length)
      setCollapsed(kept);
  };
  const loadMyPrs = () => {
    busy(1);
    ops.refreshPrs(showMerged, shownSources).then(() => {
      myPrsError = undefined;
      loadedAt = now();
      forgetGoneGroups();
    }).catch((err) => myPrsError = errorText(err)).finally(() => busy(-1));
  };
  const loadTopics = (sessionID) => {
    if (choicesFor(sessionID).grouping !== "topic")
      return;
    busy(1);
    ops.loadTopics(sessionID, showMerged, topics !== undefined).then((result) => {
      topics = result;
      topicsError = undefined;
      forgetGoneGroups();
    }).catch((err) => topicsError = errorText(err)).finally(() => busy(-1));
  };
  const loadAll = (sessionID) => {
    shownSources = choicesFor(sessionID).sources;
    loadMyPrs();
    loadTopics(sessionID);
  };
  const refresh = (sessionID) => (ok) => {
    if (!ok)
      return;
    refreshWatches();
    loadAll(sessionID);
  };
  let tabSession;
  let tabTimer = false;
  const tabDrawn = (sessionID) => {
    if (tabSession === sessionID)
      return;
    const first = tabSession === undefined;
    tabSession = sessionID;
    task.defer(() => loadAll(sessionID));
    if (!first || tabTimer)
      return;
    tabTimer = true;
    every(3 * 60, () => tabSession && loadAll(tabSession));
  };
  const search = ctx.CreateEditor("");
  search.Changed.Connect((text) => {
    const sessionID = tabSession;
    if (sessionID && choicesFor(sessionID).search !== text)
      chooseFor(sessionID, "search", text);
  });
  Sessions.RoutedChanged.Connect((session) => {
    if (session)
      search.SetText(choicesFor(session.id).search);
  });
  const sessionOf = (sessionID, directory) => ({ id: sessionID, directory, server: { id: Sessions.Get(sessionID)?.serverId ?? "local" } });
  const iconButton = (key, icon, label, onPress, extra = {}) => ui.iconButton({ key, icon, label, help: label, size: "small", onPress, ...extra });
  const openMenu = async (items, at) => Menu.OpenAsync({ x: at.x, y: at.y, items });
  const checklist = async (anchorKey, label, entries, toggle) => {
    for (;; ) {
      const picked = await Menu.OpenAsync({ anchorKey, label, items: entries() });
      if (!picked)
        return;
      toggle(picked);
    }
  };
  const trackNode = (stages, after) => {
    const items = [];
    stages.forEach((stage, index) => {
      if (index > 0)
        items.push({ text: " · ", color: "text-weaker" });
      const mark = STAGE_MARKS[stage.state] ? ` ${STAGE_MARKS[stage.state]}` : "";
      items.push({ text: `${stage.name}${mark}`, ...STAGE_COLOR[stage.state] ? { color: STAGE_COLOR[stage.state] } : {} });
    });
    if (after)
      items.push({ text: ` · ${after}`, color: "text-weak" });
    const help = stages.filter((s) => s.detail).map((s) => `${s.name}: ${s.detail}`).join(`
`);
    return ui.rich(items, { size: 12, wrap: true, shrink: true, minW: 0, ...help ? { help } : {} });
  };
  const prLine = (line) => {
    const row = line.row;
    const runLinks = row?.runLinks ?? (row?.runUrl ? [{ label: "Open the run", url: row.runUrl }] : []);
    const k = line.key;
    const actions = [
      ...runLinks.map((link) => ({ icon: "settings-gear", label: link.label, run: () => System.OpenExternal(link.url) })),
      ...line.onOpenSession ? [{ icon: "speech-bubble", label: `Open the watching session${row?.sessionTitle ? `: ${row.sessionTitle}` : ""}`, run: line.onOpenSession }] : [],
      ...line.onStop ? [{ icon: "outline-eye-slash", label: "Stop watching", run: line.onStop }] : line.onWatch ? [{ icon: "eye", label: "Watch in this session", run: line.onWatch }] : [],
      ...line.onNewSession ? [{ icon: "new-session", label: "New session about this PR", run: line.onNewSession }] : [],
      ...row?.commentsUrl ? [{ icon: "speech-bubble", label: "Open the unresolved comments", run: () => System.OpenExternal(row.commentsUrl) }] : [],
      { icon: "github", label: "Open on GitHub", run: () => System.OpenExternal(line.url) },
      { icon: "copy", label: "Copy link", run: () => System.CopyText(line.url) },
      ...line.onIgnore ? [{ icon: line.ignored ? "eye" : "outline-eye-slash", label: line.ignored ? "Stop ignoring this PR" : "Ignore this PR", run: line.onIgnore }] : []
    ];
    const statusIcon = row ? row.tone === "waiting" && !row.attention ? ui.icon("pause", { help: row.detail, size: 16 }) : ui.icon(LOOK[row.tone].icon, { help: row.detail, size: 16, ...LOOK[row.tone].tone ? { tone: LOOK[row.tone].tone } : {} }) : ui.icon("help", { help: "Not watched", size: 16, opacity: 0.4 });
    const comments = row?.unresolvedComments ? ui.row({ key: `${k}-comments`, gap: 3, align: "center", focusable: true, help: `${row.unresolvedComments} review comment thread${row.unresolvedComments === 1 ? "" : "s"} nobody has resolved yet; open on GitHub`, onPress: () => row.commentsUrl && System.OpenExternal(row.commentsUrl) }, [
      ui.icon("speech-bubble", { size: 14, color: "status-warning" }),
      ui.text(String(row.unresolvedComments), { size: 12, color: "status-warning" })
    ]) : null;
    const buttons = [];
    if (shown("run")) {
      runLinks.forEach((link, index) => {
        const spinning = row?.tone === "pending" && !row.runLinks;
        buttons.push(ui.box({ key: `${k}-run-${index}`, ...spinning ? { loop: "spin:0.9" } : {} }, [iconButton(`${k}-run-btn-${index}`, "settings-gear", link.label, () => System.OpenExternal(link.url))]));
      });
    }
    if (shown("session") && line.onOpenSession)
      buttons.push(iconButton(`${k}-session`, "speech-bubble", `Open the watching session: ${row?.sessionTitle ?? ""}`, line.onOpenSession));
    if (shown("watch") && line.onStop)
      buttons.push(iconButton(`${k}-stop`, "outline-eye-slash", "Stop watching", line.onStop));
    if (shown("watch") && !line.onStop && line.onWatch)
      buttons.push(iconButton(`${k}-watch`, "eye", "Watch in this session", line.onWatch));
    if (shown("new-session") && line.onNewSession)
      buttons.push(iconButton(`${k}-new`, "new-session", "New session about this PR", line.onNewSession));
    if (shown("github"))
      buttons.push(iconButton(`${k}-github`, "github", "Open the PR", () => System.OpenExternal(line.url)));
    const textColumn = ui.col({ grow: 1, shrink: true, minW: 0 }, [
      ui.rich(line.text, { selectable: true, wrap: true }),
      row?.track ? ui.row({ gap: 8, align: "center", wrap: true, minW: 0, w: "full" }, [trackNode(row.track, line.after), comments]) : ui.text(line.detail, { ...MUTED, wrap: true })
    ]);
    const content = line.stackButtons ? [
      ui.row({ gap: 8, align: "start", minW: 0 }, [ui.box({ pt: 2 }, [statusIcon]), textColumn]),
      ui.row({ gap: 4, align: "center", pl: 24 }, buttons)
    ] : [ui.box({ pt: 2 }, [statusIcon]), textColumn, ...buttons];
    return ui.frame({
      key: k,
      direction: line.stackButtons ? "col" : "row",
      gap: line.stackButtons ? 4 : 8,
      align: line.stackButtons ? "stretch" : "start",
      minW: 0,
      ...line.ignored ? { opacity: 0.45 } : {},
      onContextMenu: async (event) => {
        const picked = await openMenu(actions.map((a, i) => ({ id: String(i), title: a.label, icon: a.icon })), { x: event.x ?? 0, y: event.y ?? 0 });
        if (picked != null)
          actions[Number(picked)]?.run();
      }
    }, content);
  };
  const watchLine = (row, session, stackButtons = true) => {
    const pr = prOfRow(row);
    return prLine({
      key: `watch-${row.id}`,
      stackButtons,
      text: [row.label],
      detail: row.detail,
      ...row.size ? { after: sizeText(row.size) } : {},
      url: row.url,
      row,
      onStop: () => void ops.stop(row.id).then(refresh(session.id)),
      ...pr ? { onNewSession: () => void ops.startSession(session, pr) } : {}
    });
  };
  const prsPanel = (sessionID, directory) => {
    tabDrawn(sessionID);
    const session = sessionOf(sessionID, directory);
    const choices = choicesFor(sessionID);
    const view = prsView(store, choices, sessionID, topics, ignored());
    const choose = (key, value) => chooseFor(sessionID, key, value);
    const reload = () => loadAll(sessionID);
    const hiddenFilters = (choices.organisation ? 1 : 0) + (!checklistShown(view.repoFilter, view.repos).all ? 1 : 0) + (choices.statuses.length < ALL_STATUSES.length ? 1 : 0);
    const prRow = (pr, merged) => {
      const row = view.watchOf(pr);
      const id = `${pr.repo}#${pr.number}`;
      return prLine({
        key: `pr-${merged ? "m" : "o"}-${id}`,
        text: [view.repoOnLine || merged ? { text: `${pr.repo.slice(pr.repo.indexOf("/") + 1)} `, color: "text-weak" } : "", `#${pr.number} ${pr.title}`],
        detail: lineDetail(pr, merged, row?.detail, now()),
        after: lineDetail(pr, merged, undefined, now()),
        url: pr.url,
        ...row ? { row, onStop: () => void ops.stop(row.id).then(refresh(sessionID)) } : {},
        ...!row && !merged ? { onWatch: () => void ops.watch(sessionID, pr).then((ok) => ok && reload()) } : {},
        ...row?.sessionID ? { onOpenSession: () => port.openSession(session.server.id, row.sessionID) } : {},
        onNewSession: () => void ops.startSession(session, pr),
        ignored: view.isIgnored(pr),
        onIgnore: () => {
          storage.setItem(IGNORED_KEY, JSON.stringify(toggleIgnored(ignored(), id, !view.isIgnored(pr))));
        }
      });
    };
    const groups = (list, merged) => list.map((group, index) => {
      const key = groupKey(group.kind, group.name, merged);
      const open = !collapsed().includes(key);
      const slash = group.kind === "repo" ? group.name.indexOf("/") : -1;
      return ui.col({ key: `group-${key}`, gap: 6, ...index > 0 ? { pt: 12 } : {} }, [
        index > 0 ? ui.divider({ my: 0 }) : null,
        ui.row({ gap: 6, align: "center", minW: 0 }, [
          ui.row({ key: `toggle-${key}`, grow: 1, minW: 0, gap: 6, align: "center", focusable: true, help: open ? "Collapse this group" : "Expand this group", onPress: () => setCollapsed(toggleCollapsed(collapsed(), key)) }, [
            ui.text(open ? "▾" : "▸", MUTED),
            ui.icon(group.kind === "repo" ? "folder" : group.kind === "topic" ? "bullet-list" : "checklist", { size: 16 }),
            ui.rich([{ text: group.name.slice(0, slash + 1), color: "text-weak" }, { text: group.name.slice(slash + 1), weight: "semibold" }], { grow: 1, minW: 0 })
          ]),
          ui.text(String(group.prs.length), MUTED),
          iconButton(`copy-${key}`, "copy", `Copy these ${group.prs.length} PRs as a list`, () => void ops.copy(group.name, group.prs))
        ]),
        ...open ? [ui.col({ gap: 6, pl: 38 }, group.prs.map((pr) => prRow(pr, merged)))] : []
      ]);
    });
    const setAll = (collapse) => setCollapsed(setAllCollapsed(collapsed(), view.open.map((g) => groupKey(g.kind, g.name, false)), collapse));
    const select = (key, value, options, onChange, help) => ui.select({ key, value, options, minW: 150, grow: 1, ...help ? { help } : {}, onChange: (event) => onChange(event.value) });
    const menuButton = (key, text, onPress, help) => ui.button({ key, text: `${text} ▾`, variant: "outline", size: "small", minW: 150, grow: 1, ...help ? { help } : {}, onPress });
    const sourcesMenu = () => void checklist("sources", "Show", () => [
      { id: "all", title: "All", checked: choicesFor(sessionID).sources.length === SOURCES.length },
      ...SOURCES.map((source) => ({
        id: source,
        title: SOURCE_LABELS[source],
        detail: view.sourceCounts[source] !== undefined ? String(view.sourceCounts[source]) : choicesFor(sessionID).sources.includes(source) ? "⟳" : "–",
        checked: choicesFor(sessionID).sources.includes(source)
      }))
    ], (id) => {
      const now = choicesFor(sessionID).sources;
      if (id === "all")
        choose("sources", now.length === SOURCES.length ? [] : SOURCES);
      else
        choose("sources", SOURCES.filter((s) => s === id ? !now.includes(s) : now.includes(s)));
      reload();
    });
    const reposMenu = () => void checklist("repos", "Repos", () => {
      const { all, ticked } = checklistShown(view.repoFilter, view.repos);
      return [{ id: "all", title: "All", checked: all }, ...view.repos.map((repo) => ({ id: repo, title: repo, checked: ticked.includes(repo) }))];
    }, (id) => {
      const { all, ticked } = checklistShown(view.repoFilter, view.repos);
      choose("repos", toggleChecklist(view.repoFilter, view.repos, id, id === "all" ? !all : !ticked.includes(id)));
    });
    const statusMenu = () => void checklist("statuses", "Status", () => [{ id: "all", title: "All", checked: choicesFor(sessionID).statuses.length === ALL_STATUSES.length }, ...ALL_STATUSES.map((s) => ({ id: s, title: STATUS_LABELS[s], checked: choicesFor(sessionID).statuses.includes(s) }))], (id) => {
      const chosen = choicesFor(sessionID).statuses;
      const on = id === "all" ? chosen.length !== ALL_STATUSES.length : !chosen.includes(id);
      choose("statuses", toggleStatus(chosen, id, on));
    });
    const buttonsMenu = () => void checklist("line-buttons", "Buttons on each PR line", () => ROW_BUTTONS.map((b) => ({ id: b.id, title: b.label, icon: BUTTON_ICONS[b.id], checked: shown(b.id) })), (id) => storage.setItem(HIDDEN_BUTTONS_KEY, toggleButton(hiddenButtons(), id, !shown(id)).join(",")));
    const busyNow = running.length > 0;
    const topLine = ui.row({ gap: 8, align: "center", minH: 28, px: 10, py: 4, radius: 6, fill: "surface-1", border: "border-weak" }, busyNow ? [ui.loader({ size: 14 }), ui.text(running.join(" · "), { size: 12, grow: 1, minW: 0 })] : [ui.icon(status ? "circle-check" : "check", { size: 14 }), ui.text(status ?? (loadedAt ? `Up to date · ${I18n.Date(loadedAt, "monthDayTime")}` : "Up to date"), { size: 12, color: "text-weak" })]);
    const body = [];
    if (view.runs.length > 0) {
      body.push(ui.col({ gap: 6 }, [
        ui.row({ gap: 6, align: "center" }, [ui.icon("settings-gear", { size: 16 }), ui.text("Workflow runs", { ...BOLD, grow: 1 }), ui.text(String(view.runs.length), MUTED)]),
        ui.col({ gap: 6, pl: 22 }, view.runs.map((row) => prLine({
          key: `run-${row.id}`,
          text: [row.label],
          detail: row.detail,
          url: row.url,
          row,
          onStop: () => void ops.stop(row.id).then(refresh(sessionID)),
          ...row.sessionID ? { onOpenSession: () => port.openSession(session.server.id, row.sessionID) } : {}
        })))
      ]));
    }
    if (view.openCount) {
      const count = view.openCount;
      body.push(ui.row({ gap: 8, align: "center", wrap: true }, [
        ui.text(`${count.shown === count.total ? `Showing all ${count.total} PRs` : `Showing ${count.shown} of ${count.total} PRs`}${count.groupKind ? ` in ${count.groups} ${count.groupKind}${count.groups === 1 ? "" : "s"}` : ""}${view.unsearched.length > 0 ? ` (${view.unsearched.map((u) => SOURCE_LABELS[u]).join(" and ")} not searched)` : ""}`, MUTED),
        ...count.groupKind && count.groups > 1 ? [ui.button({ key: "collapse-all", text: "Collapse all", variant: "ghost", size: "small", onPress: () => setAll(true) }), ui.button({ key: "expand-all", text: "Expand all", variant: "ghost", size: "small", onPress: () => setAll(false) })] : []
      ]));
    }
    body.push(view.openEmpty === undefined ? ui.col({ gap: 16 }, groups(view.open, false)) : ui.text(view.openEmpty, { color: "text-weak" }));
    body.push(ui.divider({ mt: 12 }), ui.button({
      key: "merged-toggle",
      text: `${showMerged ? "▾" : "▸"} Recently merged (7 days)`,
      variant: "ghost",
      size: "small",
      onPress: () => {
        showMerged = !showMerged;
        reload();
      }
    }));
    if (showMerged) {
      if (!view.merged)
        body.push(ui.text("Loading…", { color: "text-weak" }));
      else if (view.mergedEmpty !== undefined)
        body.push(ui.text(view.mergedEmpty, { color: "text-weak" }));
      else
        body.push(ui.col({ gap: 6 }, (view.merged[0]?.prs ?? []).map((pr) => prRow(pr, true))));
    }
    return ui.col({ w: "full", h: "full", scrollY: true, pad: 12, gap: 16, align: "stretch" }, [
      topLine,
      store.paused ? ui.text(store.paused, { color: "status-warning" }) : null,
      ui.row({ gap: 8, align: "center" }, [
        ui.field({ key: "search", editor: search, placeholder: "Search title, repo or #number", icon: "magnifying-glass", clearable: choices.search !== "", grow: 1, minW: 0 }),
        iconButton("buttons-menu", "sliders", "Buttons on each PR line", buttonsMenu),
        iconButton("reload", "refresh", "Reload, and make every watch check GitHub now", () => {
          if (myPrsLoading === 0)
            reload();
          ops.checkNow();
        })
      ]),
      ui.row({ gap: 8, align: "center", wrap: true }, [
        menuButton("sources", sourceSummary(choices.sources), sourcesMenu, sourceTooltip(choices.sources)),
        select("watched", choices.watched, Object.keys(WATCHED_LABELS).map((w) => ({ value: w, label: WATCHED_LABELS[w] })), (v) => choose("watched", v), "Only PRs a session watches, or this session"),
        select("grouping", choices.grouping, [
          { value: "repo", label: "Group by: Repo" },
          { value: "topic", label: "Group by: Topic" },
          { value: "none", label: "Group by: None" }
        ], (v) => {
          choose("grouping", v);
          loadTopics(sessionID);
        }),
        select("sort", view.effectiveSort, SORTS2.filter((s) => !(s.value === "name" && view.sortByNameDisabled && s.value !== view.effectiveSort)), (v) => choose("sort", v))
      ]),
      ui.row({ gap: 16, align: "center", wrap: true }, [
        ui.checkbox({ key: "drafts", text: "Show drafts", checked: choices.drafts, onChange: (e) => choose("drafts", e.checked) }),
        ui.checkbox({ key: "ignored", text: "Show ignored", checked: choices.showIgnored, help: "PRs you ignored (right-click a PR), dimmed", onChange: (e) => choose("showIgnored", e.checked) }),
        ui.spacer({}),
        ui.button({
          key: "more-filters",
          text: `${moreFilters ? "▾" : "▸"} More filters${hiddenFilters > 0 ? ` (${hiddenFilters} set)` : ""}`,
          variant: "ghost",
          size: "small",
          onPress: () => {
            moreFilters = !moreFilters;
            changed.Fire();
          }
        })
      ]),
      moreFilters ? ui.row({ gap: 8, align: "center", wrap: true }, [
        select("org", choices.organisation, [{ value: "", label: "Org: All" }, ...view.organisations.map((org) => ({ value: org, label: `Org: ${org}` }))], (v) => choose("organisation", v)),
        menuButton("repos", repoSummary(view.repoFilter, view.repos), reposMenu),
        menuButton("statuses", statusSummary(choices.statuses), statusMenu)
      ]) : null,
      !store.paused && myPrsError ? ui.text(`Could not load your PRs: ${myPrsError}`, { color: "status-danger" }) : null,
      choices.grouping === "topic" && topicsError ? ui.text(`Grouped by repo: ${topicsError}`, MUTED) : null,
      ...store.open !== undefined || store.rowsLoaded ? body : [ui.text("Loading…", { color: "text-weak" })]
    ]);
  };
  ctx.AddPanel({
    id: "watches",
    title: PRS_TAB.title,
    icon: "github",
    first: true,
    fallback: true,
    list: () => [{ instance: PRS_TAB.id, title: PRS_TAB.title, pinned: PRS_TAB.pinned, fallback: PRS_TAB.fallback, icon: "github" }],
    render: (view, props) => view.Memo("prs", `${changed.Version()}:${search.Version()}:${kv.Version()}:${props.sessionId}:${props.width}`, () => prsPanel(props.sessionId, props.directory))
  });
  ctx.AddComposerPill({
    id: "watches",
    show: (props) => {
      changed.Version();
      const pill = pillView(sessionRows(store.rows, props.sessionId));
      if (!pill)
        return;
      return { icon: "github", label: pill.label, ...LOOK[pill.worst].tone ? { tone: LOOK[pill.worst].tone } : {}, title: TITLE };
    },
    run: (props) => openList(props)
  });
  const ANCHOR_GUESSES = [`composer-pill:${"pr-watch"}:watches`, "composer-pill:pr-watch.watches", "pr-watch:watches", "pr-watch.watches", "pr-watch/watches"];
  const openList = (props) => {
    const data = { sessionId: props.sessionId, directory: props.directory };
    try {
      if (Popover.IsOpen("watches-popover"))
        return Popover.Close();
    } catch (err) {
      console.warn("pr-watch: popover state unavailable, using the dialog:", String(err));
      return Dialog.Open("watches", data);
    }
    const attempt = (index) => {
      if (index >= ANCHOR_GUESSES.length) {
        console.warn("pr-watch: no anchor key opened the popover; using the dialog");
        return Dialog.Open("watches", data);
      }
      try {
        Popover.Open({ id: "watches-popover", anchorKey: ANCHOR_GUESSES[index], side: "top", align: "start", data });
      } catch (err) {
        console.warn("pr-watch: popover failed, using the dialog:", String(err));
        return Dialog.Open("watches", data);
      }
      task.delay(0.25, () => {
        if (Popover.IsOpen("watches-popover"))
          console.log("pr-watch: popover anchored at", ANCHOR_GUESSES[index]);
        else
          attempt(index + 1);
      });
    };
    attempt(0);
  };
  const listBody = (data) => {
    const { sessionId, directory } = data ?? {};
    if (!sessionId)
      return null;
    const rows = sessionRows(store.rows, sessionId);
    const session = sessionOf(sessionId, directory);
    return ui.col({ w: "full", gap: 8, pad: 4 }, [
      ui.row({ gap: 6, align: "center" }, [
        ui.text(`${rows.length} watched in this session`, { ...MUTED, grow: 1 }),
        iconButton("copy-all", "copy", "Copy all as a list", () => void ops.copy("this session", copyItems(rows)))
      ]),
      ...rows.map((row) => watchLine(row, session, false))
    ]);
  };
  ctx.AddPopover({ id: "watches-popover", title: TITLE, width: 720, render: (view, props) => listBody(props.data) });
  ctx.AddDialog({ id: "watches", title: TITLE, size: "large", render: (view, props) => listBody(props.data) });
});
