/* comfyui-renest — the Renest sidebar panel (GPL-3.0).
 *
 * Copyright (C) 2026 Tensor Logic Digital, LLC. Free software under the GNU
 * General Public License, version 3 or (at your option) any later version;
 * distributed WITHOUT ANY WARRANTY. See the LICENSE file for the full terms.
 *
 * Talks ONLY to its own Python half, on ComfyUI's own address, through the ComfyUI
 * api client. Calls to the Renest engine go to /renest/api/..., and the Python half
 * forwards them to the engine on the machine running ComfyUI.
 *
 * Why not straight to http://127.0.0.1:7799: this code runs in the user's browser.
 * On a rented machine that browser is on their own computer, so 127.0.0.1 is their
 * laptop and the engine on the rented machine is out of reach. Going through
 * ComfyUI also means the engine's access token never reaches the browser at all.
 */

import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

// uv first: rebuilding an environment calls uv anyway, and `pip install` would
// install into this very ComfyUI environment — the one you are about to capture.
// `--upgrade`: on a machine that already has an older copy, the bare install is a
// silent no-op (uv sees "installed" and leaves the old version). On a fresh machine
// it changes nothing, so one command serves both.
const INSTALL_CMD = "uv tool install --upgrade renest";
const SERVE_CMD = "renest serve";
// Uploads from this panel are approved in the browser, and the engine may only ask for
// that approval once this machine is signed in from its own terminal.
const LOGIN_CMD = "renest login";
// The web console's sign-up page, for someone who has no Renest account to sign in to.
const REGISTER_URL = "https://app.renest.ai/register";
const PLAN_URL = "https://app.renest.ai/plan";
// What a nest kept on this machine is, where it sits, and how to take it with you.
const LOCAL_NEST_DOCS_URL = "https://renest.ai/docs/plugin-nest-this-run#where";
// Refusals that mean "your drive will not take this" — a plan without cloud storage, or
// a full drive. Packing on this machine stays free, so these offer that instead.
const DRIVE_REFUSALS = new Set([
  "PLAN_CANNOT_PACK",
  "PLAN_FREE_SLOT_FULL",
  "FREE_TRIAL_CAPACITY_REACHED",
  "QUOTA_EXCEEDED",
]);
// The engine's own class for "the drive checked the nest and said no": the packing
// worked, so the heading must not say "Packing failed". Not a service code, so it is
// kept apart from DRIVE_REFUSALS (which the contract test checks against the server).
const DRIVE_REJECTED = "DRIVE_REJECTED";

let panelEl = null;
let pollTimer = null;
let lastRunFlag = false; // a run succeeded since panel last rendered
let runInProgress = false;
let runStateKnown = false;
// The graph that last ran to the end, as ComfyUI runs it, read the moment the run
// finished. Renest only saves runs that worked, so the panel only nests the canvas
// when it is still exactly this graph. Read at the end of the run rather than when
// it was queued: a seed set to "randomize" has already moved on by then, and the
// canvas shows the moved-on value.
let lastGoodGraph = null;
let autoPreviewAfterRun = false;
let lastRunError = null;

const graphKey = (output) => JSON.stringify(output);
// The one save button, and the words every "press it again" sentence points back at.
const SAVE_LABEL = "Nest this run";

// Which half of the panel is showing: "save" or "takeback".
let activeTab = "save";
// Take back: the one session the engine holds for this panel (its id only — the
// permission itself stays in the engine's memory), and the job running in it. A session
// is closed when a take-back finishes, on Close, and whenever the panel is drawn afresh.
const tb = { session: null, jobId: null, kind: null, timer: null };
const TB_SESSION_ID = /^tb_[0-9a-f]{24}$/;
const TERMINAL = ["succeeded", "failed", "cancelled", "interrupted"];
const TAKEBACK_FINE_PRINT =
  "We bring files back and check them. We don't install custom nodes, and we don't say " +
  "whether the workflow will run.";

// ---------------------------------------------------------------- helpers --
const BRIDGE = "/renest/api";

/** Where the engine stands: "ready", "engine_unreachable", "token_missing",
 * "panel_backend_missing" (this file loaded but its Python half did not), or "no_answer".
 *
 * "no_answer" is not a verdict. Only the bridge saying so means the engine is not running;
 * a call that timed out, dropped, or came back as somebody else's error page (a provider's
 * proxy, say) only means this check did not get through. Calling that "not installed" sent
 * people off to reinstall an engine that was running: seen 2026-10-19 on a rented machine,
 * where the check made the moment a run finished did not answer within 5 s and the panel
 * swapped "That run worked" for the install guide, twice. So: ask again, waiting longer
 * each time, and say "couldn't reach" rather than "not installed" if it still fails. */
const PROBE_WAITS_MS = [5000, 10000, 15000];
const PROBE_PAUSE_MS = 1500;
let engineSeenReady = false;

async function probeOnce(ms) {
  let r;
  try {
    r = await api.fetchApi(`${BRIDGE}/health`, { signal: AbortSignal.timeout(ms) });
  } catch {
    return "no_answer";
  }
  if (r.ok) return "ready";
  let body = {};
  try { body = await r.json(); } catch { /* not ours */ }
  if (body.renest_bridge_error) return body.renest_bridge_error;
  return r.status === 404 ? "panel_backend_missing" : "no_answer";
}

async function engineState(onRetry) {
  for (let i = 0; i < PROBE_WAITS_MS.length; i++) {
    if (i > 0) {
      if (onRetry) onRetry(i);
      // A drop or a proxy's instant error page fails in milliseconds; without a pause all
      // three tries would be spent before a brief interruption has had time to pass.
      await new Promise((resolve) => setTimeout(resolve, PROBE_PAUSE_MS));
    }
    const state = await probeOnce(PROBE_WAITS_MS[i]);
    if (state !== "no_answer") {
      if (state === "ready") engineSeenReady = true;
      return state;
    }
  }
  return "no_answer";
}

async function startPanelSignIn() {
  const health = await serveFetch("/health");
  if (!Array.isArray(health.capabilities) || !health.capabilities.includes("device_login")) {
    throw new Error("This engine needs an update for panel sign-in. In the machine's terminal, run `uv tool upgrade renest`, then restart `renest serve`. You can also use `renest login` in the terminal.");
  }
  return serveFetch("/login/start", { method: "POST", body: "{}" });
}

async function serveFetch(path, opts = {}) {
  const r = await api.fetchApi(`${BRIDGE}${path}`, {
    ...opts,
    headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
  });
  if (!r.ok) {
    let detail = `HTTP ${r.status}`;
    let errorClass = null;
    try {
      const body = await r.json();
      detail = body.error || body.detail || BRIDGE_ERRORS[body.renest_bridge_error] || detail;
      errorClass = body.error_class || null;
    } catch { /* keep status text */ }
    const err = new Error(detail);
    err.errorClass = errorClass;
    throw err;
  }
  return r.json();
}

// The bridge's own answers, as a person would say them.
const BRIDGE_ERRORS = {
  engine_unreachable: "The Renest engine stopped answering on this machine.",
  token_missing: "The Renest engine has no access token yet — restart `renest serve`.",
  not_allowed: "The panel asked the engine for something it does not forward.",
  bad_request: "The panel sent a request the engine could not read.",
};

function fmtBytes(n) {
  if (!n && n !== 0) return "?";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i += 1; }
  return `${n.toFixed(n >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

/** The engine names a nest "<folder> <date>" by the machine's clock, and a rented machine
 * runs on UTC: packed at 02:17 in Beijing, it says yesterday. A name is for the person,
 * so the date in it is theirs — the browser is the one place that knows their time zone.
 * Only a trailing YYYY-MM-DD is swapped; a name the engine got from elsewhere is left alone. */
function cleanModelName(raw) {
  if (!raw || typeof raw !== "string") return "";
  const parts = raw.replace(/\\/g, "/").split("/").filter(Boolean);
  const file = parts[parts.length - 1] || "";
  const stem = file.replace(/\.(safetensors|ckpt|pt|pth|bin|onnx|gguf|sft)$/i, "").trim();

  // If inside diffusers/<ModelName>/..., the model name is <ModelName>
  const lowerParts = parts.map((p) => p.toLowerCase());
  const diffusersIdx = lowerParts.lastIndexOf("diffusers");
  if (diffusersIdx !== -1 && diffusersIdx + 1 < parts.length) {
    const modelDir = parts[diffusersIdx + 1];
    if (modelDir !== file) {
      return modelDir;
    }
  }

  const isGenericOrShard =
    /^(model|diffusion_pytorch_model|pytorch_model|consolidated)([-_.].*)?$/i.test(stem) ||
    /-\d{4,5}-of-\d{4,5}$/i.test(stem);
  if (isGenericOrShard && parts.length >= 2) {
    const genericFolders = new Set([
      "models", "checkpoints", "diffusers", "unet", "diffusion_models",
      "loras", "vae", "clip", "clip_vision", "text_encoders", "text_encoder", "llm",
      "controlnet", "upscale_models", "embeddings", "transformer", "tokenizer", "scheduler",
    ]);
    for (let i = parts.length - 2; i >= 0; i--) {
      const p = parts[i];
      if (!genericFolders.has(p.toLowerCase())) {
        return p;
      }
    }
  }
  return stem;
}

function cleanNodePackName(raw) {
  if (!raw || typeof raw !== "string") return "";
  return raw.replace(/^custom_nodes[\/\\]/, "").replace(/^ComfyUI[-_]/i, "").trim();
}

let currentPreviewItems = null;

/** Name structure: [primary model] - [key lora] - [YYYY-MM-DD].
 * If no model: [custom node pack] - [YYYY-MM-DD].
 * Preserves browser local date rather than UTC. */
function withLocalDate(name, preview) {
  const d = new Date();
  const localDate = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-` +
    String(d.getDate()).padStart(2, "0");

  const p = preview || currentPreviewItems;
  const items = (p && p.items) || {};
  const rawModels = items.models || [];
  const models = rawModels.filter((m) => {
    if (!m) return false;
    if (m.kind === "workflow" || m.kind === "input_asset") return false;
    const rel = String(m.path || m.name || "").replace(/\\/g, "/");
    const lower = rel.toLowerCase();
    if (lower.includes("/custom_nodes/") || lower.startsWith("custom_nodes/")) return false;
    if (lower.startsWith("recipes/")) return false;
    if (!/\.(safetensors|ckpt|pt|pth|bin|onnx|gguf|sft)$/i.test(lower)) return false;
    return true;
  });
  const nodes = (items.nodes || []).filter((n) => n.dep_role !== "host");

  let mainModel = "";
  let keyLora = "";

  // 1. Identify key LoRA if present
  const loraItem = models.find((m) => {
    const p = (m.path || m.name || "").toLowerCase();
    return p.includes("lora");
  });
  if (loraItem) {
    keyLora = cleanModelName(loraItem.path || loraItem.name);
  }

  // 2. Identify primary checkpoint / base model
  const nonLoraModels = models.filter((m) => {
    const p = (m.path || m.name || "").toLowerCase();
    return !p.includes("lora") && !p.includes("vae") && !p.includes("clip_vision");
  });
  if (nonLoraModels.length > 0) {
    const checkpoint = nonLoraModels.find((m) => {
      const p = (m.path || m.name || "").toLowerCase();
      return p.includes("checkpoint") || p.includes("diffusion_model") || p.includes("unet");
    }) || [...nonLoraModels].sort((a, b) => (Number(b.size_bytes) || 0) - (Number(a.size_bytes) || 0))[0];
    
    mainModel = cleanModelName(checkpoint.path || checkpoint.name);
  }

  const parts = [];
  if (mainModel) {
    parts.push(mainModel);
    if (keyLora && keyLora.toLowerCase() !== mainModel.toLowerCase()) {
      parts.push(keyLora);
    }
  } else if (nodes.length > 0) {
    const firstNode = nodes[0].name ? cleanNodePackName(nodes[0].name) : "";
    if (firstNode) parts.push(firstNode);
  }

  if (parts.length > 0) {
    return `${parts.join(" - ")} - ${localDate}`;
  }

  if (typeof name !== "string") return `ComfyUI - ${localDate}`;
  return name.replace(/ \d{4}-\d{2}-\d{2}$/, ` - ${localDate}`);
}

function el(tag, style, text) {
  const node = document.createElement(tag);
  if (style) node.style.cssText = style;
  if (text != null) node.textContent = text;
  return node;
}

function copyBtn(cmd) {
  const b = el("button",
    "margin-left:8px;padding:2px 8px;font-size:11px;cursor:pointer;border:1px solid var(--border-color, #555);" +
    "border-radius:4px;background:transparent;color:inherit", "Copy");
  b.onclick = async () => {
    const ok = await copyText(cmd);
    b.textContent = ok ? "✓" : "Select it, then press Ctrl/⌘-C";
    setTimeout(() => { b.textContent = "Copy"; }, ok ? 1200 : 4000);
  };
  return b;
}

/** Copy without assuming the clipboard API is there.
 *
 * ComfyUI on a rented pod is opened over plain http at an IP address, and a
 * browser gives ``navigator.clipboard`` only to secure origins — measured on a
 * LAN box: ``http://<ip>:8188`` reports isSecureContext false and no clipboard
 * object at all, while ``http://127.0.0.1:8188`` has both. That is our most
 * common setup, so the button used to fail for exactly the people it is for.
 * The old textarea trick still works there.
 */
async function copyText(text) {
  try {
    if (window.isSecureContext && navigator.clipboard) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fall through to the old way */ }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;top:-1000px;left:0;opacity:0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

/** Only ever link to a web page: the address comes from the engine, which got it from
 * the Renest service, and a link is the one place a stray scheme could run code. */
function safeHttpUrl(u) {
  try {
    const parsed = new URL(String(u));
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : null;
  } catch {
    return null;
  }
}

function linkOut(href, text) {
  const a = el("a", "color:#4cc38a;text-decoration:underline;cursor:pointer", text);
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  return a;
}

/** The ways forward the Renest service offered with a refusal, as links. The engine
 * already dropped anything that is not a web page; checked again here, because a link
 * is the one place a stray scheme could run code. */
function drawActions(parent, actions) {
  if (!Array.isArray(actions)) return;
  const row = el("div", "display:flex;flex-wrap:wrap;gap:12px;margin-top:8px");
  for (const a of actions.slice(0, 4)) {
    const href = safeHttpUrl(a && a.url);
    const label = a && typeof a.label === "string" ? a.label : "";
    if (href && label) row.appendChild(linkOut(href, label));
  }
  if (row.childNodes.length) parent.appendChild(row);
}

/** The free way out: pack the same run onto this machine's disk instead. */
function localInsteadBtn(out, ctx) {
  const b = el("button", S.sec + ";margin-top:10px", "Save on this machine instead");
  b.onclick = () => startPack(out, ctx.recipe, ctx.name, "local", ctx);
  return b;
}

let loginPollTimer = null;

function stopLoginPoll() {
  if (loginPollTimer) {
    clearInterval(loginPollTimer);
    loginPollTimer = null;
  }
}

/** This machine has no Renest sign-in: start in-browser device approval,
 * show the user code, and let the user approve with one click. */
function drawSignIn(out, message, ctx) {
  stopLoginPoll();
  out.replaceChildren();
  const box = el("div", S.box);
  box.appendChild(el("div", "font-weight:600;font-size:13px", "Sign this machine in to Renest"));
  box.appendChild(el("p", S.sub + ";margin-top:4px;font-size:12px",
    "Sign in to save to your Renest drive or use hand-off restore codes. You can save on this machine without signing in."));

  const loginStatus = el("div", "margin-top:10px");
  loginStatus.appendChild(el("p", S.sub + ";font-size:12px", "Starting sign-in…"));
  box.appendChild(loginStatus);

  out.appendChild(box);
  if (ctx && ctx.recipe) out.appendChild(localInsteadBtn(out, ctx));

  (async () => {
    try {
      const data = await startPanelSignIn();
      if (!data.ok) {
        throw new Error(data.error || "Sign-in start failed");
      }
      loginStatus.replaceChildren();
      loginStatus.appendChild(el("div", S.sub + ";font-size:12px;margin-top:4px",
        "Check that the approval page shows this code:"));

      const codeRow = el("div", "display:flex;align-items:center;gap:10px;margin:8px 0");
      const codeBox = el("div",
        "font-family:monospace;font-size:22px;font-weight:700;letter-spacing:2px;padding:6px 12px;" +
        "border:1px solid var(--border-color, #444);border-radius:6px;background:var(--comfy-input-bg, transparent)",
        data.user_code || "?");
      codeRow.appendChild(codeBox);
      codeRow.appendChild(copyBtn(data.user_code || ""));
      loginStatus.appendChild(codeRow);

      const href = safeHttpUrl(data.verify_url);
      if (href) {
        const approveBtn = el("a", S.pri + ";display:block;text-align:center;text-decoration:none;margin-top:8px;padding:10px 16px",
          "Open approval page in browser");
        approveBtn.href = href;
        approveBtn.target = "_blank";
        approveBtn.rel = "noopener noreferrer";
        loginStatus.appendChild(approveBtn);
      }

      loginStatus.appendChild(el("p", S.sub + ";margin-top:10px;font-size:12px",
        "Waiting for you to approve in your browser…"));

      const pollInterval = Math.max((Number(data.interval) || 3) * 1000, 2000);
      loginPollTimer = setInterval(async () => {
        try {
          const pollData = await serveFetch("/login/poll", {
            method: "POST",
            body: JSON.stringify({ device_code: data.device_code }),
          });
          if (pollData.status === "approved") {
            stopLoginPoll();
            loginStatus.replaceChildren(
              el("div", "color:#4cc38a;font-weight:600;font-size:13px;margin-top:6px",
                `✓ This machine is signed in as ${pollData.account_email || "your account"}!`),
              el("p", S.sub + ";font-size:12px;margin-top:4px", "Continuing save to your Renest drive…")
            );
            toast("success", "Machine signed in", `Connected as ${pollData.account_email || "your account"}`);
            setTimeout(() => {
              if (ctx && ctx.recipe) {
                startPack(out, ctx.recipe, ctx.name, "drive", ctx);
              } else if (ctx && ctx.again === SHOW_SAVED) {
                openTakeback(out);
              } else {
                render();
              }
            }, 1200);
          } else if (pollData.status === "denied" || pollData.status === "expired") {
            stopLoginPoll();
            loginStatus.replaceChildren(
              el("p", "color:var(--error-text, #e5484d);margin-top:6px;font-size:12px",
                pollData.error || `Sign-in was ${pollData.status}.`),
              el("button", S.pri + ";margin-top:6px", "Try again")
            );
            loginStatus.lastChild.onclick = () => drawSignIn(out, message, ctx);
          }
        } catch {
          // ignore transient poll drops
        }
      }, pollInterval);

    } catch (err) {
      loginStatus.replaceChildren(
        el("p", "color:var(--error-text, #e5484d);font-size:12px", `Couldn't start sign-in: ${err.message}`),
        el("button", S.pri + ";margin-top:6px", "Retry sign-in")
      );
      loginStatus.lastChild.onclick = () => drawSignIn(out, message, ctx);
    }
  })();

  const details = document.createElement("details");
  details.style.cssText = "margin-top:14px;font-size:12px;opacity:.8";
  const summary = document.createElement("summary");
  summary.style.cssText = "cursor:pointer;margin-bottom:6px";
  summary.textContent = "Or sign in via terminal";
  details.appendChild(summary);
  const c = el("code", S.code, LOGIN_CMD);
  c.appendChild(copyBtn(LOGIN_CMD));
  details.appendChild(c);
  box.appendChild(details);

  const signUp = el("p", S.sub + ";margin-top:10px;font-size:12px", "No Renest account yet? ");
  signUp.appendChild(linkOut(REGISTER_URL, "Create one"));
  box.appendChild(signUp);
}

const ACTIVE_JOB_KEY = "renest_active_pack_job";

function saveActiveJob(jobId, ctx) {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(ACTIVE_JOB_KEY, JSON.stringify({
      jobId,
      ctx,
      savedAt: Date.now(),
    }));
  } catch {}
}

function clearActiveJob(jobId) {
  if (typeof localStorage === "undefined") return;
  try {
    const raw = localStorage.getItem(ACTIVE_JOB_KEY);
    if (!raw) return;
    if (!jobId) {
      localStorage.removeItem(ACTIVE_JOB_KEY);
      return;
    }
    const data = JSON.parse(raw);
    if (data.jobId === jobId) {
      localStorage.removeItem(ACTIVE_JOB_KEY);
    }
  } catch {}
}

function getActiveJob() {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(ACTIVE_JOB_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/** Start the real pack of a previewed run. ``destination`` is "drive" or "local"; the
 * machine decides everything else (see the bridge). */
async function startPack(out, recipe, name, destination, ctx) {
  const job = { ...(ctx || {}), recipe, name, destination };
  try {
    // The preview was of the canvas as it was then. Switching tabs or editing since
    // would otherwise nest the old graph under a list that no longer matches it.
    const now = await app.graphToPrompt();
    if (graphKey(now.output) !== graphKey(recipe.workflow)) {
      out.replaceChildren(el("p", "opacity:.75",
        `The canvas changed after this preview. Press "${job.again || SAVE_LABEL}" again to preview what is there now.`));
      return false;
    }
    const body = { ...recipe, name, destination };
    const res = await serveFetch("/pack", { method: "POST", body: JSON.stringify(body) });
    saveActiveJob(res.job_id, job);
    followJob(out, res.job_id, job);
    return true;
  } catch (e) {
    if (e.errorClass === "NOT_SIGNED_IN") {
      drawSignIn(out, e.message, job);
      return false;
    }
    out.appendChild(el("p", "color:var(--error-text, #e5484d)", `Couldn't start: ${e.message}`));
    return false;
  }
}

function toast(severity, summary, detail) {
  try {
    app.extensionManager.toast.add({ severity, summary, detail, life: 6000 });
  } catch { console.log(`[renest] ${summary}: ${detail || ""}`); }
}

// ------------------------------------------------------------------ panel --
const S = {
  root: "padding:14px;font-size:13px;line-height:1.55;display:flex;flex-direction:column;gap:12px",
  h: "font-size:14px;font-weight:700;margin:0",
  sub: "opacity:.75;margin:0",
  code: "display:block;font-family:monospace;font-size:12px;padding:8px 10px;border:1px solid var(--border-color, #444);" +
    "border-radius:6px;margin-top:6px;user-select:all;overflow-x:auto;white-space:nowrap;background:var(--comfy-input-bg, transparent)",
  pri: "padding:9px 16px;font-size:13px;font-weight:600;cursor:pointer;border:none;border-radius:6px;" +
    "background:#2E8B6E;color:#fff",
  sec: "padding:8px 14px;font-size:13px;cursor:pointer;border:1px solid var(--border-color, #555);border-radius:6px;" +
    "background:transparent;color:inherit",
  box: "border:1px solid var(--border-color, #444);border-radius:8px;padding:10px 12px;background:var(--comfy-menu-bg, transparent)",
  log: "font-family:monospace;font-size:11px;max-height:180px;overflow-y:auto;white-space:pre-wrap;" +
    "border:1px solid var(--border-color, #333);border-radius:6px;padding:8px;opacity:.85;background:var(--comfy-input-bg, transparent)",
};

function render() {
  if (!panelEl) return;
  stopLoginPoll();
  // Drawn afresh (opened, a tab switched, "Check again"): whatever take-back was showing
  // is gone from the screen, so its session goes too.
  endTakeback();
  panelEl.replaceChildren();
  const root = el("div", S.root);
  panelEl.appendChild(root);
  drawInto(root);
}

/** Two section headings, Save and Take back. Plain buttons: no framework in here. */
function drawTabsInto() {
  const bar = el("div", "display:flex;gap:4px;border-bottom:1px solid var(--border-color, #444)");
  for (const [id, label] of [["save", "Save"], ["takeback", "Take back"]]) {
    const on = activeTab === id;
    const b = el("button",
      "padding:6px 12px;font-size:13px;cursor:pointer;background:transparent;color:inherit;" +
      "border:none;border-bottom:2px solid " + (on ? "#2E8B6E" : "transparent") +
      ";font-weight:" + (on ? "700" : "400") + ";opacity:" + (on ? "1" : ".7"), label);
    b.setAttribute("aria-pressed", on ? "true" : "false");
    b.onclick = () => {
      if (activeTab === id) return;
      activeTab = id;
      render();
    };
    bar.appendChild(b);
  }
  return bar;
}

async function drawInto(root) {
  root.appendChild(el("h3", S.h, "Renest"));
  const status = el("p", S.sub, "Checking the local Renest engine…");
  root.appendChild(status);

  const state = await engineState(() => {
    status.textContent = "Still checking the local Renest engine — it is taking longer than usual…";
  });
  if (state === "no_answer") {
    // Not "isn't installed": nothing said so. Most often a slow or busy link for a moment.
    status.textContent = engineSeenReady
      ? "Couldn't reach the Renest engine just now. It was answering a moment ago — this is usually a slow connection to this machine."
      : "Couldn't reach the Renest engine through ComfyUI just now. This is usually a slow connection to this machine.";
    const retry = el("button", S.sec, "Check again");
    retry.onclick = render;
    root.appendChild(retry);
    return;
  }
  if (state === "panel_backend_missing") {
    status.textContent = "Plugin backend missing — reinstall comfyui-renest and restart ComfyUI.";
    return;
  }
  if (state === "token_missing") {
    status.textContent = "Engine found, but no access token yet — restart `renest serve` and reopen.";
    return;
  }
  if (state !== "ready") {
    status.textContent = "The Renest engine isn't running on this machine yet.";
    const guide = el("div", S.box);
    guide.appendChild(el("div", "font-weight:600", "Start Renest with one click:"));
    guide.appendChild(el("p", S.sub + ";margin-top:4px",
      "Renest saves the models, custom nodes, dependency locks and workflow behind a " +
      "working run, and checks every file byte for byte."));

    const btnRow = el("div", "display:flex;flex-wrap:wrap;gap:8px;margin-top:10px;align-items:center");
    const autoBtn = el("button", S.pri, "Set up & start Renest here");
    const spinSpan = el("span", S.sub + ";font-size:12px", "");
    btnRow.append(autoBtn, spinSpan);
    guide.appendChild(btnRow);

    autoBtn.onclick = async () => {
      autoBtn.disabled = true;
      autoBtn.textContent = "Starting engine…";
      spinSpan.textContent = "Installing or starting renest serve in background…";
      try {
        const res = await api.fetchApi("/renest/bootstrap", { method: "POST" });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
          throw new Error(data.error || `HTTP ${res.status}`);
        }
        spinSpan.textContent = "Engine ready! Re-checking…";
        setTimeout(render, 1000);
      } catch (err) {
        autoBtn.disabled = false;
        autoBtn.textContent = "Try again";
        spinSpan.style.color = "var(--error-text, #e5484d)";
        spinSpan.textContent = `Setup failed: ${err.message}`;
      }
    };

    const details = document.createElement("details");
    details.style.cssText = "margin-top:12px;font-size:12px;opacity:.85";
    const summary = document.createElement("summary");
    summary.style.cssText = "cursor:pointer;font-weight:600;margin-bottom:6px";
    summary.textContent = "Or run two commands in your terminal:";
    details.appendChild(summary);

    const c1 = el("code", S.code, INSTALL_CMD);
    c1.appendChild(copyBtn(INSTALL_CMD));
    details.appendChild(c1);
    const c2 = el("code", S.code, SERVE_CMD);
    c2.appendChild(copyBtn(SERVE_CMD));
    details.appendChild(c2);
    guide.appendChild(details);

    const linkRow = el("p", S.sub + ";margin-top:12px;font-size:12px", "New to Renest? ");
    linkRow.appendChild(linkOut(REGISTER_URL, "Create a free account"));
    linkRow.appendChild(document.createTextNode(" · "));
    linkRow.appendChild(linkOut("https://renest.ai", "renest.ai"));
    guide.appendChild(linkRow);

    root.appendChild(guide);
    const retry = el("button", S.sec + ";margin-top:8px", "Check again");
    retry.onclick = render;
    root.appendChild(retry);
    return;
  }

  root.insertBefore(drawTabsInto(), status);
  if (activeTab === "takeback") {
    status.remove();
    drawTakeback(root);
    return;
  }

  const active = typeof getActiveJob === "function" ? getActiveJob() : null;
  if (active && active.jobId) {
    try {
      const job = await serveFetch(`/jobs/${active.jobId}`);
      if (job && (job.state === "running" || job.state === "queued" || (job.state === "succeeded" && Date.now() - (active.savedAt || 0) < 3600000))) {
        status.remove();
        const out = el("div", "");
        root.appendChild(out);
        followJob(out, active.jobId, active.ctx || {});
        return;
      } else {
        if (typeof clearActiveJob === "function") clearActiveJob(active.jobId);
      }
    } catch {
      // If serve is unreachable or job not found, fall through to normal save view
    }
  }

  // One way in (founder 2026-10-19): only a workflow that just ran to the end is saved.
  // What a nest is worth is the environment facts caught at that run, not the files alone.
  const triggerBox = el("div", "display:flex;flex-direction:column;gap:8px");
  triggerBox.style.display = "none";
  triggerBox.appendChild(el("div", "font-weight:600", SAVE_LABEL));
  triggerBox.appendChild(el("p", S.sub + ";font-size:12px",
    "Saves the workflow on the canvas with the models, custom nodes and locked dependencies " +
    "behind the run that just finished, and takes it back into this ComfyUI later from the " +
    "Take back tab."));
  const nestBtn = el("button", S.pri, SAVE_LABEL);
  triggerBox.appendChild(nestBtn);
  triggerBox.appendChild(el("p", S.sub + ";font-size:11px",
    "Files are checked byte for byte. Taking them back later does not promise the workflow will run."));
  root.appendChild(triggerBox);

  const out = el("div", "");
  root.appendChild(out);

  nestBtn.onclick = async () => {
    triggerBox.style.display = "none";
    out.replaceChildren(el("p", S.sub + ";padding:8px 0", "Scanning workflow, dependencies and models…"));
    try {
      const prompt = await app.graphToPrompt();
      if (!prompt.output || Object.keys(prompt.output).length === 0) {
        triggerBox.style.display = "none";
        out.appendChild(el("p", "opacity:.75",
          "The canvas is empty — load or build a workflow first. Renest saves runs that work; there's nothing to save yet."));
        const check = el("button", S.sec, "Check workflow");
        check.onclick = render;
        out.appendChild(check);
        return;
      }
      if (runInProgress || !lastRunFlag || graphKey(prompt.output) !== lastGoodGraph) {
        triggerBox.style.display = "none";
        out.replaceChildren();
        const hintBox = el("div", S.box + ";margin-top:6px");
        hintBox.appendChild(el("div", "font-weight:600;font-size:12px", runInProgress ? "Workflow is running" : "Run this workflow once first"));
        hintBox.appendChild(el("p", S.sub + ";margin-top:4px;font-size:11px", runInProgress
          ? "Wait for this workflow to finish. Saving becomes available after a successful run."
          : lastGoodGraph
          ? "This workflow has changed since its last run finished. Run it once more and let " +
            "it finish — Renest only saves a run that worked."
          : "Run this workflow once and let it finish first — Renest only saves a run that worked so all dependencies and loaded models can be verified."));
        const runBtn = el("button", S.pri + ";margin-top:8px;width:100%",
          runInProgress ? "Running workflow in ComfyUI…" : "Run workflow to capture");
        runBtn.disabled = runInProgress;
        runBtn.onclick = async () => {
          runStateKnown = true;
          runInProgress = true;
          lastRunFlag = false;
          triggerBox.style.display = "none";
          status.textContent = "Workflow running in ComfyUI — waiting for it to finish.";
          runBtn.disabled = true;
          runBtn.textContent = "Running workflow in ComfyUI…";
          lastRunError = null;
          autoPreviewAfterRun = true;
          try {
            await app.queuePrompt(0, 1);
          } catch (err) {
            autoPreviewAfterRun = false;
            runInProgress = false;
            status.textContent = "Workflow did not start. Try running it again.";
            runBtn.disabled = false;
            runBtn.textContent = "Run workflow to capture";
            hintBox.appendChild(el("p", "color:var(--error-text, #e5484d);font-size:11px;margin-top:6px",
              `Could not start workflow: ${err.message || err}`));
          }
        };
        hintBox.appendChild(runBtn);
        out.appendChild(hintBox);
        return;
      }
      // `output` is what ComfyUI runs; `workflow` is the canvas itself, the only form
      // ComfyUI's Workflows list can open. Both go, so the restored app opens on this
      // graph instead of an empty canvas.
      const recipe = { workflow: prompt.output, workflow_ui: prompt.workflow };
      // Which folder to pack is filled in on the machine, not here: see the bridge.
      const body = { ...recipe, dry_run: true };
      const preview = await serveFetch("/pack", { method: "POST", body: JSON.stringify(body) });
      drawPreview(out, preview, recipe, {
        again: SAVE_LABEL, cleanable: true, models: (preview.items || {}).models || [],
        onBack: () => {
          out.replaceChildren();
          triggerBox.style.display = "";
          nestBtn.disabled = false;
          nestBtn.textContent = SAVE_LABEL;
        },
      });
    } catch (e) {
      triggerBox.style.display = lastRunFlag && !runInProgress ? "" : "none";
      out.appendChild(el("p", "color:var(--error-text, #e5484d)", `Preview failed: ${e.message}`));
    } finally {
      nestBtn.disabled = false;
      nestBtn.textContent = SAVE_LABEL;
    }
  };

  // Readiness decides which action exists; clicking Save is not a prerequisite
  // for discovering that a workflow must run first. Also covers reopening mid-run.
  try {
    if (!runStateKnown) {
      const response = await api.fetchApi("/queue");
      const queue = response.ok ? await response.json() : null;
      if (queue && !runStateKnown) {
        runInProgress = !!(queue.queue_running?.length || queue.queue_pending?.length);
      }
    }
  } catch { /* Keep the execution events' state if the queue cannot be read. */ }
  status.textContent = runInProgress
    ? "Workflow running in ComfyUI — waiting for it to finish."
    : lastRunFlag
    ? "✓ Workflow completed — ready to review what will be saved."
    : "Engine ready. Run your workflow once to capture working dependencies and models.";
  const current = await app.graphToPrompt();
  if (runInProgress || !lastRunFlag || !lastGoodGraph || graphKey(current.output) !== lastGoodGraph) {
    await nestBtn.onclick();
  } else {
    triggerBox.style.display = "";
    if (autoPreviewAfterRun) {
      autoPreviewAfterRun = false;
      nestBtn.click();
    }
  }
  if (lastRunError) {
    out.appendChild(el("p", "color:var(--error-text, #e5484d);font-size:12px;margin-top:6px",
      `Last workflow run failed: ${lastRunError}`));
  }
}

/** A list that shows its first few rows and opens the rest on a click — "… and 3 more"
 * that cannot be opened hides exactly the lines someone was looking for. */
function rowsWithMore(parent, rows, limit = 6) {
  rows.slice(0, limit).forEach((r) => parent.appendChild(r));
  if (rows.length <= limit) return;
  const more = el("button",
    "align-self:flex-start;padding:0;margin-top:2px;font-size:11px;cursor:pointer;border:none;" +
    "background:transparent;color:#4cc38a;text-decoration:underline", `Show ${rows.length - limit} more`);
  more.onclick = () => {
    rows.slice(limit).forEach((r) => parent.insertBefore(r, more));
    more.remove();
  };
  parent.appendChild(more);
}

/** A path that wraps after a slash rather than mid-name, and copies as typed. */
function pathNode(path, style) {
  const span = el("span", style);
  String(path).split("/").forEach((part, i, all) => {
    span.appendChild(document.createTextNode(part + (i < all.length - 1 ? "/" : "")));
    if (i < all.length - 1) span.appendChild(document.createElement("wbr"));
  });
  return span;
}

/** One "label … value" line; the value may wrap, the label never does. A null label
 * leaves no indent (a line of its own rather than one under a heading). */
function factRow(label, value, valueStyle = "") {
  const row = el("div", "display:flex;gap:10px;padding:2px 0;align-items:baseline");
  if (label !== null) row.appendChild(el("span", "flex:none;min-width:96px;opacity:.8", label));
  row.appendChild(el("span", "min-width:0;overflow-wrap:anywhere;" + valueStyle, value));
  return row;
}

/** The files a drive save has checked, offered for the person to clear themselves. */
function cleanableBlock(models) {
  const box = el("div", S.box + ";margin-top:8px;display:flex;flex-direction:column;gap:4px");
  box.appendChild(el("p", "margin:0",
    "These files are now on your drive, checked byte for byte. If you want the space back, " +
    "you can delete them from this machine yourself — Take back brings them back later."));
  const rows = models.map((m) => {
    const size = m.size_bytes ?? m.approx_bytes;
    const row = el("div", "display:flex;gap:10px;padding:2px 0;align-items:baseline;" +
      "font-family:monospace;font-size:11px;opacity:.85");
    row.append(pathNode(m.path || m.name || "?", "min-width:0;flex:1;overflow-wrap:anywhere"),
      el("span", "flex:none", size ? fmtBytes(size) : ""));
    return row;
  });
  rowsWithMore(box, rows);
  const total = models.reduce((n, m) => n + (Number(m.size_bytes ?? m.approx_bytes) || 0), 0);
  box.appendChild(el("div", "font-size:11px;opacity:.6",
    `${models.length} file${models.length === 1 ? "" : "s"} · ${fmtBytes(total)}`));
  box.appendChild(el("p", S.sub + ";font-size:11px;margin-top:4px",
    "Free accounts keep 1 active workflow on the drive for 7 days; Plus keeps workflows permanently."));
  box.appendChild(linkOut(PLAN_URL, "Keep permanently with Plus"));
  box.appendChild(el("p", S.sub + ";font-size:11px;margin-top:4px",
    "Workflows you haven't saved are not checked. Renest never deletes files here."));
  return box;
}

function groupPreviewWarnings(warnings, groups) {
  const sections = groups?.sections;
  if (sections && ["review", "hand_off", "unverified", "information"].every(k => Array.isArray(sections[k]))) {
    return { important: sections.review, handOff: sections.hand_off,
      unverified: sections.unverified, information: sections.information,
      otherModels: groups.other_models || [] };
  }
  // Older engines provide only warnings: keep all of them visible as limits.
  if (!groups || !Array.isArray(groups.limits) || !Array.isArray(groups.other_models)) {
    return { important: [...warnings], otherModels: [] };
  }
  return { important: [...groups.limits], otherModels: [...groups.other_models] };
}

function previewOrder(a, b) {
  return String(a).localeCompare(String(b), "en", { numeric: true });
}

/** Assign each asset once, by its most specific declared directory. */
function organizePreviewFiles(preview) {
  const items = preview.items || {};
  const directories = (preview.directory_models || []).map(d => ({ ...d, files: [] }));
  const nodes = (items.nodes || []).filter(n => n.dep_role !== "host").map(n => ({ ...n, files: [] }));
  const owners = [...directories, ...nodes].filter(d => d.path)
    .sort((a, b) => b.path.length - a.path.length);
  const other = [];
  for (const file of items.models || []) {
    const owner = owners.find(d => file.path?.startsWith(d.path.replace(/\/$/, "") + "/"));
    (owner ? owner.files : other).push(file);
  }
  directories.sort((a, b) => previewOrder(a.path, b.path));
  nodes.sort((a, b) => previewOrder(a.path || a.name, b.path || b.name));
  other.sort((a, b) => previewOrder(a.path || a.name, b.path || b.name));
  return { directories, nodes, other };
}

function previewFileRow(file, label) {
  const row = el("div", "display:grid;grid-template-columns:minmax(0,1fr) auto;gap:10px;align-items:baseline;padding:3px 0;font-size:12.5px");
  row.title = file.root && file.root !== "env" ? `${file.root}: ${file.path}` : (file.path || file.name || "");
  row.append(pathNode(label || file.path || file.name || "?", "min-width:0;overflow-wrap:anywhere"),
    el("span", "font-family:monospace;white-space:nowrap", fmtBytes(file.size_bytes ?? file.approx_bytes ?? 0)));
  return row;
}

function previewFolder(title, count, size, rows, open = false) {
  const details = document.createElement("details");
  details.open = open;
  details.style.cssText = "padding:5px 0;font-size:12.5px";
  const summary = el("summary", "cursor:pointer;overflow-wrap:anywhere;line-height:1.6");
  summary.append(el("span", "font-weight:600", title),
    el("span", "margin-left:8px;font-weight:normal", [count, size].filter(Boolean).join(" · ")));
  const list = el("div", "padding:4px 0 0 12px");
  rows.forEach(row => list.appendChild(row));
  details.append(summary, list);
  return details;
}

/** Files have a real parent/child structure; arrival order carries no meaning. */
function previewFileTree(files, base = "") {
  const prefixRows = [];
  if (!base && files.length) {
    const parts = (files[0].path || files[0].name || "?").split("/").slice(0, -1);
    while (parts.length && !files.every(f => (f.path || f.name || "?").startsWith(parts.join("/") + "/"))) parts.pop();
    base = parts.join("/");
    if (base) prefixRows.push(pathNode(base, "font-size:12.5px;overflow-wrap:anywhere;margin-bottom:5px"));
  }
  const tree = { children: new Map() };
  for (const file of files) {
    const path = file.path || file.name || "?";
    const rel = base && path.startsWith(base + "/") ? path.slice(base.length + 1) : path;
    let node = tree;
    for (const name of rel.split("/")) {
      if (!node.children.has(name)) node.children.set(name, { name, children: new Map(), files: [], count: 0, bytes: 0 });
      node = node.children.get(name);
      node.count++;
      node.bytes += Number(file.size_bytes ?? file.approx_bytes) || 0;
    }
    node.files.push(file);
  }
  function rows(node) {
    return [...node.children.values()].sort((a, b) =>
      Number(!!b.children.size) - Number(!!a.children.size) || previewOrder(a.name, b.name))
      .flatMap(child => [
        ...(child.children.size ? [previewFolder(child.name, `${child.count} file${child.count === 1 ? "" : "s"}`, fmtBytes(child.bytes), rows(child))] : []),
        ...child.files.map(file => previewFileRow(file, child.name)),
      ]);
  }
  return [...prefixRows, ...rows(tree)];
}

function drawPreview(out, preview, recipe, opts = {}) {
  currentPreviewItems = preview;
  out.replaceChildren();
  if (opts && opts.onBack) {
    const topBar = el("div", "display:flex;align-items:center;justify-content:space-between;margin-bottom:8px");
    const backBtn = el("button", S.sec + ";font-size:12px;padding:3px 10px;cursor:pointer", "← Back to canvas");
    backBtn.onclick = opts.onBack;
    topBar.appendChild(backBtn);
    topBar.appendChild(el("span", S.sub + ";font-size:11px", "Ready to nest"));
    out.appendChild(topBar);
  }
  const box = el("div", S.box + ";display:flex;flex-direction:column;gap:8px");

  const headRow = el("div", "display:flex;justify-content:space-between;align-items:baseline");
  headRow.appendChild(el("span", "font-weight:700;font-size:13px", "What goes in the nest"));
  headRow.appendChild(el("span", "font-family:monospace;font-weight:700", fmtBytes(preview.size_estimate_bytes)));
  box.appendChild(headRow);

  const items = preview.items || {};
  const code = items.nodes || [];
  const models = items.models || [];
  const hostNodes = code.filter((i) => i.dep_role === "host");
  const customNodes = code.filter((i) => i.dep_role !== "host");
  const deps = items.deps || [];

  const summaryLine = el("div", "display:flex;justify-content:space-between;font-size:11px;opacity:.75;padding-bottom:2px");
  const modelLabel = Number.isInteger(preview.model_count)
    ? `${preview.model_count} model${preview.model_count === 1 ? "" : "s"} · ` : "";
  summaryLine.appendChild(el("span", "", `${modelLabel}${models.length} file${models.length === 1 ? "" : "s"} · ${customNodes.length} custom node${customNodes.length === 1 ? "" : "s"}`));
  summaryLine.appendChild(el("span", "", deps.length ? "dependency list captured" : "dependency list unavailable"));
  box.appendChild(summaryLine);

  const organized = organizePreviewFiles(preview);
  const folders = el("div", "margin-top:6px;border-top:1px solid var(--border-color, #444);padding-top:6px");
  for (const directory of organized.directories) {
    const rows = [el("div", "font-size:12.5px;overflow-wrap:anywhere;margin-bottom:5px", directory.path),
      el("div", "font-size:12.5px;margin-bottom:5px",
        `${directory.included_count} files included · ${directory.excluded_count} excluded`),
      ...previewFileTree(directory.files, directory.path)];
    if (directory.excluded_paths?.length) {
      const excluded = [...directory.excluded_paths].sort(previewOrder).map(path => {
        const row = el("div", "font-size:12.5px;overflow-wrap:anywhere;padding:3px 0", path);
        return row;
      });
      rows.push(previewFolder("Review excluded files", String(directory.excluded_count), "", excluded));
    }
    const bytes = directory.files.reduce((n, f) => n + (Number(f.size_bytes ?? f.approx_bytes) || 0), 0);
    folders.appendChild(previewFolder(directory.path.split("/").pop(),
      `${directory.included_count} files`, fmtBytes(bytes), rows, organized.directories.length === 1));
  }
  if (organized.other.length) {
    folders.appendChild(previewFolder("Other model and supporting files", `${organized.other.length} files`, "",
      previewFileTree(organized.other), !organized.directories.length));
  }
  if (organized.nodes.length) {
    const rows = organized.nodes.map(node => previewFolder(node.name || node.path, "code captured", "", [
      ...(node.path ? [el("div", "overflow-wrap:anywhere", node.path)] : []),
      ...previewFileTree(node.files, node.path),
    ]));
    folders.appendChild(previewFolder("Custom nodes", String(customNodes.length), "", rows));
  }
  const depItems = [...hostNodes, ...deps].sort((a, b) => previewOrder(a.path || a.name, b.path || b.name));
  if (depItems.length) {
    const rows = depItems.map(d => el("div", "padding:3px 0;font-size:12.5px;overflow-wrap:anywhere",
      `${d.name || d.path || "Python dependencies"} · ${d.dep_role === "host" ? "application code captured" : "dependency list captured"}`));
    folders.appendChild(previewFolder("Environment & dependencies", String(depItems.length), "", rows));
  }
  box.appendChild(folders);

  if (preview.out_dir) {
    const where = el("div", "font-size:11px;opacity:.6;margin-top:6px", "Local save location");
    where.appendChild(el("div", "font-family:monospace;overflow-wrap:anywhere;opacity:.9",
      preview.out_dir));
    box.appendChild(where);
  }
  out.appendChild(box);

  const { important: warnings, otherModels, handOff = [], unverified = [], information = [] } = groupPreviewWarnings(preview.warnings || [], preview.warning_groups);
  function warningRow(text) {
    const row = el("div", "display:flex;gap:6px;font-size:13px;opacity:.85;padding:2px 0");
    row.appendChild(el("span", "flex:none", "·"));
    row.appendChild(el("span", "min-width:0;overflow-wrap:anywhere", text));
    return row;
  }
  function warningDetail(text) {
    if (text.length <= 240) return warningRow(text);
    const breaks = [text.indexOf(": "), text.indexOf(". ")].filter(i => i >= 24 && i <= 160);
    const cut = breaks.length ? Math.min(...breaks) : 160;
    return previewFolder(text.slice(0, cut) + (breaks.length ? "" : "…"), "", "", [warningRow(text)]);
  }
  if (warnings.length) {
    const structured = Array.isArray(preview.warning_groups?.sections?.review);
    const warn = el("div", S.box + ";margin-top:8px;border-color:var(--warning-border, #8a6d1f)");
    warn.appendChild(el("div", "font-weight:600;margin-bottom:4px",
      structured ? `Review before saving (${warnings.length} notices)` : `Worth reading before you save (${warnings.length})`));
    for (const w of structured ? warnings : warnings.slice(0, 6)) {
      warn.appendChild(structured ? warningDetail(w) : warningRow(w));
    }
    if (!structured && warnings.length > 6) {
      const more = document.createElement("details");
      more.appendChild(el("summary", "font-size:13px;cursor:pointer;margin-top:6px",
        `Show ${warnings.length - 6} more notices`));
      for (const w of warnings.slice(6)) more.appendChild(warningRow(w));
      warn.appendChild(more);
    }
    out.appendChild(warn);
  }
  for (const [title, lines, explanation] of [
    ["Hand-off restrictions", handOff, "These notices affect handing this nest to another person. Review the file licences and download requirements before handing it off."],
    ["Unconfirmed file checks", unverified, "These are candidates found by scanning names and scripts. They are not confirmed reads from this workflow."],
    ["Capture details", information, "How the files and dependency list were collected."],
  ]) {
    if (!lines.length) continue;
    const rows = [el("p", "font-size:12.5px;margin:4px 0 8px", explanation)];
    for (const text of lines) {
      rows.push(warningDetail(text));
    }
    const section = previewFolder(title, `${lines.length} notices`, "", rows);
    section.style.cssText += ";margin-top:8px;border-top:1px solid var(--border-color, #444)";
    out.appendChild(section);
  }
  if (otherModels.length) {
    const details = document.createElement("details");
    details.style.cssText = "margin-top:8px;font-size:13px";
    details.appendChild(el("summary", "cursor:pointer",
      `Other models not included (${otherModels.length} notes)`));
    for (const w of otherModels) details.appendChild(warningRow(w));
    out.appendChild(details);
  }

  // Professional concise value banner
  const valueCard = el("div",
    "margin-top:10px;padding:9px 12px;border:1px solid var(--border-color, #444);border-radius:6px;" +
    "background:var(--comfy-menu-bg, transparent);font-size:11px;line-height:1.5;display:flex;flex-direction:column;gap:3px");
  const vTop = el("div", "display:flex;justify-content:space-between;align-items:center;font-weight:600");
  vTop.appendChild(el("span", "color:#4cc38a", "Renest Cloud · 1 free active slot"));
  vTop.appendChild(el("span", "font-family:monospace;opacity:.65", "SHA-256 verified"));
  const vDesc = el("div", "opacity:.8",
    "Packs models, custom nodes, exact package versions, and workflow. Rebuild on another machine with a 4-minute restore code — or keep on this machine only, free.");
  valueCard.append(vTop, vDesc);
  out.appendChild(valueCard);

  const nameLabel = el("div", "display:flex;justify-content:space-between;align-items:baseline;margin-top:10px;margin-bottom:3px;font-size:11px");
  nameLabel.appendChild(el("span", "font-weight:600;opacity:.8", "Nest name"));
  nameLabel.appendChild(el("span", "opacity:.6", "model - lora - date"));
  out.appendChild(nameLabel);

  const nameInput = el("input",
    "width:100%;box-sizing:border-box;padding:8px 10px;font-size:13px;" +
    "border:1px solid var(--border-color, #555);border-radius:6px;background:var(--comfy-input-bg, transparent);color:inherit");
  nameInput.value = withLocalDate(preview.default_name);
  out.appendChild(nameInput);

  const buttons = el("div", "display:flex;flex-direction:column;gap:8px;margin-top:10px");
  const toDrive = el("button", S.pri, "Save to my Renest drive (1 free slot · 7 days)");
  toDrive.style.cssText += ";width:100%;text-align:center;padding:10px 14px";
  const toLocal = el("button", S.sec, "Save on this machine only");
  toLocal.style.cssText += ";width:100%;text-align:center;padding:8px 14px";
  buttons.append(toDrive, toLocal);
  out.appendChild(buttons);

  out.appendChild(el("p", S.sub + ";margin-top:6px;font-size:11px;text-align:center",
    "Files are checked byte for byte. Taking them back later does not promise the workflow will run."));

  const ctx = { ...opts, outDir: preview.out_dir };
  const go = async (btn, destination) => {
    const label = btn.textContent;
    toDrive.disabled = toLocal.disabled = true;
    btn.textContent = "Starting…";
    const started = await startPack(out, recipe, nameInput.value.trim() || undefined,
      destination, ctx);
    if (!started && btn.isConnected) {
      toDrive.disabled = toLocal.disabled = false;
      btn.textContent = label;
    }
  };
  toLocal.onclick = () => go(toLocal, "local");
  toDrive.onclick = () => go(toDrive, "drive");
}

// Turn the engine's NDJSON log tail into plain sentences. Anything we don't
// recognise is dropped rather than dumped: a user watching a 20 GB copy should
// see what is happening, not our wire format.
function humanLog(lines, withInfo = false) {
  const out = [];
  for (const raw of lines.slice(-20)) {
    let e;
    try { e = JSON.parse(raw); } catch { continue; }
    if (e.type === "stage_start" && e.desc) out.push(e.desc);
    else if (e.type === "warning" && (e.human || e.message)) out.push(e.human || e.message);
    else if (e.type === "stage_end" && e.desc) out.push(`${e.desc} — done`);
    else if (withInfo && e.type === "info" && e.human) out.push(e.human);
  }
  return out.slice(-4).join("\n");
}

/** The short code to approve in the browser — the same box for an upload and a take-back. */
function drawApproval(waiting, approval, heading) {
  waiting.replaceChildren();
  waiting.appendChild(el("div", "font-weight:600", heading));
  waiting.appendChild(el("div", S.sub + ";margin-top:4px",
    "Check that the approval page shows this code:"));
  waiting.appendChild(el("div",
    "font-family:monospace;font-size:20px;font-weight:700;letter-spacing:2px;margin:6px 0",
    approval.user_code || "?"));
  const href = safeHttpUrl(approval.verify_url);
  if (href) waiting.appendChild(linkOut(href, "Open approval page"));
  waiting.appendChild(el("p", S.sub + ";margin-top:8px",
    "Waiting for you to approve in your browser…"));
  waiting.style.display = "";
}

/** The engine's four packing stages, as a person would name them (serve-api.md §4.1). */
const PACK_STAGES = {
  P1: "Reading and copying what the run used",
  P2: "Writing the manifest",
  P3: "Uploading",
  P4: "Checking with the drive",
};

function followJob(out, jobId, ctx = {}) {
  const local = ctx.destination === "local";
  out.replaceChildren();
  // "Packing…" for a nest kept here; "Saving…" when it is going to the drive, so the
  // heading and the "Uploading" stage line read as one thing, not two.
  const busyHead = local ? "Packing…" : "Saving to your Renest drive…";
  const head = el("div", "font-weight:600", busyHead);
  const stepLine = el("div", "font-size:12px;font-weight:500;color:var(--descrip-text, #aaa);margin-top:2px", "");
  const stageLine = el("div", S.sub, "Waiting to start");
  const bar = el("div", "height:6px;border-radius:3px;background:var(--border-color, #333);overflow:hidden;margin:8px 0");
  const fill = el("div", "height:100%;width:0%;background:#2E8B6E;transition:width .4s");
  bar.appendChild(fill);
  const log = el("div", S.log, "");
  // An empty log box reads as a blank square above Cancel (founder's real run,
  // 2026-10-19): it only shows once there is a sentence in it.
  log.style.display = "none";
  const cancel = el("button", S.sec, "Cancel");
  // Shown while the engine waits for the upload to be approved in the browser.
  const waiting = el("div", S.box);
  waiting.style.display = "none";
  out.append(head, stepLine, waiting, stageLine, bar, log, cancel);
  let shownCode = null;

  function showApproval(approval) {
    if (shownCode === approval.user_code) return;
    shownCode = approval.user_code;
    drawApproval(waiting, approval, "Approve this upload");
  }

  cancel.onclick = async () => {
    try { await serveFetch(`/jobs/${jobId}`, { method: "DELETE" }); } catch { /* already done */ }
    if (typeof clearActiveJob === "function") clearActiveJob(jobId);
  };

  clearInterval(pollTimer);
  pollTimer = setInterval(async () => {
    let job;
    try { job = await serveFetch(`/jobs/${jobId}`); }
    catch (e) { stageLine.textContent = `poll failed: ${e.message}`; return; }
    if (job.approval && job.state === "running") {
      head.textContent = "Waiting for approval";
      stepLine.textContent = "";
      bar.style.display = "none";
      log.style.display = "none";
      stageLine.textContent = "";
      showApproval(job.approval);
      return;
    }
    if (shownCode !== null) {
      waiting.style.display = "none";
      bar.style.display = "";
      head.textContent = busyHead;
    }
    const p = job.progress || {};
    const stageName = PACK_STAGES[job.stage] || "Working…";
    const stageNum = job.stage === "P1" ? 1 : job.stage === "P2" ? 2 : job.stage === "P3" ? 3 : job.stage === "P4" ? 4 : null;
    if (stageNum != null) {
      stepLine.textContent = local ? `Step ${Math.min(stageNum, 2)}/2 · ${stageName}` : `Step ${stageNum}/4 · ${stageName}`;
    } else {
      stepLine.textContent = "";
    }

    if (local) {
      if (job.stage === "P1") {
        stageLine.textContent = `Scanning & hashing${p.bytes_total ? ` · ${fmtBytes(p.bytes_done)} / ${fmtBytes(p.bytes_total)}` : ""}${p.speed_mbps ? ` · ${p.speed_mbps.toFixed(0)} Mbps` : ""}`;
      } else {
        stageLine.textContent = "Writing manifest & saving locally…";
      }
    } else {
      if (job.stage === "P1") {
        stageLine.textContent = `Reading & hashing${p.bytes_total ? ` · ${fmtBytes(p.bytes_done)} / ${fmtBytes(p.bytes_total)}` : ""}${p.speed_mbps ? ` · ${p.speed_mbps.toFixed(0)} Mbps` : ""}`;
      } else if (job.stage === "P2") {
        stageLine.textContent = "Writing manifest…";
      } else if (job.stage === "P3") {
        const speed = p.speed_mbps != null ? `${p.speed_mbps.toFixed(1)} Mbps` : "";
        const streams = p.parallel_streams ? `${p.parallel_streams} parallel streams` : "4 parallel streams";
        const parts = ["Uploading"];
        if (speed) parts.push(speed);
        if (streams) parts.push(`(${streams})`);
        if (p.bytes_total) parts.push(`· ${fmtBytes(p.bytes_done)} / ${fmtBytes(p.bytes_total)}`);
        if (p.blobs_total) parts.push(`(${p.blobs_done || 0}/${p.blobs_total} files)`);
        stageLine.textContent = parts.join(" ");
      } else if (job.stage === "P4") {
        stageLine.textContent = "Checking uploaded data on cloud storage…";
      } else {
        stageLine.textContent = job.state === "queued" ? "Waiting to start" : PACK_STAGES[job.stage] || "Working…";
      }
    }
    if (p.percent != null) fill.style.width = `${Math.round(p.percent)}%`;
    // The engine's log is machine-readable NDJSON. Printing it raw put lines like
    // {"type":"progress","bytes_total":797842085288} on screen (seen on a real run,
    // 2026-08-15) — so keep the last few and show only the sentence inside each.
    if (Array.isArray(job.logs_tail)) log.textContent = humanLog(job.logs_tail);
    log.style.display = log.textContent ? "" : "none";
    if (["succeeded", "failed", "cancelled", "interrupted"].includes(job.state)) {
      clearInterval(pollTimer);
      cancel.remove();
      waiting.remove();
      bar.style.display = "";
      stepLine.textContent = "";
      if (job.state !== "succeeded" && typeof clearActiveJob === "function") {
        clearActiveJob(jobId);
      }
      function addAnotherSaveBtn() {
        const btn = el("button", S.sec + ";margin-top:12px", "Save another workflow");
        btn.onclick = () => {
          if (typeof clearActiveJob === "function") clearActiveJob(jobId);
          render();
        };
        out.appendChild(btn);
      }
      if (job.state === "succeeded" && local) {
        fill.style.width = "100%";
        head.textContent = "✓ Saved on this machine only";
        const result = job.result || {};
        const where = result.manifest_path
          ? result.manifest_path.replace(/\/manifest\.json$/, "")
          : (ctx.outDir || "the folder shown in the preview");
        // Honest about what "on this machine" means on a rented one: nothing here
        // outlives the machine unless the person copies it off.
        stageLine.textContent = `Saved on this machine only, at ${where}. It is gone when ` +
          "this machine is. To keep it, copy that folder off the machine — or save it to " +
          "your Renest drive.";
        stageLine.style.overflowWrap = "anywhere";
        out.insertBefore(linkOut(LOCAL_NEST_DOCS_URL, "How to keep or move a nest"), log);
        log.remove();
        toast("success", "Saved on this machine only", "Copy its folder off this machine to keep it.");

        const nextSteps = el("div", S.box + ";margin-top:10px;display:flex;flex-direction:column;gap:6px");
        nextSteps.appendChild(el("div", "font-weight:600;font-size:12px", "Want to back up or move to another machine?"));
        nextSteps.appendChild(el("p", S.sub + ";font-size:11px;margin:0",
          "Back up to your Renest drive (1 free slot · 7 days) to free local disk space or restore across machines."));
        const upBtn = el("button", S.pri + ";align-self:flex-start;margin-top:4px", "Save to my Renest drive");
        upBtn.onclick = () => {
          upBtn.disabled = true;
          upBtn.textContent = "Starting upload…";
          startPack(out, ctx.recipe, ctx.name, "drive", ctx);
        };
        nextSteps.appendChild(upBtn);
        out.appendChild(nextSteps);
      } else if (job.state === "succeeded" && ((job.result || {}).drive || {}).verdict === "pending") {
        // Every byte is up; the drive's own check outran the engine's wait. Not a
        // failure and not yet "verified": said plainly, with a link to watch it.
        fill.style.width = "100%";
        head.textContent = "Uploaded — still being checked on your drive";
        const drive = (job.result || {}).drive || {};
        stageLine.textContent = "Every file is on your drive. It shows as verified there once the check " +
          "finishes. Do not upload it again.";
        const href = safeHttpUrl(drive.console_url);
        if (href) out.insertBefore(linkOut(href, "Open it on your Renest drive"), log);
        log.remove();
        addAnotherSaveBtn();
        toast("info", "Uploaded, still being checked", "It will show as verified in your drive.");
      } else if (job.state === "succeeded") {
        fill.style.width = "100%";
        head.textContent = "✓ Saved to your Renest drive";
        const result = job.result || {};
        const drive = result.drive || {};
        stageLine.textContent = "Its files and dependencies were checked on this machine and uploaded.";
        const href = safeHttpUrl(drive.console_url);
        if (href) out.insertBefore(linkOut(href, "Open it on your Renest drive"), log);
        // Also where the packed copy sits on this machine -- people back it up, hand it on.
        const where = result.manifest_path;
        if (where) {
          const p = el("div", "font-family:monospace;font-size:11px;opacity:.7;margin-top:6px;word-break:break-all",
            where.replace(/\/manifest\.json$/, ""));
          out.insertBefore(p, log);
        }
        // "Nest this run": once the service has checked the upload (a drive result
        // is there), say which files are now safe to clear — the person clears them.
        // Prefer what the engine read off the checked nest (absolute paths on this machine);
        // the preview's model table is the fallback for an engine that does not send it.
        const engineList = result.local_copy && Array.isArray(result.local_copy.cleanable_files)
          ? result.local_copy.cleanable_files : null;
        const toClear = engineList && engineList.length ? engineList : ctx.models;
        if (ctx.cleanable && result.drive && Array.isArray(toClear) && toClear.length) {
          out.insertBefore(cleanableBlock(toClear), log);
        }
        // Earlier saves the drive had not finished checking keep their copies beside
        // ComfyUI until a take-back sees them checked: said here, so they are never silent.
        const pendingEarlier = Number((result.local_copy || {}).pending_earlier) || 0;
        if (pendingEarlier) {
          out.insertBefore(el("p", S.sub + ";font-size:11px;margin-top:4px",
            `${pendingEarlier} earlier save${pendingEarlier === 1 ? " was" : "s were"} still being ` +
            "checked by your drive; the copies kept beside ComfyUI stay until a take-back " +
            "confirms them."), log);
        }
        // Drop the running trace only after the path is in — it is inserted relative
        // to this element, so removing it first threw and took the path (and the
        // toast) down with it. Caught by looking at the screenshot, not by a test.
        log.remove();
        addAnotherSaveBtn();
        toast("success", "Saved to your Renest drive", "Files and dependencies checked and uploaded.");
      } else if ((job.error || {}).error_class === "NOT_SIGNED_IN") {
        clearInterval(pollTimer);
        drawSignIn(out, job.error.human, ctx);
      } else {
        const err = job.error || {};
        const approvalNetwork = !local && job.state === "failed"
          && err.stage === "approval" && err.error_class === "NETWORK_INTERRUPTED";
        const refused = job.state === "failed"
          && (DRIVE_REFUSALS.has(err.error_class) || err.error_class === DRIVE_REJECTED);
        head.textContent = approvalNetwork ? "Couldn't reach your Renest drive"
          : refused ? "Your Renest drive did not take this nest"
          : job.state === "failed" ? "✗ Packing failed" : `Stopped (${job.state})`;
        stageLine.textContent = approvalNetwork
          ? "The connection to your Renest drive failed before saving started. Nothing was uploaded. " +
            "Try again; your workflow does not need another run."
          : err.human || err.detail || (job.state === "cancelled"
          ? (local ? "Cancelled. Nothing from this run was saved."
            : "Cancelled. Nothing from this run was saved to your drive.")
          : "See the log below.");
        // The service's ways forward (see plans, make room), then the free way out.
        const extra = el("div", "");
        drawActions(extra, err.actions);
        if (approvalNetwork && ctx.recipe) {
          const retry = el("button", S.pri, "Try saving again");
          retry.onclick = async () => {
            retry.disabled = true;
            const started = await startPack(out, ctx.recipe, ctx.name, "drive", ctx);
            if (!started && retry.isConnected) retry.disabled = false;
          };
          extra.appendChild(retry);
        }
        if (refused && !local && ctx.recipe) extra.appendChild(localInsteadBtn(out, ctx));
        if (extra.childNodes.length) out.insertBefore(extra, log);
        // An empty or half-filled bar under "did not take this nest" reads as work still
        // going on. Only a finished save keeps it.
        bar.remove();
        // A cancelled run's last log line is whatever it was doing when stopped ("Waiting
        // for you to approve…"), which reads as if it still is. Failures keep theirs: there
        // the log is the explanation. A refusal is explained by the service's own sentence,
        // and its log ends on "waiting for approval", so it goes too.
        if (job.state === "cancelled") log.remove();
        else if (refused) log.remove();
        if (job.state === "failed") toast("error", approvalNetwork ? "Couldn't reach your Renest drive"
          : refused ? "Not saved to your drive" : "Packing failed",
          stageLine.textContent);
      }
    }
  }, 1000);
}

// -------------------------------------------------------------- take back --
/** Close the take-back session at the engine, which revokes its permission at the
 * service. Fire and forget: a session nobody closes runs out on its own. */
function closeSession(keepalive = false) {
  const id = tb.session;
  tb.session = null;
  if (!id || !TB_SESSION_ID.test(id)) return;
  serveFetch(`/takeback/sessions/${id}`, { method: "DELETE", keepalive }).catch(() => {});
}

/** Whatever take-back the panel was showing is over. A fetch already bringing files back
 * is left to finish: stopping it halfway helps nobody, and it closes its own session. */
function endTakeback(keepalive = false) {
  if (tb.kind === "fetch" && tb.jobId) return;
  if (tb.kind === "session" && tb.jobId) {
    // Still waiting for the approval: withdraw it, so the code stops working.
    serveFetch(`/jobs/${tb.jobId}`, { method: "DELETE", keepalive }).catch(() => {});
  }
  clearInterval(tb.timer);
  tb.timer = null;
  tb.jobId = null;
  tb.kind = null;
  closeSession(keepalive);
}

/** Follow one take-back job. Its own timer, so a save on the other tab is untouched. */
function pollTakebackJob(jobId, kind, on) {
  clearInterval(tb.timer);
  tb.jobId = jobId;
  tb.kind = kind;
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      let job;
      try { job = await serveFetch(`/jobs/${jobId}`); }
      catch (e) { if (on.pollError) on.pollError(e); return; }
      if (tb.jobId !== jobId) { clearInterval(timer); return; }
      if (job.approval && job.state === "running") { if (on.approval) on.approval(job.approval); return; }
      if (TERMINAL.includes(job.state)) {
        clearInterval(timer);
        tb.timer = null;
        tb.jobId = null;
        tb.kind = null;
        on.done(job);
        return;
      }
      if (on.progress) on.progress(job);
    } finally {
      busy = false;
    }
  }, 1000);
  tb.timer = timer;
}

const SHOW_SAVED = "Show my saved workflows";

function drawTakeback(root) {
  root.appendChild(el("div", "font-weight:600", "Take back a workflow"));
  root.appendChild(el("p", S.sub + ";font-size:12px",
    "Brings a saved workflow and its files back into this ComfyUI, and says what changed " +
    "on this machine since it was saved. You approve it once, in your browser."));
  const out = el("div", "display:flex;flex-direction:column;gap:8px");
  root.appendChild(out);
  drawTakebackStart(out);
}

function drawTakebackStart(out) {
  out.replaceChildren();
  const show = el("button", S.pri + ";align-self:flex-start", SHOW_SAVED);
  show.onclick = () => openTakeback(out);
  out.appendChild(show);
}

/** A take-back that did not go through: the engine's sentence, the service's ways
 * forward, and a way back to the start. */
function drawTakebackError(out, title, err) {
  out.replaceChildren();
  out.appendChild(el("div", "font-weight:600", title));
  out.appendChild(el("p", S.sub, (err && (err.human || err.detail)) ||
    "The Renest engine did not say why."));
  const extra = el("div", "");
  drawActions(extra, err && err.actions);
  if (extra.childNodes.length) out.appendChild(extra);
  const again = el("button", S.sec + ";align-self:flex-start", "Start again");
  again.onclick = () => { endTakeback(); drawTakebackStart(out); };
  out.appendChild(again);
}

async function openTakeback(out) {
  endTakeback();
  out.replaceChildren(el("p", S.sub, "Asking the Renest engine…"));
  let res;
  try {
    res = await serveFetch("/takeback/sessions", { method: "POST", body: "{}" });
  } catch (e) {
    if (e.errorClass === "NOT_SIGNED_IN") {
      drawSignIn(out, e.message, { again: SHOW_SAVED });
      return;
    }
    drawTakebackError(out, "Couldn't start", { human: e.message });
    return;
  }
  const head = el("div", "font-weight:600", "Opening your saved workflows…");
  const waiting = el("div", S.box);
  waiting.style.display = "none";
  const line = el("div", S.sub, "");
  const cancel = el("button", S.sec + ";align-self:flex-start", "Cancel");
  out.replaceChildren(head, waiting, line, cancel);
  let shownCode = null;
  cancel.onclick = async () => {
    try { await serveFetch(`/jobs/${res.job_id}`, { method: "DELETE" }); } catch { /* already done */ }
  };
  pollTakebackJob(res.job_id, "session", {
    approval(approval) {
      head.textContent = "Waiting for approval";
      line.textContent = "";
      if (shownCode === approval.user_code) return;
      shownCode = approval.user_code;
      drawApproval(waiting, approval, "Approve this take-back");
    },
    pollError(e) { line.textContent = `Couldn't check on it just now: ${e.message}`; },
    progress() {
      if (shownCode !== null) {
        waiting.style.display = "none";
        head.textContent = "Approved — listing your saved workflows…";
      }
    },
    done(job) {
      const result = job.result || {};
      if (job.state === "succeeded" && TB_SESSION_ID.test(String(result.session_id || ""))) {
        tb.session = result.session_id;
        if (out.isConnected) drawNestList(out, Array.isArray(result.nests) ? result.nests : []);
        else closeSession();
        return;
      }
      if (!out.isConnected) return;
      const err = job.error || {};
      if (err.error_class === "NOT_SIGNED_IN") {
        drawSignIn(out, err.human, { again: SHOW_SAVED });
        return;
      }
      if (job.state === "cancelled") {
        drawTakebackError(out, "Stopped", { human: "Cancelled. Nothing was listed or fetched." });
        return;
      }
      drawTakebackError(out, "Couldn't list your saved workflows", err);
    },
  });
}

function closeBtn(out, label = "Close") {
  const b = el("button", S.sec + ";align-self:flex-start", label);
  b.onclick = () => { endTakeback(); drawTakebackStart(out); };
  return b;
}

function drawNestList(out, nests) {
  out.replaceChildren();
  out.appendChild(el("div", "font-weight:600", "Your saved workflows"));
  if (!nests.length) {
    out.appendChild(el("p", S.sub, "Your Renest drive has no saved workflows yet."));
    out.appendChild(closeBtn(out));
    return;
  }
  const box = el("div", S.box + ";display:flex;flex-direction:column");
  const rows = nests.map((n) => {
    const row = el("div", "display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;" +
      "padding:6px 0;border-bottom:1px solid var(--border-color, #333)");
    row.appendChild(el("span", "flex:1 1 140px;min-width:0;overflow-wrap:anywhere;font-weight:600",
      n.name || "(no name)"));
    const tag = n.ran === true ? "ran to completion" : n.ran === false ? "not run" : null;
    if (tag) row.appendChild(el("span", "font-size:11px;opacity:.75;flex:none", tag));
    row.appendChild(el("span", "font-family:monospace;font-size:11px;opacity:.75;flex:none",
      fmtBytes(n.size_bytes)));
    const cmp = el("button", S.sec + ";padding:4px 10px;font-size:12px;flex:none",
      "Compare with this machine");
    if (!n.head_version_id) {
      cmp.disabled = true;
      cmp.title = "This saved workflow has no finished version to take back.";
    }
    cmp.onclick = () => runTakeback(out, n, "compare");
    row.appendChild(cmp);
    return row;
  });
  rowsWithMore(box, rows, 10);
  out.appendChild(box);
  out.appendChild(closeBtn(out));
}

async function runTakeback(out, nest, mode) {
  const fetching = mode === "fetch";
  out.replaceChildren();
  const head = el("div", "font-weight:600", fetching
    ? `Bringing back the files of ${nest.name || "this workflow"}…`
    : `Comparing ${nest.name || "this workflow"} with this machine…`);
  const line = el("div", S.sub, "");
  const bar = el("div", "height:6px;border-radius:3px;background:var(--border-color, #333);overflow:hidden;margin:4px 0");
  const fill = el("div", "height:100%;width:0%;background:#2E8B6E;transition:width .4s");
  bar.appendChild(fill);
  const log = el("div", S.log, "");
  out.append(head, line);
  if (fetching) out.append(bar, log);
  if (!tb.session) {
    drawTakebackError(out, "This take-back has ended", {
      human: `Press "${SHOW_SAVED}" to approve a new one.` });
    return;
  }
  let res;
  try {
    res = await serveFetch("/takeback", { method: "POST", body: JSON.stringify({
      session_id: tb.session, nest_version_id: nest.head_version_id, mode }) });
  } catch (e) {
    drawTakebackError(out, "Couldn't start", { human: e.message });
    return;
  }
  pollTakebackJob(res.job_id, mode, {
    pollError(e) { line.textContent = `Couldn't check on it just now: ${e.message}`; },
    progress(job) {
      const p = job.progress || {};
      if (p.percent != null) fill.style.width = `${Math.round(p.percent)}%`;
      if (Array.isArray(job.logs_tail)) log.textContent = humanLog(job.logs_tail, true);
    },
    done(job) {
      // Bringing files back is the end of a take-back: the session closes either way.
      if (fetching) closeSession();
      if (!out.isConnected) return;
      const err = job.error || {};
      if (err.error_class === "TAKEBACK_SESSION_GONE") tb.session = null;
      if (job.state !== "succeeded") {
        drawTakebackError(out, job.state === "cancelled" ? "Stopped"
          : fetching ? "Couldn't bring the files back" : "Couldn't compare", err);
        return;
      }
      const result = job.result || {};
      if (fetching) drawFetched(out, nest, result);
      else drawReport(out, nest, result);
    },
  });
}

const shortId = (v) => (typeof v === "string" && /^[0-9a-f]{12,}$/.test(v) ? v.slice(0, 10) : v);
const bareHost = (u) => (typeof u === "string" ? u.replace(/^https?:\/\//, "").replace(/\.git$/, "") : "");

/** then → now, in words: unchanged, was … · now …, or what was not recorded. */
function thenNow(fact, show = (v) => String(v)) {
  const f = fact || {};
  const has = (v) => v !== null && v !== undefined && v !== "";
  if (f.state === "unchanged") return `unchanged (${show(f.then)})`;
  if (f.state === "changed") return `was ${show(f.then)} · now ${show(f.now)}`;
  if (has(f.then)) return `was ${show(f.then)} · now could not be read`;
  if (has(f.now)) return `now ${show(f.now)} · not recorded when it was saved`;
  return "not recorded";
}

function describePack(side) {
  if (!side) return "not installed";
  const id = side.version || shortId(side.commit);
  const where = bareHost(side.repo_url);
  if (id && where) return `${id} (${where})`;
  return id || where || "no version found";
}

/** "<path>: not handed out — get it yourself from <link>". The address is the file's
 * own origin, recorded at packing; only a web page is ever made a link. */
function withheldRow(path, originUrl, label = "") {
  const row = factRow(label, "", "font-size:12px");
  row.lastChild.appendChild(document.createTextNode(`${path}: not handed out — get it yourself from `));
  const href = safeHttpUrl(originUrl);
  row.lastChild.appendChild(href ? linkOut(href, href) : document.createTextNode("its source"));
  return row;
}

function drawReport(out, nest, result) {
  const rep = result.report || {};
  out.replaceChildren();
  out.appendChild(el("div", "font-weight:600", "What changed since it was saved"));
  out.appendChild(el("div", S.sub + ";font-size:12px", nest.name || ""));
  const box = el("div", S.box + ";display:flex;flex-direction:column;gap:2px");

  box.appendChild(factRow("ComfyUI", thenNow(rep.comfyui, shortId)));
  box.appendChild(factRow("Python", thenNow(rep.python)));
  const pk = rep.packages || {};
  if (pk.state === "unchanged") {
    box.appendChild(factRow("Packages", "unchanged"));
  } else if (pk.state === "changed") {
    // torch and its family one line each; the rest as counts.
    for (const c of pk.shown || []) box.appendChild(factRow(c.name, `was ${c.then} · now ${c.now}`));
    const bits = [];
    if (pk.other_changed) bits.push(`${pk.other_changed} other${pk.other_changed === 1 ? "" : "s"} at a different version`);
    if (pk.added) bits.push(`${pk.added} added since`);
    if (pk.removed) bits.push(`${pk.removed} no longer installed`);
    if (bits.length) box.appendChild(factRow("Packages", bits.join(" · ")));
  } else {
    box.appendChild(factRow("Packages", `not compared${pk.why ? ` — ${pk.why}` : ""}`));
  }
  const gpu = rep.gpu || {};
  if (gpu.then || gpu.now) box.appendChild(factRow("GPU", thenNow(gpu)));

  // Custom nodes: how many of the ones it used are here, and a line for each that is not
  // the same as then.
  const packs = Array.isArray(rep.node_packs) ? rep.node_packs : [];
  if (packs.length) {
    const present = packs.filter((p) => p.state !== "missing").length;
    box.appendChild(factRow("Custom nodes", `${present} of ${packs.length} present`));
    const lines = packs.filter((p) => p.state === "missing" || p.state === "changed").map((p) =>
      factRow("", `${p.dir}: was ${describePack(p.then)} · now ${p.state === "missing"
        ? "not installed" : describePack(p.now)}`, "font-size:12px"));
    rowsWithMore(box, lines);
  } else {
    box.appendChild(factRow("Custom nodes", "none recorded for this workflow"));
  }

  const files = Array.isArray(rep.files) ? rep.files : [];
  const c = rep.counts || {};
  const sum = [`${c.unchanged || 0} unchanged`, `${c.missing || 0} missing`,
    `${c.different_here || 0} different here`];
  if (c.withheld) sum.push(`${c.withheld} not handed out`);
  box.appendChild(factRow("Files", sum.join(" · ")));
  const fileLines = [];
  for (const f of files) {
    if (f.state === "missing") {
      fileLines.push(factRow("", `${f.path}: missing — will be fetched (${fmtBytes(f.size_bytes)})`,
        "font-size:12px"));
    } else if (f.state === "different_here") {
      fileLines.push(factRow("", `${f.path}: different bytes here — yours will be kept, ours lands beside it`,
        "font-size:12px"));
    } else if (f.state === "withheld") {
      fileLines.push(withheldRow(f.path, f.origin_url));
    } else if (f.state === "refused") {
      fileLines.push(factRow("", `${f.path}: refused — ${f.why || "it would be placed where files get run as code"}`,
        "font-size:12px;color:var(--error-text, #e5484d)"));
    } else if (f.state === "sidebar_workflow") {
      fileLines.push(factRow("", `${f.path}: the workflow — goes to your Workflows list`,
        "font-size:12px"));
    } else if (f.state === "not_placeable") {
      fileLines.push(factRow("", `${f.path}: can't be placed inside this ComfyUI folder — left out`,
        "font-size:12px"));
    }
  }
  rowsWithMore(box, fileLines);
  out.appendChild(box);

  const buttons = el("div", "display:flex;flex-wrap:wrap;gap:8px");
  const bring = el("button", S.pri, "Bring the missing files back");
  bring.onclick = () => runTakeback(out, nest, "fetch");
  buttons.append(bring, closeBtn(out));
  out.appendChild(buttons);
  out.appendChild(el("p", S.sub + ";font-size:11px", TAKEBACK_FINE_PRINT));
}

function drawFetched(out, nest, result) {
  const o = result.outcome || {};
  out.replaceChildren();
  // The heading tells the truth about the count: nothing fetched and something failed
  // is not "files back" (real-stack acceptance, 2026-10-19, offline fetch).
  const failed = Number(o.failed) || 0;
  const fetched = Number(o.fetched) || 0;
  const head = failed && !fetched ? `✗ ${nest.name || "Workflow"}: couldn't bring the files back`
    : failed ? `⚠ ${nest.name || "Workflow"}: some files back, ${failed} couldn't be fetched`
    : `✓ ${nest.name || "Workflow"}: files back`;
  out.appendChild(el("div", "font-weight:600", head));
  let said = `Files back: ${o.fetched || 0} fetched, ${o.already_here || 0} already here, ` +
    `${o.kept_yours || 0} kept yours (see .renest/kept).`;
  said += o.sidebar_workflow ? " Workflow added to your Workflows list."
    : " This save had no editor copy of the workflow, so nothing was added to your Workflows list.";
  out.appendChild(el("p", "margin:0", said));
  const box = el("div", "display:flex;flex-direction:column;gap:2px");
  const lines = [];
  for (const w of o.withheld_files || []) lines.push(withheldRow(w.path, w.origin_url, null));
  for (const f of o.failed_files || []) {
    lines.push(factRow(null, `${f.path}: couldn't be fetched (${f.why || "no reason given"})`,
      "font-size:12px;color:var(--error-text, #e5484d)"));
  }
  rowsWithMore(box, lines);
  if (lines.length) out.appendChild(box);
  if (result.report_path) {
    const where = el("div", "font-size:11px;opacity:.6", "The full report is at");
    where.appendChild(el("div", "font-family:monospace;overflow-wrap:anywhere;opacity:.9",
      result.report_path));
    out.appendChild(where);
  }
  out.appendChild(el("p", S.sub + ";font-size:11px", TAKEBACK_FINE_PRINT));
  out.appendChild(closeBtn(out, "Done"));
  toast("success", "Files back", `${o.fetched || 0} fetched, checked byte for byte.`);
}

// -------------------------------------------------------------- extension --
app.registerExtension({
  name: "renest.panel",
  async setup() {
    try {
      app.extensionManager.registerSidebarTab({
        id: "renest",
        icon: "pi pi-inbox",
        title: "Renest",
        tooltip: "Nest this run — save its files and dependencies",
        type: "custom",
        render: (elArg) => { panelEl = elArg; render(); },
      });
    } catch (e) {
      console.warn("[renest] sidebar API unavailable:", e);
    }
    // Leaving the page ends a take-back too; keepalive lets the close go out as it unloads.
    window.addEventListener("pagehide", () => endTakeback(true));
    api.addEventListener("execution_start", () => {
      runStateKnown = true;
      runInProgress = true;
      lastRunFlag = false;
      if (panelEl && activeTab === "save") render();
    });
    api.addEventListener("execution_error", (ev) => {
      runStateKnown = true;
      const d = (ev && ev.detail) || {};
      const msg = d.exception_message || d.node_type || "Workflow execution failed in ComfyUI.";
      lastRunError = String(msg);
      runInProgress = false;
      lastRunFlag = false;
      autoPreviewAfterRun = false;
      if (panelEl && activeTab === "save") render();
    });
    api.addEventListener("execution_interrupted", () => {
      runStateKnown = true;
      lastRunError = "Workflow execution was interrupted.";
      runInProgress = false;
      lastRunFlag = false;
      autoPreviewAfterRun = false;
      if (panelEl && activeTab === "save") render();
    });
    // The moment a run succeeds is the moment worth saving — this tool only ever
    // reproduces runs that already worked, so that is exactly when to offer it.
    api.addEventListener("execution_success", async () => {
      runStateKnown = true;
      runInProgress = false;
      lastRunFlag = true;
      try {
        lastGoodGraph = graphKey((await app.graphToPrompt()).output);
      } catch {
        lastGoodGraph = null; // could not read the canvas: the panel asks for another run
      }
      lastRunError = null;
      // No "before the machine disappears" here: until the nest is in the cloud drive it
      // sits on this machine's own disk, and a warning that implies otherwise misleads.
      toast("info", "Run succeeded", "You can nest it from the Renest tab.");
      // Not while a take-back is on screen: redrawing would throw away its list and report.
      if (panelEl && activeTab === "save") render();
    });
  },
});
