// Plain DOM, no build step. Every value from the API is inserted as text, never as
// HTML: documents are untrusted input and end up in traces.

const list = document.getElementById("run-list");
const detail = document.getElementById("detail");
const filters = document.getElementById("filters");
let selected = window.location.hash.slice(1) || null;

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "class") el.className = value;
    else el.setAttribute(key, value);
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : String(child));
  }
  return el;
}

const fmt = {
  int: (n) => (n ?? 0).toLocaleString("en-US"),
  usd: (n) => (n === null || n === undefined ? "n/a" : `$${n.toFixed(n < 0.01 ? 5 : 4)}`),
  ms: (n) => {
    if (n >= 1000) return `${(n / 1000).toFixed(1)} s`;
    if (n >= 10) return `${Math.round(n)} ms`;
    return n < 0.1 ? "<0.1 ms" : `${n.toFixed(1)} ms`;
  },
  when: (iso) =>
    new Date(iso).toLocaleString("en-GB", {
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    }),
  status: (s) => s.split("_").join(" "),
};

function status(value) {
  return h("span", { class: `status ${value}` }, fmt.status(value));
}

async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return res.json();
}

async function refreshList() {
  const params = new URLSearchParams({ limit: "100" });
  for (const [key, value] of new FormData(filters)) if (value) params.set(key, String(value));
  const { runs } = await getJson(`/runs?${params}`);
  list.replaceChildren(
    ...runs.map((run) =>
      h(
        "li",
        {},
        h(
          "a",
          { href: `#${run.id}`, "aria-current": run.id === selected ? "true" : null },
          h("span", { class: "run-name" }, run.sourceName ?? run.id),
          status(run.status),
          h(
            "span",
            { class: "run-meta muted" },
            `${run.documentType ?? "unclassified"} · ${run.modelCalls} model calls · ${fmt.when(run.createdAt)}`,
          ),
          run.blockedCalls || run.approvedCalls || run.rejectedCalls
            ? h(
                "span",
                { class: "run-flags" },
                run.blockedCalls
                  ? h("span", { class: "status blocked" }, `${run.blockedCalls} blocked by policy`)
                  : null,
                run.approvedCalls
                  ? h(
                      "span",
                      { class: "status approved" },
                      `${run.approvedCalls} approved by reviewer`,
                    )
                  : null,
                run.rejectedCalls
                  ? h(
                      "span",
                      { class: "status rejected" },
                      `${run.rejectedCalls} rejected by reviewer`,
                    )
                  : null,
              )
            : null,
        ),
      ),
    ),
  );
  if (runs.length === 0) {
    const filtered = [...new FormData(filters).values()].some(Boolean);
    list.append(
      h("li", { class: "muted" }, h("a", {}, filtered ? "No runs match." : "No runs yet.")),
    );
  }
}

function tiles(run) {
  const tile = (value, label) =>
    h(
      "div",
      { class: "tile" },
      h("div", { class: "value" }, value),
      h("div", { class: "label muted" }, label),
    );
  const input = run.inputTokens + run.cacheReadTokens + run.cacheWriteTokens;
  return h(
    "div",
    { class: "tiles" },
    tile(fmt.int(run.modelCalls), "model calls"),
    tile(`${fmt.int(input)} / ${fmt.int(run.outputTokens)}`, "tokens in / out"),
    tile(
      fmt.usd(run.costUsd),
      run.standInFor ? `est. cost at ${run.standInFor} prices` : "est. cost",
    ),
    tile(fmt.ms(run.activeMs), "active time"),
  );
}

function policyLines(hits) {
  return hits.map((hit) => h("div", { class: "policy" }, h("b", {}, hit.rule), ` ${hit.reason}`));
}

function banner(run, steps) {
  if (run.status === "awaiting_approval") {
    const held = steps.filter((s) => s.status === "awaiting_approval").slice(-3);
    return h(
      "div",
      { class: "banner", role: "status" },
      h("strong", {}, "Waiting for a human decision"),
      held.map((s) => policyLines(s.policy?.hits ?? [])),
      h("code", {}, `clerk approve ${run.id} --note "..."`),
      h("code", {}, `clerk reject ${run.id} --reason "..."`),
    );
  }
  if (run.status === "failed") {
    return h(
      "div",
      { class: "banner failed", role: "status" },
      h("strong", {}, `Failed: ${run.failureReason}. `),
      run.failureDetail ?? "",
      run.retryable ? h("code", {}, `clerk retry ${run.id}`) : null,
    );
  }
  return run.summary ? h("p", { class: "summary" }, run.summary) : null;
}

// A stand-in model answers instantly, so its timing would say nothing about Claude's.
function timed(step, run) {
  return !(step.kind === "model" && run.standInFor);
}

function numbers(step, run) {
  const parts = [timed(step, run) ? fmt.ms(step.latencyMs) : "—"];
  if (step.kind === "model") {
    parts.push(
      `${fmt.int(step.inputTokens)} in / ${fmt.int(step.outputTokens)} out`,
      fmt.usd(step.costUsd),
    );
  }
  return parts.join(" · ");
}

function stepRow(step, run, maxLatency) {
  const width = timed(step, run) ? Math.max(1, (step.latencyMs / maxLatency) * 100) : 0;
  const approval = step.policy?.approval;
  return h(
    "li",
    { class: "step" },
    h("span", { class: "seq" }, step.seq),
    h("span", { class: "kind" }, step.kind),
    h("span", { class: "name" }, step.name),
    status(step.status),
    h(
      "div",
      {
        class: "bar-track",
        title: timed(step, run)
          ? `${step.name}: ${fmt.ms(step.latencyMs)}`
          : `${step.name}: stand-in model, latency not measured`,
      },
      width > 0 ? h("div", { class: "bar", style: `width:${width.toFixed(1)}%` }) : null,
    ),
    h("span", { class: "nums" }, numbers(step, run)),
    h(
      "div",
      { class: "step-extra" },
      policyLines(step.policy?.hits ?? []),
      approval
        ? h(
            "div",
            { class: "policy muted" },
            `${approval.approved ? "approved" : "rejected"} by ${approval.reviewer}`,
          )
        : null,
      h(
        "details",
        {},
        h("summary", {}, "input / output"),
        h("pre", {}, JSON.stringify({ input: step.input, output: step.output }, null, 2)),
      ),
    ),
  );
}

async function showRun(id) {
  const { run, steps } = await getJson(`/runs/${encodeURIComponent(id)}`);
  // The floor keeps millisecond jitter between fast tool calls from drawing full-width bars.
  const maxLatency = Math.max(100, ...steps.filter((s) => timed(s, run)).map((s) => s.latencyMs));
  detail.replaceChildren(
    h("h1", {}, run.sourceName ?? run.id),
    h(
      "div",
      { class: "muted" },
      h("code", {}, run.id),
      " · ",
      status(run.status),
      ` · ${run.documentType ?? "unclassified"} · started ${fmt.when(run.createdAt)}`,
      run.requester ? ` by ${run.requester.name}` : "",
    ),
    tiles(run),
    banner(run, steps),
    h(
      "ol",
      { class: "timeline" },
      steps.map((s) => stepRow(s, run, maxLatency)),
    ),
    h(
      "details",
      { class: "doc" },
      h("summary", {}, "document (redacted)"),
      h("pre", { dir: "auto" }, run.documentPreview),
    ),
  );
}

async function tick() {
  try {
    await refreshList();
    if (selected) await showRun(selected);
  } catch (err) {
    detail.replaceChildren(h("p", { class: "muted" }, String(err)));
  }
}

window.addEventListener("hashchange", () => {
  selected = window.location.hash.slice(1) || null;
  void tick();
});
filters.addEventListener("change", () => void refreshList());
filters.addEventListener("submit", (event) => event.preventDefault());

getJson("/healthz")
  .then((health) => {
    document.getElementById("model").textContent = health.stand_in_for
      ? `model: ${health.model}, standing in for ${health.stand_in_for}`
      : `model: ${health.model}`;
  })
  .catch(() => {});

void tick();
setInterval(() => void tick(), 3000);
