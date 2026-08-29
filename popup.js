(() => {
  "use strict";

  // ─── State ─────────────────────────────────────────────────────────────────
  let actions        = [];
  let state          = { recording: false };
  let temporaryTool  = null;
  let currentPattern = null;
  let lastResult     = null;

  // ─── DOM shortcuts ──────────────────────────────────────────────────────────
  const $ = id => document.getElementById(id);
  const el = {
    status:       $("status"),
    workspace:    $("workspaceCard"),
    live:         $("liveCard"),
    start:        $("start"),
    stop:         $("stop"),
    timeline:     $("timeline"),
    actionCount:  $("actionCount"),
    pattern:      $("patternCard"),
    tool:         $("toolCard"),
    toolName:     $("toolName"),
    toolMeta:     $("toolMeta"),
    inputRow:     $("inputRow"),
    productInput: $("productInput"),
    siteList:     $("siteList"),
    execute:      $("executeTool"),
    result:       $("resultCard"),
    destroy:      $("destroyTool"),
    buildManual:  $("buildManual"),
    clear:        $("clear"),
    close:        $("close")
  };

  // ─── Messaging ──────────────────────────────────────────────────────────────
  function send(message) {
    return new Promise(resolve => {
      try {
        chrome.runtime.sendMessage(message, response => {
          const err = chrome.runtime.lastError;
          resolve(err ? { success: false, error: err.message } : (response || { success: true }));
        });
      } catch (e) {
        resolve({ success: false, error: e.message });
      }
    });
  }

  // ─── Load all state from background ────────────────────────────────────────
  function load() {
    return send({ type: "GET_ACTIONS" }).then(response => {
      if (response && response.success) {
        actions        = response.actions || [];
        state          = response.state   || { recording: false };
        temporaryTool  = response.tool    || null;
        lastResult     = response.result  || null;
      }
      render();
    });
  }

  // ─── Intent classification ──────────────────────────────────────────────────
  function intentOf(action) {
    if (!action) return "";
    if (action.type === "SEARCH" || (action.type === "INPUT" && action.semantic === "search")) return "SEARCH";
    if (action.type === "INPUT")          return "INPUT";
    if (action.type === "CLICK")          return "CLICK";
    if (action.type === "PRODUCT_VIEW")   return "PRODUCT_VIEW";
    if (action.type === "PRICE_DETECTED") return "PRICE_DETECTED";
    if (action.type === "NAVIGATION")     return "NAVIGATION";
    return "";
  }

  // Collapse consecutive identical intents (e.g. CLICK CLICK → one CLICK)
  function collapseIntents(entries) {
    const out = [];
    for (const entry of entries) {
      const intent = intentOf(entry.action);
      if (!intent) continue;
      if (out.length && out[out.length - 1].intent === intent) {
        out[out.length - 1].entry = entry; // keep the latest
      } else {
        out.push({ intent, entry });
      }
    }
    return out;
  }

  // Return the most recent explicit search / input value from an action list
  function searchValueFrom(actionList) {
    const rev = actionList.slice().reverse();
    const s = rev.find(a => a.type === "SEARCH" && a.value);
    if (s) return s.value;
    const i = rev.find(a => a.type === "INPUT" && a.semantic === "search" && a.value);
    return i ? i.value : "";
  }

  // ─── Clean single-repetition extraction ────────────────────────────────────
  /**
   * Given all recorded actions for one domain, extract ONE clean replay
   * sequence representing the LAST complete workflow the user performed.
   *
   * Strategy:
   *  1. Find the last NAVIGATION boundary — everything after it is the
   *     most recent interaction on this domain.
   *  2. If no NAVIGATION exists, use all replayable actions.
   *  3. Keep CLICK, INPUT, and SEARCH in their original order.
   *  4. Do NOT remove INPUT actions — they carry the typed value and
   *     target element.  Removing them breaks replay for any workflow
   *     that includes non-search inputs (e.g. form fields, Maps search).
   *  5. Cap at 20 actions to stay reasonable.
   */
  function extractOneCleanSequence(domainActions) {
    const replayable = ["CLICK", "INPUT", "SEARCH"];

    // Find the last NAVIGATION index as the boundary for "latest repetition"
    let boundaryIdx = -1;
    for (let i = domainActions.length - 1; i >= 0; i--) {
      if (domainActions[i].type === "NAVIGATION") { boundaryIdx = i; break; }
    }

    // Take everything after the last NAVIGATION (or all if no navigation)
    const slice = domainActions.slice(boundaryIdx + 1);

    // If the slice has no replayable actions, fall back to the full list
    const candidate = slice.filter(a => replayable.includes(a.type));
    if (candidate.length === 0) {
      return domainActions.filter(a => replayable.includes(a.type)).slice(-20);
    }
    return candidate.slice(-20);
  }

  // ─── Pattern detection ──────────────────────────────────────────────────────

  /**
   * PRIMARY — Price-comparison:
   * SEARCH → PRODUCT_VIEW → PRICE_DETECTED on each of ≥2 domains.
   */
  function findPricePattern(domains) {
    const sites = [];
    for (const [domain, entries] of domains) {
      const useful = entries.filter(e => e.action.type !== "PAGE_OPENED");
      const si = useful.findIndex(e => intentOf(e.action) === "SEARCH");
      if (si < 0) continue;
      const pi = useful.findIndex((e, i) => i > si && intentOf(e.action) === "PRODUCT_VIEW");
      if (pi < 0) continue;
      const ri = useful.findIndex((e, i) => i > pi && intentOf(e.action) === "PRICE_DETECTED");
      if (ri < 0) continue;

      const startEntry = useful[si];
      const endEntry   = useful[ri];
      const firstPage  = entries.find(e => e.action.type === "PAGE_OPENED");
      // One clean sequence for replay (no redundant INPUT alongside SEARCH)
      const rawActions = actions
        .slice(startEntry.index, endEntry.index + 1)
        .filter(a => a.domain === domain && !["PAGE_OPENED", "NAVIGATION"].includes(a.type));
      const searchSelectors = new Set(rawActions.filter(a => a.type === "SEARCH").map(a => a.selector));
      const siteActions = rawActions.filter(a => !(a.type === "INPUT" && searchSelectors.has(a.selector)));

      sites.push({
        domain,
        startUrl:   firstPage ? firstPage.action.url : startEntry.action.url,
        actions:    siteActions,
        inputValue: searchValueFrom(useful.map(e => e.action))
      });
    }
    if (sites.length < 2) return null;
    return {
      name:        "Product Price Comparison",
      explanation: "You searched for a product, viewed it, and detected prices across multiple sites.",
      types:       ["SEARCH", "PRODUCT_VIEW", "PRICE_DETECTED"],
      repetitions: sites.length,
      websites:    sites.map(s => s.domain),
      confidence:  Math.min(98, 70 + sites.length * 8),
      sites,
      defaultInput: sites.find(s => s.inputValue)?.inputValue || ""
    };
  }

  /**
   * SECONDARY — Generic multi-site repeated workflow (≥2 domains).
   * Each site contributes ONE clean replay sequence.
   */
  function findMultiSitePattern(domains) {
    const sequences = [];
    for (const [domain, entries] of domains) {
      const seq = collapseIntents(entries.filter(e => e.action.type !== "PAGE_OPENED"));
      if (seq.length >= 2) sequences.push({ domain, entries, sequence: seq });
    }
    if (sequences.length < 2) return null;

    const base = sequences[0].sequence;
    let best = null;

    outer:
    for (let size = Math.min(4, base.length); size >= 2; size--) {
      for (let start = 0; start + size <= base.length; start++) {
        const candidate = base.slice(start, start + size).map(item => item.intent);
        const matching = sequences.filter(site =>
          site.sequence.some((_, idx) =>
            idx + size <= site.sequence.length &&
            candidate.every((intent, offset) => site.sequence[idx + offset].intent === intent)
          )
        );
        if (matching.length >= 2) { best = { candidate, matching }; break outer; }
      }
    }
    if (!best) return null;

    const sites = best.matching.map(site => {
      const firstPage = site.entries.find(e => e.action.type === "PAGE_OPENED");
      // Use extractOneCleanSequence to get only the last clean repetition
      const cleanActions = extractOneCleanSequence(site.entries.map(e => e.action));
      const startUrl = firstPage
        ? firstPage.action.url
        : (cleanActions[0] ? cleanActions[0].url : site.entries[0].action.url);
      return {
        domain:     site.domain,
        startUrl,
        actions:    cleanActions,
        inputValue: searchValueFrom(site.entries.map(e => e.action))
      };
    });

    return {
      name:        "Repeated Workflow",
      explanation: "AutoCraft found the same sequence of actions across multiple websites.",
      types:       best.candidate,
      repetitions: sites.length,
      websites:    sites.map(s => s.domain),
      confidence:  Math.min(94, 60 + sites.length * 7 + best.candidate.length * 4),
      sites,
      defaultInput: sites.find(s => s.inputValue)?.inputValue || ""
    };
  }

  /**
   * TERTIARY — Single-site workflow.
   * Visits to one domain with ≥2 meaningful actions.
   * Uses extractOneCleanSequence so the tool replays the workflow ONCE,
   * not once per repetition recorded.
   */
  function findSingleSitePattern(domains) {
    if (domains.size !== 1) return null;
    const [domain, entries] = [...domains.entries()][0];

    const useful = entries.filter(e => !["PAGE_OPENED", "NAVIGATION"].includes(e.action.type));
    if (useful.length < 2) return null;

    const firstPage = entries.find(e => e.action.type === "PAGE_OPENED");

    // *** KEY FIX: extract only the LAST clean workflow repetition ***
    const cleanActions = extractOneCleanSequence(entries.map(e => e.action));
    if (!cleanActions.length) return null;

    const types = [...new Set(cleanActions.map(a => intentOf(a)).filter(Boolean))];

    return {
      name:        "Recorded Workflow",
      explanation: `AutoCraft recorded your workflow on ${domain}. The last complete sequence will be replayed.`,
      types,
      repetitions: 1,
      websites:    [domain],
      confidence:  75,
      sites: [{
        domain,
        startUrl:   firstPage ? firstPage.action.url : cleanActions[0].url,
        actions:    cleanActions,
        inputValue: searchValueFrom(cleanActions)
      }],
      defaultInput: searchValueFrom(cleanActions)
    };
  }

  /** Master pattern finder: tries price → multi-site → single-site. */
  function findPattern(recordedActions) {
    const domains = new Map();
    recordedActions.forEach((action, index) => {
      if (!action || !action.domain) return;
      if (!domains.has(action.domain)) domains.set(action.domain, []);
      domains.get(action.domain).push({ action, index });
    });
    if (!domains.size) return null;

    return findPricePattern(domains) ||
           findMultiSitePattern(domains) ||
           findSingleSitePattern(domains);
  }

  // ─── Render helpers ─────────────────────────────────────────────────────────

  function renderStatus() {
    const live = Boolean(state.recording);
    el.status.className = `status-pill${live ? " live" : ""}`;
    el.status.querySelector("span:last-child").textContent =
      live ? "Recording" : (temporaryTool ? "Tool ready" : "Ready");
    el.workspace.classList.toggle("hidden", live);
    el.live.classList.toggle("hidden", !live);
  }

  function renderTimeline() {
    el.actionCount.textContent = `${actions.length} action${actions.length === 1 ? "" : "s"}`;
    el.timeline.textContent = "";

    if (!actions.length) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = state.recording
        ? "Waiting for browser activity…"
        : "Start an observation to capture your first workflow.";
      el.timeline.appendChild(empty);
      return;
    }

    // Summary counters
    const counts = { CLICK: 0, INPUT: 0, SEARCH: 0, NAVIGATION: 0, PAGE_OPENED: 0 };
    actions.forEach(a => { if (a.type in counts) counts[a.type]++; });

    const grid = document.createElement("div");
    grid.className = "summary-grid";
    [["CLICK", "Clicks"], ["INPUT", "Inputs"], ["NAVIGATION", "Navigations"]].forEach(([type, label]) => {
      const m = document.createElement("div");
      m.className = "metric";
      const strong = document.createElement("strong");
      strong.textContent = counts[type];
      const span = document.createElement("span");
      span.textContent = label;
      m.append(strong, span);
      grid.appendChild(m);
    });
    el.timeline.appendChild(grid);

    // Action list — newest first, max 80
    actions.slice(-80).reverse().forEach(action => {
      const item = document.createElement("div");
      item.className = "action";

      const head = document.createElement("div");
      head.className = "action-head";

      const badge = document.createElement("span");
      badge.className = "action-type";
      badge.textContent = action.type;

      const domain = document.createElement("span");
      domain.className = "action-domain";
      domain.textContent = action.domain || "";

      head.append(badge, domain);

      const detail = document.createElement("div");
      detail.className = "action-detail";
      detail.textContent = action.value || action.text || action.url || "";

      item.append(head, detail);
      el.timeline.appendChild(item);
    });
  }

  function renderPattern() {
    currentPattern = findPattern(actions);
    el.pattern.textContent = "";
    el.pattern.classList.toggle("hidden", !currentPattern || Boolean(temporaryTool));
    if (!currentPattern || temporaryTool) return;

    const title = document.createElement("div");
    title.className = "pattern-title";
    title.textContent = "🧠 Pattern detected";

    const text = document.createElement("p");
    text.textContent = currentPattern.explanation;

    const flow = document.createElement("div");
    flow.className = "flow";
    flow.textContent = currentPattern.types.join("  →  ");

    const chips = document.createElement("div");
    chips.className = "chips";
    currentPattern.websites.forEach(site => {
      const chip = document.createElement("span");
      chip.className = "chip";
      chip.textContent = `✓ ${site}`;
      chips.appendChild(chip);
    });

    const confidence = document.createElement("div");
    confidence.className = "confidence";
    const reps = document.createElement("span");
    reps.textContent = `${currentPattern.repetitions} site${currentPattern.repetitions === 1 ? "" : "s"} detected`;
    const score = document.createElement("strong");
    score.textContent = `${currentPattern.confidence}% confidence`;
    confidence.append(reps, score);

    const build = document.createElement("button");
    build.className = "primary";
    build.style.marginTop = "12px";
    build.textContent = "Build Temporary Tool";
    build.addEventListener("click", buildTool);

    el.pattern.append(title, text, flow, chips, confidence, build);
  }

  function renderTool() {
    el.tool.classList.toggle("hidden", !temporaryTool);
    if (!temporaryTool) return;

    el.toolName.textContent = temporaryTool.name || "Temporary Workflow Tool";
    el.toolMeta.textContent =
      `${(temporaryTool.sites || []).length} captured site${(temporaryTool.sites || []).length === 1 ? "" : "s"} · built from recorded actions`;

    // Show the smart input row only when the workflow has INPUT or SEARCH actions
    const hasInput = (temporaryTool.sites || []).some(s =>
      (s.actions || []).some(a => ["SEARCH", "INPUT"].includes(a.type))
    );
    el.inputRow.classList.toggle("hidden", !hasInput);
    if (hasInput && document.activeElement !== el.productInput) {
      el.productInput.value = temporaryTool.inputValue || "";
    }

    el.siteList.textContent = "";
    (temporaryTool.sites || []).forEach(site => {
      const item = document.createElement("li");
      const check = document.createElement("span");
      check.className = "check";
      check.textContent = "✓";
      const label = document.createElement("span");
      label.textContent = site.domain;
      item.append(check, label);
      el.siteList.appendChild(item);
    });

    renderResult();
  }

  function parsePrice(value) {
    const m = String(value || "").replace(/,/g, "").match(/\d+(?:\.\d+)?/);
    return m ? Number(m[0]) : NaN;
  }

  function renderResult() {
    el.result.textContent = "";
    el.result.classList.toggle("hidden", !lastResult);
    if (!lastResult) return;

    const heading = document.createElement("strong");
    heading.textContent = lastResult.success ? "Execution complete" : "Execution encountered problems";
    el.result.appendChild(heading);

    const priceRows = [];
    (lastResult.sites || []).forEach(site => {
      const row = document.createElement("div");
      row.className = "result-row";

      const name = document.createElement("span");
      name.textContent = site.domain;

      const statusEl = document.createElement("strong");
      let statusText = "Completed";
      if      (site.status === "failed")                statusText = "Failed";
      else if (site.status === "no_price")              statusText = "No price found";
      else if (site.status === "complete_with_warnings") statusText = "Done (with warnings)";

      // Override with actual price when available
      if (site.prices && site.prices.length) {
        statusText = site.prices[0].value;
        priceRows.push({ domain: site.domain, value: site.prices[0].value, numeric: parsePrice(site.prices[0].value) });
      }
      statusEl.textContent = statusText;
      statusEl.style.color = (site.status === "failed" || site.status === "no_price")
        ? "var(--red)"
        : site.status === "complete_with_warnings" ? "#b06b00" : "var(--green)";

      row.append(name, statusEl);
      el.result.appendChild(row);

      (site.errors || []).forEach(errText => {
        const errEl = document.createElement("div");
        errEl.className = "error";
        errEl.textContent = errText;
        el.result.appendChild(errEl);
      });
    });

    // Lowest price callout (shopping workflows only)
    if (priceRows.length) {
      const comparable = priceRows.filter(r => Number.isFinite(r.numeric));
      if (comparable.length) {
        comparable.sort((a, b) => a.numeric - b.numeric);
        const low = document.createElement("div");
        low.className = "lowest";
        low.textContent = `🏆 Lowest: ${comparable[0].domain} · ${comparable[0].value}`;
        el.result.appendChild(low);
      }
    }

    if (lastResult.error) {
      const errEl = document.createElement("div");
      errEl.className = "error";
      errEl.textContent = lastResult.error;
      el.result.appendChild(errEl);
    }
  }

  // ─── Master render ───────────────────────────────────────────────────────────
  function render() {
    renderStatus();
    renderTimeline();
    renderPattern();
    renderTool();

    // Manual build button: show only when no pattern was auto-detected and no tool exists yet
    const showManual = !state.recording &&
      actions.length >= 2 &&
      !currentPattern &&
      !temporaryTool;
    el.buildManual.classList.toggle("hidden", !showManual);
  }

  // ─── Tool creation ───────────────────────────────────────────────────────────

  function buildTool() {
    if (!currentPattern) return;
    temporaryTool = {
      id:         `tool-${Date.now()}`,
      name:       `${currentPattern.name} Tool`,
      createdAt:  Date.now(),
      inputValue: currentPattern.defaultInput,
      workflow:   currentPattern.types,
      sites:      currentPattern.sites.map(s => ({
        domain:   s.domain,
        startUrl: s.startUrl,
        actions:  s.actions   // already cleaned by pattern detection
      }))
    };
    send({ type: "SAVE_TOOL", tool: temporaryTool }).then(() => render());
  }

  /**
   * Manual build: create a tool from the current recording when auto-detection
   * found no pattern.  Uses extractOneCleanSequence per domain.
   */
  function buildToolManually() {
    if (!actions.length) return;

    const domainMap = new Map();
    actions.forEach(action => {
      if (!action || !action.domain) return;
      if (!domainMap.has(action.domain)) domainMap.set(action.domain, []);
      domainMap.get(action.domain).push(action);
    });

    const sites = [];
    for (const [domain, domainActions] of domainMap) {
      const firstPage = domainActions.find(a => a.type === "PAGE_OPENED");
      const cleanActions = extractOneCleanSequence(domainActions);
      if (!cleanActions.length) continue;
      sites.push({
        domain,
        startUrl:   firstPage ? firstPage.url : cleanActions[0].url,
        actions:    cleanActions,
        inputValue: searchValueFrom(cleanActions)
      });
    }
    if (!sites.length) return;

    const types = [...new Set(sites.flatMap(s => s.actions.map(a => intentOf(a)).filter(Boolean)))];

    temporaryTool = {
      id:         `tool-${Date.now()}`,
      name:       "Recorded Workflow Tool",
      createdAt:  Date.now(),
      inputValue: sites.find(s => s.inputValue)?.inputValue || "",
      workflow:   types,
      sites:      sites.map(s => ({ domain: s.domain, startUrl: s.startUrl, actions: s.actions }))
    };
    send({ type: "SAVE_TOOL", tool: temporaryTool }).then(() => render());
  }

  // ─── Button handlers ─────────────────────────────────────────────────────────

  el.start.addEventListener("click", () => {
    el.start.disabled = true;
    send({ type: "START_OBSERVATION" }).then(response => {
      el.start.disabled = false;
      if (response.success) load();
    });
  });

  el.stop.addEventListener("click", () => {
    send({ type: "STOP_OBSERVATION" }).then(response => {
      if (response.success) load();
    });
  });

  el.execute.addEventListener("click", () => {
    if (!temporaryTool) return;

    // Smart Input: the field is only mandatory when the tool has INPUT/SEARCH actions
    const hasInput = (temporaryTool.sites || []).some(s =>
      (s.actions || []).some(a => ["SEARCH", "INPUT"].includes(a.type))
    );
    const value = el.productInput.value.trim();
    if (hasInput && !value) {
      el.productInput.focus();
      el.productInput.style.borderColor = "var(--red)";
      setTimeout(() => { el.productInput.style.borderColor = ""; }, 1500);
      return;
    }

    el.execute.disabled = true;
    el.execute.textContent = "Replaying workflow…";

    send({ type: "REPLAY_WORKFLOW", tool: temporaryTool, inputValue: value })
      .then(response => {
        el.execute.disabled = false;
        el.execute.textContent = "Execute Tool";
        lastResult = response;
        // Update the stored default so the input field shows what was last used
        if (value) temporaryTool.inputValue = value;
        render();
      });
  });

  el.destroy.addEventListener("click", () => {
    send({ type: "DESTROY_TOOL" }).then(response => {
      if (response.success) {
        temporaryTool = null;
        lastResult    = null;
        render();
      }
    });
  });

  el.buildManual.addEventListener("click", buildToolManually);

  el.clear.addEventListener("click", () => {
    send({ type: "CLEAR_ACTIONS" }).then(response => {
      if (response.success) {
        actions        = [];
        currentPattern = null;
        render();
      }
    });
  });

  el.close.addEventListener("click", () => window.close());

  // ─── Live storage sync ───────────────────────────────────────────────────────
  if (chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && (
        changes.autocraftActions ||
        changes.autocraftState   ||
        changes.autocraftTemporaryTool ||
        changes.autocraftLastResult
      )) load();
    });
  }

  // ─── Boot ────────────────────────────────────────────────────────────────────
  load();
})();
