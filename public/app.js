const session = {
  accessToken: sessionStorage.getItem("meterkey.access") || "",
  refreshToken: sessionStorage.getItem("meterkey.refresh") || "",
  email: "",
};
let appTimeZone = "Asia/Dhaka";
const timezoneReady = fetch("/api/config")
  .then((response) => response.ok ? response.json() : null)
  .then((config) => {
    if (config?.time_zone) appTimeZone = config.time_zone;
  })
  .catch(() => {});

const state = { keys: [], events: [], daily: [], models: [], modelsLoading: false, modelLoadError: false, summary: {}, filter: "all", connectTab: "app", connectionSecret: "", connectionModels: [] };
let modelsRequest = Promise.resolve();
let connectionModelTimer;
let connectionModelLookup = 0;
let usageRequestVersion = 0;
let dashboardRefreshTask = null;
let dashboardRefreshTimer = null;
const loginView = document.querySelector("#login-view");
const dashboardView = document.querySelector("#dashboard-view");
const keyDialog = document.querySelector("#key-dialog");
const secretDialog = document.querySelector("#secret-dialog");

renderConnectSnippets();
document.querySelector("#open-connect").addEventListener("click", openConnectDialog);
document.querySelectorAll("[data-close-connect]").forEach((button) => button.addEventListener("click", () => document.querySelector("#connect-dialog").close()));
document.querySelector("#connect-tab-app").addEventListener("click", () => setConnectTab("app"));
document.querySelector("#connect-tab-mcp").addEventListener("click", () => setConnectTab("mcp"));
document.querySelector("#connect-client").addEventListener("change", renderConnectSnippets);
document.querySelector("#connect-mcp-client").addEventListener("change", renderConnectSnippets);
document.querySelector("#connect-model-id").addEventListener("change", renderConnectSnippets);
document.querySelector("#connect-api-key").addEventListener("input", (event) => {
  if (event.currentTarget.value !== state.connectionSecret) {
    clearTimeout(connectionModelTimer);
    connectionModelLookup += 1;
    state.connectionSecret = "";
    state.connectionModels = [];
    setConnectModelOptions([]);
    const modelStatus = document.querySelector("#connect-model-status");
    modelStatus.classList.remove("error");
    modelStatus.textContent = "Paste a key to load the models it can use.";
    const key = event.currentTarget.value.trim();
    if (key.startsWith("cfsk_") && key.length > 20) {
      connectionModelTimer = setTimeout(() => loadConnectionModels(key), 450);
    }
  }
  renderConnectSnippets();
});
document.querySelector("#toggle-connect-key").addEventListener("click", toggleConnectKeyVisibility);
document.querySelector("#copy-connect-key").addEventListener("click", async () => {
  const key = document.querySelector("#connect-api-key").value;
  if (!key) return toast("Paste a Meterkey key or create one first.");
  await copyText(key);
  toast("Meterkey key copied.");
});
document.querySelector("#connect-created-key").addEventListener("click", () => {
  closeSecret();
  openConnectDialog();
});
document.querySelector("#usage-from").addEventListener("change", loadUsage);
document.querySelector("#usage-to").addEventListener("change", loadUsage);
document.querySelector("#usage-key").addEventListener("change", loadUsage);
document.querySelector("#usage-model").addEventListener("change", loadUsage);
document.querySelector("#usage-reset").addEventListener("click", resetUsageFilters);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && !dashboardView.classList.contains("hidden")) {
    refreshDashboard({ loadAvailableModels: false, quiet: true });
  }
});
document.querySelector("#load-key-models").addEventListener("click", loadKeyModels);
document.querySelector("input[name=budget_unlimited]").addEventListener("change", updateBudgetFields);
document.querySelector("#model-search").addEventListener("input", filterModelOptions);
document.querySelector("#model-options").addEventListener("change", updateModelSelectionCount);

document.querySelector("#login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  setLoginError("");
  const form = new FormData(event.currentTarget);
  try {
    const result = await request("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: form.get("email"), password: form.get("password") }),
      auth: false,
    });
    setSession(result);
    await enterDashboard(result.email);
  } catch (error) {
    setLoginError(error.message);
  }
});

document.querySelector("#sign-out").addEventListener("click", async () => {
  await request("/api/auth/logout", { method: "POST" }).catch(() => null);
  state.connectionSecret = "";
  state.connectionModels = [];
  clearTimeout(connectionModelTimer);
  connectionModelLookup += 1;
  document.querySelector("#connect-api-key").value = "";
  document.querySelector("#connect-api-key").type = "password";
  document.querySelector("#toggle-connect-key").textContent = "Show";
  setConnectModelOptions([]);
  const modelStatus = document.querySelector("#connect-model-status");
  modelStatus.classList.remove("error");
  modelStatus.textContent = "Paste a key to load the models it can use.";
  renderConnectSnippets();
  clearSession();
  showLogin();
});

document.querySelector("#new-key").addEventListener("click", () => openKeyDialog());
document.querySelectorAll("[data-open-create]").forEach((button) => button.addEventListener("click", () => openKeyDialog()));
document.querySelectorAll("[data-close-dialog]").forEach((button) => button.addEventListener("click", () => keyDialog.close()));
document.querySelectorAll("[data-close-secret]").forEach((button) => button.addEventListener("click", closeSecret));
document.querySelector("#done-secret").addEventListener("click", closeSecret);
document.querySelector("#copy-secret").addEventListener("click", async () => {
  await copyText(document.querySelector("#created-secret").textContent);
  toast("API key copied to clipboard.");
});
document.querySelectorAll("[data-copy]").forEach((button) => button.addEventListener("click", async () => {
  await copyText(document.getElementById(button.dataset.copy).textContent);
  toast("Copied to clipboard.");
}));
document.querySelectorAll(".filter").forEach((button) => button.addEventListener("click", () => {
  state.filter = button.dataset.filter;
  document.querySelectorAll(".filter").forEach((filter) => filter.classList.toggle("active", filter === button));
  renderKeys();
}));
document.querySelector("#keys-body").addEventListener("click", onKeyAction);
document.querySelector("#key-form").addEventListener("submit", saveKey);

async function boot() {
  await timezoneReady;
  if (!session.accessToken) return showLogin();
  try {
    const result = await request("/api/auth/session");
    await enterDashboard(result.email);
  } catch {
    clearSession();
    showLogin();
  }
}

async function enterDashboard(email) {
  await timezoneReady;
  session.email = email;
  setDefaultUsageDates();
  loginView.classList.add("hidden");
  dashboardView.classList.remove("hidden");
  await refreshDashboard();
  if (!dashboardRefreshTimer) {
    dashboardRefreshTimer = setInterval(() => {
      if (document.visibilityState === "visible" && !dashboardView.classList.contains("hidden")) {
        refreshDashboard({ loadAvailableModels: false, quiet: true });
      }
    }, 30_000);
  }
}

function refreshDashboard({ loadAvailableModels = true, quiet = false } = {}) {
  if (dashboardRefreshTask) return dashboardRefreshTask;
  dashboardRefreshTask = updateDashboard(loadAvailableModels, quiet).finally(() => {
    dashboardRefreshTask = null;
  });
  return dashboardRefreshTask;
}

async function updateDashboard(loadAvailableModels, quiet) {
  try {
    const pending = [request("/api/admin/overview")];
    if (loadAvailableModels) pending.push(loadModels());
    const [overviewResult, modelResult] = await Promise.allSettled(pending);
    if (overviewResult.status === "rejected") throw overviewResult.reason;
    const overview = overviewResult.value;
    state.keys = overview.keys || [];
    state.events = overview.events || [];
    state.daily = overview.daily || [];
    state.summary = overview.summary || {};
    if (modelResult) state.modelLoadError = modelResult.status === "rejected";
    renderUsageFilters();
    renderConnectSnippets();
    renderDashboard();
    await loadUsage({ quiet });
    if (modelResult?.status === "rejected" && !quiet) toast(modelResult.reason.message || "Could not load available models.");
  } catch (error) {
    if (!quiet) toast(error.message || "Could not load gateway data.");
  }
}

function renderDashboard() {
  const summary = state.summary;
  document.querySelector("#stat-spend").textContent = money(summary.cost_usd, true);
  document.querySelector("#stat-active").textContent = number(summary.active_keys);
  document.querySelector("#stat-total-keys").textContent = `${number(summary.total_keys)} ${summary.total_keys === 1 ? "key" : "keys"} created`;
  document.querySelector("#stat-requests").textContent = number(summary.requests);
  document.querySelector("#stat-tokens").textContent = compactNumber(summary.tokens);
  const rangeLabel = usageRangeLabel();
  document.querySelector("#stat-requests-note").textContent = `${rangeLabel} · all tracked requests`;
  document.querySelector("#stat-tokens-note").textContent = `Input + output · ${rangeLabel.toLowerCase()}`;
  document.querySelector("#key-count").textContent = number(state.keys.length);
  renderKeys();
  renderActivity();
  renderChart();
}

function setDefaultUsageDates() {
  const today = dateInTimeZone(new Date(), appTimeZone);
  const from = addCalendarDays(today, -29);
  document.querySelector("#usage-from").value = from;
  document.querySelector("#usage-to").value = today;
}

function resetUsageFilters() {
  setDefaultUsageDates();
  document.querySelector("#usage-key").value = "";
  document.querySelector("#usage-model").value = "";
  loadUsage();
}

function renderUsageFilters() {
  const keySelect = document.querySelector("#usage-key");
  const modelSelect = document.querySelector("#usage-model");
  const selectedKey = keySelect.value;
  const selectedModel = modelSelect.value;
  keySelect.innerHTML = `<option value="">All keys</option>${state.keys.map((key) => `<option value="${escapeHtml(key.id)}">${escapeHtml(key.name)}${key.status === "archived" ? " (archived)" : ""}</option>`).join("")}`;
  const allowedModels = state.keys.flatMap((key) => Array.isArray(key.allowed_models) ? key.allowed_models : []);
  const eventModels = state.events.map((event) => event.model);
  const modelNames = [...new Set([...state.models.map((model) => model.model), ...allowedModels, ...eventModels].filter(Boolean))].sort((a, b) => a.localeCompare(b));
  modelSelect.innerHTML = `<option value="">All models</option>${modelNames.map((model) => `<option value="${escapeHtml(model)}">${escapeHtml(model)}</option>`).join("")}`;
  if ([...keySelect.options].some((option) => option.value === selectedKey)) keySelect.value = selectedKey;
  if ([...modelSelect.options].some((option) => option.value === selectedModel)) modelSelect.value = selectedModel;
}

function usageRangeLabel() {
  const from = document.querySelector("#usage-from").value;
  const to = document.querySelector("#usage-to").value;
  if (!from || !to) return "selected range";
  const today = dateInTimeZone(new Date(), appTimeZone);
  return to === today && from === addCalendarDays(today, -29) ? "Last 30 days" : `${from} to ${to}`;
}

async function loadUsage({ quiet = false } = {}) {
  const from = document.querySelector("#usage-from").value;
  const to = document.querySelector("#usage-to").value;
  if (!from || !to) return;
  if (from > to) {
    document.querySelector("#usage-filter-status").textContent = "The start date must be on or before the end date.";
    return;
  }
  const version = ++usageRequestVersion;
  const status = document.querySelector("#usage-filter-status");
  if (!quiet) status.textContent = "Loading matching usage…";
  const params = new URLSearchParams({ from, to });
  const keyId = document.querySelector("#usage-key").value;
  const model = document.querySelector("#usage-model").value;
  if (keyId) params.set("key_id", keyId);
  if (model) params.set("model", model);
  try {
    const result = await request(`/api/admin/usage?${params}`);
    if (version !== usageRequestVersion) return;
    state.events = result.events || [];
    state.daily = result.daily || [];
    state.summary = { ...state.summary, ...(result.summary || {}) };
    renderDashboard();
    const count = state.events.length;
    status.textContent = count >= 1000
      ? "Activity list limited to latest 1,000 matches; totals include all matching requests. · refreshes every 30 sec"
      : `${number(count)} tracked ${count === 1 ? "request" : "requests"} · Dhaka time · refreshes every 30 sec`;
  } catch (error) {
    if (version !== usageRequestVersion) return;
    status.textContent = error.message || "Could not load usage for these filters.";
    if (!quiet) toast(error.message || "Could not load filtered usage.");
  } finally {
  }
}

function openConnectDialog() {
  const dialog = document.querySelector("#connect-dialog");
  if (state.connectionSecret && !document.querySelector("#connect-api-key").value) {
    document.querySelector("#connect-api-key").value = state.connectionSecret;
  }
  if (state.connectionModels.length && !document.querySelector("#connect-model-id").value) {
    document.querySelector("#connect-model-id").value = state.connectionModels[0];
  }
  renderConnectSnippets();
  if (!dialog.open) dialog.showModal();
}

function setConnectModelOptions(models, selected = "") {
  const select = document.querySelector("#connect-model-id");
  select.replaceChildren();
  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = models.length ? "Choose a model" : "Paste a key to load models";
  select.append(placeholder);
  for (const model of models) {
    const option = document.createElement("option");
    option.value = model;
    option.textContent = model;
    select.append(option);
  }
  select.value = models.includes(selected) ? selected : models[0] || "";
  select.disabled = models.length === 0;
}

async function loadConnectionModels(apiKey) {
  const key = apiKey.trim();
  if (!key) return;
  const lookup = ++connectionModelLookup;
  document.querySelector("#connect-model-status").textContent = "Loading models allowed by this key…";
  document.querySelector("#connect-model-status").classList.remove("error");
  document.querySelector("#connect-model-id").disabled = true;
  try {
    const response = await fetch("/v1/models", { headers: { Authorization: `Bearer ${key}` } });
    const result = await parseResponse(response);
    if (lookup !== connectionModelLookup || document.querySelector("#connect-api-key").value.trim() !== key) return;
    state.connectionModels = (result.data || []).map((model) => model.id);
    setConnectModelOptions(state.connectionModels);
    document.querySelector("#connect-model-status").textContent = state.connectionModels.length
      ? `${state.connectionModels.length} allowed model${state.connectionModels.length === 1 ? "" : "s"} loaded. Choose one for the copied sample.`
      : "This key does not have any models enabled.";
  } catch (error) {
    if (lookup !== connectionModelLookup || document.querySelector("#connect-api-key").value.trim() !== key) return;
    state.connectionModels = [];
    setConnectModelOptions([]);
    document.querySelector("#connect-model-status").textContent = error.message || "Could not load models for this key.";
    document.querySelector("#connect-model-status").classList.add("error");
  }
  renderConnectSnippets();
}

function setConnectTab(tab) {
  state.connectTab = tab;
  const appSelected = tab === "app";
  document.querySelector("#connect-tab-app").classList.toggle("active", appSelected);
  document.querySelector("#connect-tab-app").setAttribute("aria-selected", String(appSelected));
  document.querySelector("#connect-tab-mcp").classList.toggle("active", !appSelected);
  document.querySelector("#connect-tab-mcp").setAttribute("aria-selected", String(!appSelected));
  document.querySelector("#connect-panel-app").classList.toggle("hidden", !appSelected);
  document.querySelector("#connect-panel-mcp").classList.toggle("hidden", appSelected);
}

function toggleConnectKeyVisibility() {
  const input = document.querySelector("#connect-api-key");
  const button = document.querySelector("#toggle-connect-key");
  const visible = input.type === "password";
  input.type = visible ? "text" : "password";
  button.textContent = visible ? "Hide" : "Show";
}

function renderConnectSnippets() {
  const apiUrl = `${location.origin}/v1`;
  const mcpUrl = `${location.origin}/mcp`;
  const model = document.querySelector("#connect-model-id")?.value || "your-allowed-model";
  document.querySelector("#connect-api-url").textContent = apiUrl;
  document.querySelector("#connect-mcp-url").textContent = mcpUrl;

  const client = document.querySelector("#connect-client").value;
  const clientUsesModel = client !== "env";
  document.querySelector("#connect-model-field").classList.toggle("hidden", !clientUsesModel);
  document.querySelector("#connect-model-status").classList.toggle("hidden", !clientUsesModel);
  const appSnippets = {
    env: `export OPENAI_BASE_URL='${apiUrl}'\nread -s OPENAI_API_KEY\nexport OPENAI_API_KEY\n\n# Paste your Meterkey key at the prompt, then press Enter.`,
    python: `import os\nfrom openai import OpenAI\n\nclient = OpenAI(\n    api_key=os.environ["OPENAI_API_KEY"],\n    base_url="${apiUrl}",\n)\n\nresponse = client.chat.completions.create(\n    model="${model}",\n    messages=[{"role": "user", "content": "Hello"}],\n)\nprint(response.choices[0].message.content)`,
    javascript: `import OpenAI from "openai";\n\nconst client = new OpenAI({\n  apiKey: process.env.OPENAI_API_KEY,\n  baseURL: "${apiUrl}",\n});\n\nconst response = await client.chat.completions.create({\n  model: "${model}",\n  messages: [{ role: "user", content: "Hello" }],\n});\nconsole.log(response.choices[0].message.content);`,
    curl: `curl '${apiUrl}/chat/completions' \\\n  -H "Authorization: Bearer $OPENAI_API_KEY" \\\n  -H 'Content-Type: application/json' \\\n  -d '{"model":"${model}","messages":[{"role":"user","content":"Hello"}]}'`,
    codex: `model = "${model}"\nmodel_provider = "meterkey"\n\n[model_providers.meterkey]\nname = "Meterkey"\nbase_url = "${apiUrl}"\nenv_key = "METERKEY_API_KEY"\nwire_api = "responses"\nsupports_websockets = false`,
    opencode: JSON.stringify({
      $schema: "https://opencode.ai/config.json",
      model: `meterkey/${model}`,
      providers: {
        meterkey: {
          name: "Meterkey",
          env: ["METERKEY_API_KEY"],
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: apiUrl },
          models: { [model]: { name: `Meterkey ${model}` } },
        },
      },
    }, null, 2),
    cline: `In Cline settings choose OpenAI Compatible, then enter:\n\nBase URL: ${apiUrl}\nAPI Key: paste your Meterkey key\nModel ID: ${model}\n\nThis is for text-only Chat Completions.`,
  };
  document.querySelector("#connect-app-snippet").textContent = appSnippets[client] || appSnippets.env;
  document.querySelector('[data-copy="connect-app-snippet"]').disabled = clientUsesModel && !document.querySelector("#connect-model-id").value;
  const appWarning = document.querySelector("#connect-app-warning");
  const appTokenSetup = document.querySelector("#connect-app-token-setup");
  appWarning.classList.toggle("hidden", !["opencode", "cline"].includes(client));
  if (["opencode", "cline"].includes(client)) {
    appWarning.textContent = "Coding-agent requests often include tools. Meterkey currently rejects tool/function requests, so this direct provider setup is for text-only calls. Use this client’s MCP option to call Meterkey as a separate chat_completion tool; the client’s own model remains separate.";
  }
  appTokenSetup.classList.toggle("hidden", !["python", "javascript", "curl", "codex", "opencode"].includes(client));
  document.querySelector("#connect-app-env-snippet").textContent = ["codex", "opencode"].includes(client)
    ? "read -s METERKEY_API_KEY\nexport METERKEY_API_KEY\n\n# Paste your Meterkey key at the prompt, then press Enter."
    : "read -s OPENAI_API_KEY\nexport OPENAI_API_KEY\n\n# Paste your Meterkey key at the prompt, then press Enter.";
  document.querySelector("#connect-app-env-hint").textContent = ["codex", "opencode"].includes(client)
    ? `Run this in the shell that starts ${client === "codex" ? "Codex" : "OpenCode"}. The key won’t echo while you paste it.`
    : "Run this in the shell that starts your client. The key won’t echo while you paste it.";
  document.querySelector("#connect-app-hint").textContent = state.connectionModels.length
    ? `This key can use ${state.connectionModels.length} model${state.connectionModels.length === 1 ? "" : "s"}. The example uses the selected model.`
    : "Paste a Meterkey key to load the models it can use.";

  const mcpClient = document.querySelector("#connect-mcp-client").value;
  const mcpSetup = document.querySelector("#connect-mcp-setup");
  const webLimitation = document.querySelector("#connect-mcp-web-limitation");
  const mcpTokenSetup = document.querySelector("#connect-mcp-token-setup");
  const mcpConfigCopy = document.querySelector("#connect-mcp-panel-copy");
  webLimitation.classList.toggle("hidden", mcpClient !== "chatgpt_web");
  mcpSetup.classList.toggle("hidden", mcpClient === "chatgpt_web");
  if (mcpClient === "chatgpt_web") {
    return;
  } else if (mcpClient === "codex") {
    document.querySelector("#connect-mcp-snippet").textContent = `[mcp_servers.meterkey]\nurl = "${mcpUrl}"\nbearer_token_env_var = "METERKEY_API_KEY"`;
    document.querySelector("#connect-mcp-env-snippet").textContent = "read -s METERKEY_API_KEY\nexport METERKEY_API_KEY\n\n# Paste your Meterkey key at the prompt, then press Enter.";
    mcpTokenSetup.classList.remove("hidden");
    document.querySelector("#connect-mcp-hint").textContent = "Codex gets Meterkey’s budgeted chat completion tool. Its own model selection stays separate.";
    mcpConfigCopy.textContent = "Copy Codex config";
    document.querySelector("#connect-mcp-env-hint").textContent = "Run this in the shell that starts Codex; the token won’t echo while you paste it.";
  } else if (mcpClient === "chatgpt_desktop") {
    document.querySelector("#connect-mcp-snippet").textContent = `In ChatGPT desktop:\n1. Open Settings → MCP servers → Add server.\n2. Choose Streamable HTTP.\n3. Name: Meterkey\n4. Server URL: ${mcpUrl}\n5. Set Authorization to Bearer, then paste your Meterkey key.\n6. Save, then restart the app.`;
    document.querySelector("#connect-mcp-env-snippet").textContent = "";
    mcpTokenSetup.classList.add("hidden");
    document.querySelector("#connect-mcp-hint").textContent = "The desktop app uses Meterkey as an MCP tool. ChatGPT’s selected model remains separate.";
    mcpConfigCopy.textContent = "Copy setup steps";
  } else if (mcpClient === "opencode") {
    document.querySelector("#connect-mcp-snippet").textContent = JSON.stringify({
      $schema: "https://opencode.ai/config.json",
      mcp: {
        servers: {
          meterkey: {
            type: "remote",
            url: mcpUrl,
            oauth: false,
            headers: { Authorization: "Bearer {env:METERKEY_API_KEY}" },
          },
        },
      },
    }, null, 2);
    document.querySelector("#connect-mcp-env-snippet").textContent = "read -s METERKEY_API_KEY\nexport METERKEY_API_KEY\n\n# Paste your Meterkey key at the prompt, then press Enter.";
    mcpTokenSetup.classList.remove("hidden");
    document.querySelector("#connect-mcp-hint").textContent = "Add this to your OpenCode config, then select the Meterkey tool in a session.";
    mcpConfigCopy.textContent = "Copy OpenCode config";
    document.querySelector("#connect-mcp-env-hint").textContent = "Run this in the shell that starts OpenCode; the token won’t echo while you paste it.";
  } else if (mcpClient === "cline") {
    document.querySelector("#connect-mcp-snippet").textContent = `# Set METERKEY_API_KEY in your shell first\ncline mcp add meterkey '${mcpUrl}' --transport http --header "Authorization: Bearer $METERKEY_API_KEY" --yes`;
    document.querySelector("#connect-mcp-env-snippet").textContent = "read -s METERKEY_API_KEY\nexport METERKEY_API_KEY\n\n# Paste your Meterkey key at the prompt, then press Enter.";
    mcpTokenSetup.classList.remove("hidden");
    document.querySelector("#connect-mcp-hint").textContent = "Adds Meterkey as a remote Streamable HTTP tool server in Cline.";
    mcpConfigCopy.textContent = "Copy Cline command";
    document.querySelector("#connect-mcp-env-hint").textContent = "Run this in the shell where you will add the Cline server.";
  } else {
    document.querySelector("#connect-mcp-snippet").textContent = `Transport: Streamable HTTP\nServer URL: ${mcpUrl}\nAuthorization header: Bearer <paste your Meterkey key>\n\nSelect Streamable HTTP in your MCP client, then enter the server URL and authorization header.`;
    document.querySelector("#connect-mcp-env-snippet").textContent = "";
    mcpTokenSetup.classList.add("hidden");
    document.querySelector("#connect-mcp-hint").textContent = "For clients with separate fields, use the URL and bearer authorization shown above.";
    mcpConfigCopy.textContent = "Copy connection details";
  }
}

function renderKeys() {
  const all = state.keys.filter((key) => state.filter === "all" || key.status === state.filter);
  const body = document.querySelector("#keys-body");
  const empty = document.querySelector("#keys-empty");
  const table = document.querySelector(".keys-table");
  empty.classList.toggle("hidden", state.keys.length !== 0);
  table.classList.toggle("hidden", state.keys.length === 0);
  if (!all.length && state.keys.length > 0) {
    body.innerHTML = `<tr><td colspan="6" class="muted">No ${escapeHtml(state.filter)} API keys.</td></tr>`;
    return;
  }
  if (!all.length) {
    body.innerHTML = "";
    return;
  }
  body.innerHTML = all.map((key) => {
    const periodIsCurrent = sameInstant(key.budget_period_started_at, periodStartISO(key.budget_period, new Date(), appTimeZone));
    const spent = periodIsCurrent ? Number(key.period_spent_usd || 0) : 0;
    const reserved = periodIsCurrent ? Number(key.period_reserved_usd || 0) : 0;
    const budget = key.budget_usd === null ? null : Number(key.budget_usd);
    const percent = budget > 0 ? Math.min(100, (spent + reserved) / budget * 100) : 0;
    const progressClass = percent >= 90 ? "danger" : percent >= 70 ? "warn" : "";
    const models = (key.allowed_models || []).slice(0, 2).map((model) => `<span class="chip">${escapeHtml(model)}</span>`).join("");
    const more = (key.allowed_models || []).length > 2 ? `<span class="chip more-chip">+${key.allowed_models.length - 2}</span>` : "";
    const expired = Boolean(key.expires_on && key.expires_on < dateInTimeZone(new Date(), appTimeZone));
    const statusName = expired ? "expired" : key.status;
    const status = `<span class="status-badge ${escapeHtml(statusName)}">${escapeHtml(statusName)}</span>`;
    const primaryAction = key.status === "active"
      ? `<button class="action-button" data-action="pause" data-id="${key.id}">Pause</button>`
      : key.status === "paused"
        ? `<button class="action-button" data-action="resume" data-id="${key.id}">Resume</button>`
        : "";
    const archive = key.status !== "archived" ? `<button class="action-button danger" data-action="archive" data-id="${key.id}">Archive</button>` : "";
    return `<tr>
      <td><span class="key-name">${escapeHtml(key.name)}</span><span class="key-prefix">${escapeHtml(key.key_prefix)}…</span></td>
      <td><div class="model-chips">${models}${more}</div></td>
      <td class="spend-cell"><div class="spend-numbers"><span>${money(spent)}</span><span>/ ${budget === null ? "Unlimited" : `${money(budget)} / ${periodName(key.budget_period)}`}</span></div>${budget === null ? "" : `<div class="progress-track"><div class="progress-fill ${progressClass}" style="width:${percent}%"></div></div>`}</td>
      <td class="last-used"><span${key.last_used_at ? ` title="${escapeHtml(formatDateTime(key.last_used_at))}"` : ""}>${key.last_used_at ? escapeHtml(relativeTime(key.last_used_at)) : "Never"}</span>${key.expires_on ? `<span class="key-expiry${expired ? " expired" : ""}">${expired ? "Expired" : "Expires"} ${escapeHtml(key.expires_on)}</span>` : ""}</td>
      <td>${status}</td>
      <td><div class="key-actions"><button class="action-button" data-action="edit" data-id="${key.id}">Edit</button>${primaryAction}${archive}</div></td>
    </tr>`;
  }).join("");
}

function renderActivity() {
  const body = document.querySelector("#activity-body");
  const empty = document.querySelector("#activity-empty");
  const table = document.querySelector(".activity-table");
  const latest = state.events.slice(0, 40);
  const count = state.events.length;
  document.querySelector("#ledger-caption").textContent = count >= 1000
    ? "Latest 1,000 matching requests · prompts and responses are never stored"
    : `${number(count)} matching requests · prompts and responses are never stored`;
  empty.classList.toggle("hidden", latest.length > 0);
  table.classList.toggle("hidden", latest.length === 0);
  const keys = new Map(state.keys.map((key) => [key.id, key.name]));
  body.innerHTML = latest.map((event) => `<tr>
    <td title="${escapeHtml(formatDateTime(event.created_at))}">${escapeHtml(relativeTime(event.created_at))}</td>
    <td class="event-key">${escapeHtml(keys.get(event.key_id) || "Archived key")}</td>
    <td class="event-model">${escapeHtml(event.model)}</td>
    <td>${number(event.input_tokens)}</td>
    <td>${number(event.output_tokens)}</td>
    <td class="event-cost">${money(Number(event.cost_usd), true)}</td>
  </tr>`).join("");
}

function renderChart() {
  const from = document.querySelector("#usage-from").value;
  const to = document.querySelector("#usage-to").value;
  if (!from || !to || from > to) return;
  const startMs = Date.parse(`${from}T00:00:00Z`);
  const endMs = Date.parse(`${to}T00:00:00Z`);
  const spanDays = Math.floor((endMs - startMs) / 86_400_000) + 1;
  const bucketCount = Math.min(30, spanDays);
  const totals = new Array(bucketCount).fill(0);
  for (const item of state.daily) {
    const itemMs = Date.parse(`${item.day}T00:00:00Z`);
    const index = Math.min(bucketCount - 1, Math.floor((itemMs - startMs) / (spanDays * 86_400_000) * bucketCount));
    if (index >= 0) totals[index] += Number(item.cost_usd || 0);
  }
  const max = Math.max(0, ...totals);
  const total = totals.reduce((sum, amount) => sum + amount, 0);
  document.querySelector("#chart-title").textContent = `Spend · ${usageRangeLabel()}`;
  document.querySelector("#chart-axis").innerHTML = `<span>${escapeHtml(from)}</span><span>${escapeHtml(to)}</span>`;
  document.querySelector("#usage-chart").innerHTML = totals.map((value, index) => {
    const height = max > 0 ? Math.max(3, value / max * 100) : 3;
    return `<div class="chart-column" title="Period ${index + 1}: ${money(value, true)}"><div class="chart-bar" style="height:${height}%"></div></div>`;
  }).join("");
  document.querySelector("#chart-total").textContent = money(total, true);
}

async function openKeyDialog(key = null) {
  if (state.modelsLoading) {
    toast("Loading available models…");
    await modelsRequest.catch(() => {});
  }
  const form = document.querySelector("#key-form");
  form.reset();
  document.querySelector("#key-form-error").textContent = "";
  form.elements.id.value = key?.id || "";
  form.elements.name.value = key?.name || "";
  form.elements.budget_usd.value = key?.budget_usd == null ? (key ? "" : "10.00") : Number(key.budget_usd).toFixed(2);
  form.elements.budget_period.value = key?.budget_period || "monthly";
  form.elements.budget_unlimited.checked = Boolean(key && key.budget_usd == null);
  form.elements.expires_on.value = key?.expires_on || "";
  updateBudgetFields();
  document.querySelector("#key-dialog-title").textContent = key ? "Edit API key" : "Create API key";
  document.querySelector("#save-key").textContent = key ? "Save changes" : "Create key";
  document.querySelector("#key-footer-note").textContent = key ? "Changes apply immediately to this key." : "The full key is shown once after creation.";
  renderModelOptions(key?.allowed_models || []);
  keyDialog.showModal();
}

function renderModelOptions(selected) {
  const container = document.querySelector("#model-options");
  const loading = document.querySelector("#model-loading");
  const empty = document.querySelector("#model-empty");
  const loadButton = document.querySelector("#load-key-models");
  loading.textContent = state.modelsLoading ? "Loading…" : `${state.models.length} models`;
  loadButton.textContent = state.models.length ? "Reload models" : "Load models";
  loadButton.disabled = state.modelsLoading;
  document.querySelector("#model-progress").classList.toggle("hidden", !state.modelsLoading);
  document.querySelector("#model-search").value = "";
  empty.textContent = state.modelLoadError
    ? "Could not load models. Use Load models to retry; details appear here."
    : "OpenAI returned no models for this credential. Refresh the model list to try again.";
  empty.classList.toggle("hidden", state.models.length > 0 || state.modelsLoading);
  document.querySelector("#model-filter-empty").classList.add("hidden");
  container.innerHTML = state.models.map((model) => {
    const checked = selected.includes(model.model) ? "checked" : "";
    const unavailable = model.priced ? "" : "disabled";
    const pricing = model.priced
      ? `$${Number(model.input_usd_per_million)} in · $${Number(model.cached_input_usd_per_million)} cached · $${Number(model.output_usd_per_million)} out / 1M`
      : "Visible from OpenAI; no Meterkey rate configured";
    return `<label class="model-choice${model.priced ? "" : " unpriced"}"><input type="checkbox" name="allowed_models" value="${escapeHtml(model.model)}" ${checked} ${unavailable}><span><strong>${escapeHtml(model.model)}</strong><small>${pricing}</small></span></label>`;
  }).join("");
  updateModelSelectionCount();
}

function updateModelSelectionCount() {
  const count = document.querySelectorAll("#model-options input[name=allowed_models]:checked").length;
  document.querySelector("#model-selected-count").textContent = `${count} selected`;
}

function filterModelOptions() {
  const query = document.querySelector("#model-search").value.trim().toLowerCase();
  let visible = 0;
  document.querySelectorAll("#model-options .model-choice").forEach((choice) => {
    const matches = choice.textContent.toLowerCase().includes(query);
    choice.classList.toggle("hidden", !matches);
    if (matches) visible += 1;
  });
  document.querySelector("#model-filter-empty").classList.toggle("hidden", !query || visible > 0 || state.models.length === 0);
}

async function loadKeyModels() {
  const selected = [...document.querySelectorAll("#model-options input[name=allowed_models]:checked")].map((input) => input.value);
  const loadRequest = loadModels();
  renderModelOptions(selected);
  try {
    await loadRequest;
    renderModelOptions(selected);
    if (state.models.length === 0) toast("OpenAI returned no models for this credential.");
    else toast(`Loaded ${state.models.length} models from OpenAI.`);
  } catch (error) {
    renderModelOptions(selected);
    const empty = document.querySelector("#model-empty");
    empty.textContent = error.message || "Could not load models. Check the OpenAI credential and retry.";
    empty.classList.remove("hidden");
    toast(error.message || "Could not load models.");
  }
}

function loadModels() {
  if (state.modelsLoading) return modelsRequest;
  state.modelsLoading = true;
  modelsRequest = request("/api/admin/models")
    .then((result) => {
      state.models = result.models || [];
      state.modelLoadError = false;
    })
    .catch((error) => {
      state.modelLoadError = true;
      throw error;
    })
    .finally(() => {
      state.modelsLoading = false;
    });
  return modelsRequest;
}

function updateBudgetFields() {
  const form = document.querySelector("#key-form");
  const unlimited = form.elements.budget_unlimited.checked;
  form.elements.budget_usd.disabled = unlimited;
  form.elements.budget_period.disabled = unlimited;
  form.elements.budget_usd.required = !unlimited;
}

async function saveKey(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const id = form.elements.id.value;
  const models = [...form.querySelectorAll("input[name=allowed_models]:checked")].map((input) => input.value);
  const payload = {
    name: form.elements.name.value,
    budget_usd: form.elements.budget_unlimited.checked ? null : Number(form.elements.budget_usd.value),
    budget_period: form.elements.budget_period.value,
    expires_on: form.elements.expires_on.value || null,
    allowed_models: models,
  };
  const button = document.querySelector("#save-key");
  button.disabled = true;
  document.querySelector("#key-form-error").textContent = "";
  try {
    if (id) {
      await request(`/api/admin/keys/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(payload) });
      keyDialog.close();
      toast("API key updated.");
    } else {
      const result = await request("/api/admin/keys", { method: "POST", body: JSON.stringify(payload) });
      clearTimeout(connectionModelTimer);
      connectionModelLookup += 1;
      state.connectionSecret = result.secret;
      state.connectionModels = result.key?.allowed_models || models;
      document.querySelector("#connect-api-key").value = result.secret;
      setConnectModelOptions(state.connectionModels);
      document.querySelector("#connect-model-status").textContent = `${state.connectionModels.length} allowed model${state.connectionModels.length === 1 ? "" : "s"} loaded. Choose one for the copied sample.`;
      document.querySelector("#connect-model-status").classList.remove("error");
      document.querySelector("#connect-api-key").type = "password";
      document.querySelector("#toggle-connect-key").textContent = "Show";
      renderConnectSnippets();
      document.querySelector("#created-secret").textContent = result.secret;
      keyDialog.close();
      secretDialog.showModal();
    }
    await refreshDashboard();
  } catch (error) {
    document.querySelector("#key-form-error").textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

async function onKeyAction(event) {
  const button = event.target.closest("[data-action]");
  if (!button) return;
  const key = state.keys.find((item) => item.id === button.dataset.id);
  if (!key) return;
  const action = button.dataset.action;
  if (action === "edit") return openKeyDialog(key);
  if (action === "archive" && !confirm(`Archive “${key.name}”? Its token will stop working immediately.`)) return;
  const status = action === "pause" ? "paused" : action === "resume" ? "active" : action === "archive" ? "archived" : null;
  if (!status) return;
  try {
    await request(`/api/admin/keys/${encodeURIComponent(key.id)}`, { method: "PATCH", body: JSON.stringify({ status }) });
    toast(`API key ${status}.`);
    await refreshDashboard();
  } catch (error) {
    toast(error.message);
  }
}

async function request(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (options.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  if (options.auth !== false && session.accessToken) headers.set("Authorization", `Bearer ${session.accessToken}`);
  const response = await fetch(path, { ...options, headers });
  if (response.status === 401 && options.auth !== false && session.refreshToken && path !== "/api/auth/refresh") {
    const refreshed = await renewSession();
    if (refreshed) {
      headers.set("Authorization", `Bearer ${session.accessToken}`);
      return parseResponse(await fetch(path, { ...options, headers }));
    }
  }
  return parseResponse(response);
}

async function renewSession() {
  try {
    const response = await fetch("/api/auth/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: session.refreshToken }),
    });
    if (!response.ok) throw new Error();
    setSession(await response.json());
    return true;
  } catch {
    clearSession();
    showLogin();
    return false;
  }
}

async function parseResponse(response) {
  if (response.status === 204) return null;
  const value = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(value.error || `Request failed (${response.status}).`);
  return value;
}

function setSession(value) {
  session.accessToken = value.access_token;
  session.refreshToken = value.refresh_token;
  session.email = value.email;
  sessionStorage.setItem("meterkey.access", session.accessToken);
  sessionStorage.setItem("meterkey.refresh", session.refreshToken);
}

function clearSession() {
  session.accessToken = "";
  session.refreshToken = "";
  session.email = "";
  sessionStorage.removeItem("meterkey.access");
  sessionStorage.removeItem("meterkey.refresh");
}

function showLogin() {
  dashboardView.classList.add("hidden");
  loginView.classList.remove("hidden");
}

function setLoginError(message) {
  document.querySelector("#login-error").textContent = message;
}

function closeSecret() {
  document.querySelector("#created-secret").textContent = "";
  secretDialog.close();
}

function money(value, precise = false) {
  const amount = Number(value || 0);
  const digits = precise && amount > 0 && amount < 0.01 ? 5 : 2;
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: digits, maximumFractionDigits: digits }).format(amount);
}

function periodName(period) {
  return ({ daily: "day", weekly: "week", monthly: "month" })[period] || "month";
}

function dateInTimeZone(date, timeZone) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function addCalendarDays(isoDate, days) {
  const [year, month, day] = isoDate.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function periodStartISO(period, now, timeZone) {
  const [year, month, day] = dateInTimeZone(now, timeZone).split("-").map(Number);
  let monthIndex = month - 1;
  let startDay = day;
  if (period === "weekly") {
    const mondayOffset = (new Date(Date.UTC(year, monthIndex, day)).getUTCDay() + 6) % 7;
    startDay -= mondayOffset;
  } else if (period === "monthly") {
    startDay = 1;
  }
  return zonedMidnightISO(year, monthIndex, startDay, timeZone);
}

function sameInstant(left, right) {
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  return Number.isFinite(leftMs) && Number.isFinite(rightMs) && leftMs === rightMs;
}

function zonedMidnightISO(year, monthIndex, day, timeZone) {
  const target = Date.UTC(year, monthIndex, day);
  let instant = target;
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const parts = Object.fromEntries(formatter.formatToParts(new Date(instant)).map(({ type, value }) => [type, value]));
    const represented = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
    instant += target - represented;
  }
  return new Date(instant).toISOString();
}

function number(value) {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(Number(value || 0));
}

function compactNumber(value) {
  return new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(Number(value || 0));
}

function relativeTime(value) {
  const seconds = Math.round((Date.now() - new Date(value).getTime()) / 1000);
  if (seconds < 45) return "Just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  if (seconds < 30 * 86400) return `${Math.floor(seconds / 86400)}d ago`;
  return new Date(value).toLocaleDateString("en-GB", { timeZone: appTimeZone, day: "numeric", month: "short", year: "numeric" });
}

function formatDateTime(value) {
  return new Date(value).toLocaleString("en-GB", { timeZone: appTimeZone, dateStyle: "medium", timeStyle: "short" });
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
}

async function copyText(value) {
  try {
    await navigator.clipboard.writeText(value);
  } catch {
    const input = document.createElement("textarea");
    input.value = value;
    input.style.position = "fixed";
    input.style.opacity = "0";
    document.body.append(input);
    input.select();
    document.execCommand("copy");
    input.remove();
  }
}

let toastTimer;
function toast(message) {
  const element = document.querySelector("#toast");
  element.textContent = message;
  element.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => element.classList.remove("show"), 2800);
}

boot();
