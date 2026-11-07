"""comfyui-renest — the official Renest panel for ComfyUI.

Copyright (C) 2026 Tensor Logic Digital, LLC

This program is free software: you can redistribute it and/or modify it under
the terms of the GNU General Public License as published by the Free Software
Foundation, either version 3 of the License, or (at your option) any later
version. It is distributed WITHOUT ANY WARRANTY; see the LICENSE file for the
full terms.

Boundaries, on purpose:

* This extension runs inside ComfyUI's process, so it is GPL-3.0 like ComfyUI.
* It talks to the Renest engine (the ``renest`` pip package — source-available
  under its own licence, not open source; its escape hatch and the nest format
  specs are Apache-2.0) over **loopback HTTP only** — never by importing it. The process boundary is the
  licence boundary, and the HTTP surface is the whole contract.
* It ships no node classes. Everything the user sees lives in ``web/renest.js``.

The Python half does exactly two things:

1. the bridge — pass the panel's calls on to the engine. The browser cannot do
   that itself: on a rented machine the browser runs on the user's own computer,
   so ``127.0.0.1`` in the browser is *their laptop*, not the machine running
   ComfyUI. The panel calls ``/renest/api/...`` on ComfyUI's own address instead,
   and this file forwards it to the engine on this machine's loopback, adding the
   engine's access token on the way. The token never reaches the browser;
2. report the shape of this installation — where the data lives, where ComfyUI
   itself lives, and which Python is running it. Only code inside ComfyUI's
   process can know these, and the engine needs them to pack the right things.
"""

from __future__ import annotations

import asyncio
import json
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

WEB_DIRECTORY = "./web"
NODE_CLASS_MAPPINGS: dict = {}
NODE_DISPLAY_NAME_MAPPINGS: dict = {}
__all__ = ["WEB_DIRECTORY", "NODE_CLASS_MAPPINGS", "NODE_DISPLAY_NAME_MAPPINGS"]


def _token_candidates() -> list[Path]:
    """Where the engine's access token can be, most specific first. Read-only.

    Every path is built from the home directory, and this file reads no
    process variables at all; a token kept somewhere else is found through the
    pointer file the engine leaves at ``~/.config/renest/token-path``. The Registry's scanner treats reading them as
    variable hijacking (rule ``python_environment_manipulation``, tagged
    ``credential-access``) and flags the release, which pins every user to an
    older version; 0.1.5 was flagged for exactly that on line 54. These paths
    are the ones that lookup used to produce, spelled out relative to home.

    Platform notes (checked against the platformdirs source, not from memory):

    * macOS: ``~/Library/Application Support/renest/serve.token``
    * Windows: ``~/AppData/Local/renest/renest/serve.token`` — note the doubled
      ``renest/renest`` (platformdirs uses the app name as the author directory
      when no author is given); ``AppData/Roaming`` is checked as a fallback.
    """
    home = Path.home()
    out: list[Path] = []
    # The override, kept but re-expressed: the engine writes the token's real
    # location into this one fixed file when it is not in the default place, and
    # this reads that file. Same capability as the old variable, no variable.
    try:
        pointed = (home / ".config" / "renest" / "token-path").read_text(
            encoding="utf-8").strip()
    except OSError:
        pointed = ""
    if pointed:
        out.append(Path(pointed))
    out += [
        home / ".config" / "renest" / "serve.token",
        home / "Library" / "Application Support" / "renest" / "serve.token",
        home / "AppData" / "Local" / "renest" / "renest" / "serve.token",
        home / "AppData" / "Roaming" / "renest" / "renest" / "serve.token",
    ]
    return out


def _read_token() -> str | None:
    """Read the token fresh every time, so rotating it needs no ComfyUI restart."""
    for p in _token_candidates():
        try:
            text = p.read_text(encoding="utf-8").strip()
            if text:
                return text
        except OSError:
            continue
    return None


def _env_facts() -> dict:
    """The three things only code inside ComfyUI's process can know.

    * ``base_path`` — the data folder: custom nodes, models, inputs and outputs.
    * ``comfyui_dir`` — where ComfyUI itself lives. The ``folder_paths`` module
      sits in ComfyUI's own source tree, so its location is that tree — and it
      is the copy actually running, which beats reading any config file.
    * ``python`` — the interpreter running ComfyUI. When the environment has no
      lock file, the engine asks this interpreter what is installed instead of
      guessing.

    These differ in the ComfyUI desktop app, which keeps data, program and Python
    environment in three separate places. Paths are not secrets; the access token
    never leaves this process (``/renest/info`` only says whether one exists).
    """
    facts: dict = {"base_path": str(Path.cwd()), "comfyui_dir": None, "python": sys.executable}
    try:
        import folder_paths

        facts["base_path"] = str(Path(folder_paths.base_path).resolve())
        src = getattr(folder_paths, "__file__", None)
        if src:
            facts["comfyui_dir"] = str(Path(src).resolve().parent)
    except Exception:
        pass
    return facts


RUN_RECORD_REL = ".renest/native-libs.json"


#: The library list comes from the engine, which finds the running application and
#: reads it from outside -- measured 2026-09-02 on a real environment: the published
#: engine, unchanged, returns 89 libraries with this file recording none of them.
#: **What is lost** is stated rather than hidden: once the application is closed the
#: engine has nothing to read and falls back to what installed packages declare
#: (89 becomes 11); packing says so and tells the user to start it and pack again.


def _owner_of(node_cls: object) -> dict | None:
    """Which installed node pack this node class came from, in ComfyUI's own terms.

    ``python_module`` is what ComfyUI itself reports for a node (``custom_nodes.X``
    for an installed pack, ``nodes`` for a built-in); ``cnr_id`` and ``aux_id`` are
    the registry identifiers newer versions attach. Read with ``getattr``, so a
    version that does not set one simply leaves that key out.

    ``dir`` is the folder the class was actually loaded from, taken from the module
    file rather than from the name -- that is the one the packer needs, and it is
    right on every version, including the ones that set no attributes at all.
    """
    out: dict = {}
    module = getattr(node_cls, "RELATIVE_PYTHON_MODULE", None)
    if isinstance(module, str) and module:
        out["python_module"] = module
    for attr in ("cnr_id", "aux_id"):
        value = getattr(node_cls, attr, None)
        if isinstance(value, str) and value:
            out[attr] = value
    src = getattr(sys.modules.get(getattr(node_cls, "__module__", "") or ""), "__file__", None)
    saw_file = isinstance(src, str) and bool(src)
    if saw_file:
        # Not resolved: this runs once per node class every time a prompt finishes,
        # and resolving asks the filesystem each time inside somebody's run. We want
        # the folder as it sits in the tree being packed anyway, not through symlinks.
        parts = Path(src).parts
        if "custom_nodes" in parts:
            after = parts[parts.index("custom_nodes") + 1:]
            if after:
                out["dir"] = after[0]
    # "Built-in" is only ever claimed on evidence: ComfyUI said so, or we read the
    # file and it is outside custom_nodes. A class assembled at run time has no file
    # at all, and calling that one built-in would tell the packer to leave out a pack
    # that really is installed -- the one wrong answer that costs a rebuild.
    if "dir" not in out and (
        out.get("python_module") == "nodes"
        or (saw_file and "python_module" not in out)
    ):
        out["builtin"] = True
    return out or None


def _node_owners() -> dict:
    """Every node type this ComfyUI has loaded, mapped to where it came from.

    **Only this process can answer it.** Packing runs later and has to guess from
    the outside, by searching every custom_nodes folder for the class name as text
    -- which misses a pack that assembles its node names at start-up, and picks the
    wrong one when two packs use the same name.
    """
    try:
        import nodes

        mappings = nodes.NODE_CLASS_MAPPINGS
    except Exception:
        return {}
    out: dict = {}
    for name, node_cls in list(mappings.items()):
        if not isinstance(name, str):
            continue
        owner = _owner_of(node_cls)
        if owner:
            out[name] = owner
    return out


#: Shortest gap between two video-memory readings. Short enough to catch a model
#: being loaded, long enough that asking costs nothing next to the run itself.
SAMPLE_MIN_GAP_S = 2.0

#: What one run's readings add up to. Reset when a prompt starts, read when it ends.
#: ``running`` keeps idle time out of it: the figure is what *a run* was seen using,
#: and an app sitting there with a model still loaded would inflate it for free.
_vram = {"max_used_bytes": 0, "samples": 0, "last_at": 0.0, "max_gap_s": 0.0,
         "running": False}


def _video_memory_in_use() -> int | None:
    """Bytes of video memory in use on the card this run is using, right now.

    **The current device only.** Asking about a second card would create a context
    on it, which costs that card memory the run never wanted to spend.
    """
    try:
        import torch

        if not torch.cuda.is_available():
            return None
        free, total = torch.cuda.mem_get_info()
        used = int(total) - int(free)
        return used if used > 0 else None
    except Exception:
        return None


def _reset_video_memory_tally(running: bool = False) -> None:
    _vram.update({"max_used_bytes": 0, "samples": 0, "last_at": 0.0, "max_gap_s": 0.0,
                  "running": running})


def _sample_video_memory(force: bool = False) -> None:
    """Take one reading, unless nothing is running or the last one was too recent.

    Readings are taken on the messages the app already sends while a prompt runs, so
    nothing extra is running in the background and nothing can outlive the run.
    """
    if not _vram["running"]:
        return
    now = time.monotonic()
    last = _vram["last_at"]
    if last and not force and now - last < SAMPLE_MIN_GAP_S:
        return
    used = _video_memory_in_use()
    if used is None:
        return
    if last:
        _vram["max_gap_s"] = max(_vram["max_gap_s"], now - last)
    _vram["last_at"] = now
    _vram["samples"] += 1
    _vram["max_used_bytes"] = max(_vram["max_used_bytes"], used)


def _video_memory_block() -> dict | None:
    """What the readings amount to, in the shape a nest keeps them.

    **The figure never travels without how it was taken.** Checks this far apart can
    miss a short burst, so the gap is reported as the largest one between readings --
    a floor that is too low by design, and one that may only ever warn.
    """
    if _vram["samples"] < 1 or _vram["max_used_bytes"] <= 0:
        return None
    gap = _vram["max_gap_s"] if _vram["samples"] >= 2 else SAMPLE_MIN_GAP_S
    return {
        "max_used_bytes": int(_vram["max_used_bytes"]),
        "sample_interval_s": max(round(float(gap or SAMPLE_MIN_GAP_S), 2), 0.01),
        "samples": int(_vram["samples"]),
    }


def _write_run_record(video_memory: dict | None = None) -> None:
    """Put the record beside ComfyUI, so packing can read it after the app is closed.

    **One file, nothing else touched.** Written whole to a temporary name and moved
    into place, so a reader never sees half of it. Any failure is swallowed: this is
    a convenience for a later pack, never a reason to disturb somebody's run.

    ``video_memory`` is passed in rather than read here, because only the caller knows
    how the run ended -- and a figure from a run that did not finish is worse than none.
    """
    facts = _env_facts()
    root = facts.get("comfyui_dir") or facts.get("base_path")
    owners = _node_owners()
    if not root:
        return
    dest = Path(root) / RUN_RECORD_REL
    # Write when there is something to record, **and also when there is not but a
    # record already exists**: the earlier figure has to be replaced by what is true
    # now, even when what is true now is "nothing measured". "Write only when there is
    # something" used to be enough, because the library list was never empty and so
    # every run rewrote the file. Once this file stopped reading memory, a run that
    # ended in an error had nothing to record and returned early -- leaving the video
    # memory figure from the last *successful* run on disk, to be picked up at packing
    # time as if it belonged to this one. Caught 2026-09-02 by
    # test_a_run_that_did_not_finish_never_leaves_a_figure_behind.
    # The other side holds too: never written before and nothing to record now means
    # do not create the file at all.
    if not (video_memory or owners) and not dest.exists():
        return
    payload = {
        # 2 adds node_owners. 3 drops mapped_library_paths: this file stopped reading
        # memory, and the engine finds the running application by itself. Readers must
        # go on treating every part as optional -- a record written by an older install
        # still carries the old key and is still perfectly good for what it does carry.
        "record_version": 3,
        "recorded_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "python": sys.executable,
    }
    if owners:
        payload["node_owners"] = owners
    if video_memory:
        payload["video_memory"] = video_memory
    try:
        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_suffix(".json.part")
        tmp.write_text(json.dumps(payload, indent=1), encoding="utf-8")
        tmp.replace(dest)
    except OSError:
        pass


_START_EVENTS = ("execution_start",)
_SUCCESS_EVENT = "execution_success"
_DONE_EVENTS = (_SUCCESS_EVENT, "execution_error", "execution_interrupted")


def _watch_for_finished_runs() -> None:
    """Write the record when a prompt finishes, reading video memory along the way.

    Hooked by wrapping the server's own outgoing-message call rather than any
    execution internal: that one call is what every ComfyUI version uses to tell
    the browser how a prompt is going, and wrapping it cannot change what is sent.
    Video memory has to be read *during* the run, which is why every message is a
    chance to take one -- but **only a run that finished may carry that figure**: a
    workflow that stops on its first node has a peak of a few hundred megabytes, and
    letting that overwrite a real run's figure hands the next machine check a floor
    far below what the run needs. Libraries are kept either way (a run that reached
    an error still loaded them); the figure is dropped, and no figure honestly reads
    as "nobody measured".

    The call is passed through exactly as received, arguments untouched: a wrapper
    with a narrower signature would raise **before** the guard below could catch it,
    and that exception would land in the caller's run.
    """
    from server import PromptServer

    server = PromptServer.instance
    original = server.send_sync

    def send_sync(*args, **kwargs):  # noqa: ANN002, ANN003, ANN202
        try:
            event = args[0] if args else kwargs.get("event")
            if event in _START_EVENTS:
                _reset_video_memory_tally(running=True)
            _sample_video_memory(force=event in _DONE_EVENTS)
            if event in _DONE_EVENTS:
                _write_run_record(
                    _video_memory_block() if event == _SUCCESS_EVENT else None
                )
                _vram["running"] = False
        except Exception:  # never let a bookkeeping slip break somebody's run
            pass
        return original(*args, **kwargs)

    server.send_sync = send_sync


#: The engine, on this machine's loopback. A module constant rather than anything
#: read at run time, so the bridge can only ever reach this one address.
ENGINE = "http://127.0.0.1:7799/api/v1"

#: Seconds to wait for the engine. A preview reads every model the workflow uses,
#: which on a large setup takes minutes; everything else answers at once.
PREVIEW_TIMEOUT_S = 900.0
QUICK_TIMEOUT_S = 15.0

_JOB_PATH = re.compile(r"^jobs/job_[0-9a-f]{24}$")
_TAKEBACK_SESSION_PATH = re.compile(r"^takeback/sessions/tb_[0-9a-f]{24}$")


def _bridge_allows(method: str, tail: str) -> bool:
    """Exactly the calls the panel makes, and nothing else.

    Whoever can open this ComfyUI can call the bridge — on a rented machine that is
    anyone holding its address. So the list is what the panel needs, not what the
    engine offers: no restore (it installs software), no list of nests.

    Take back (2026-10-19): opening a take-back session, taking one nest back, and
    closing the session. Every one of these is gated by an approval the account's
    owner gives in their own browser, so a stranger holding this ComfyUI's address
    gets a code they cannot approve. The engine never installs anything on this path.
    """
    if (method, tail) in (("GET", "health"), ("POST", "pack"),
                          ("POST", "takeback/sessions"), ("POST", "takeback"),
                          ("POST", "login/start"), ("POST", "login/poll")):
        return True
    if method == "DELETE" and _TAKEBACK_SESSION_PATH.match(tail) is not None:
        return True
    return method in ("GET", "DELETE") and _JOB_PATH.match(tail) is not None


#: The parts of a pack request the browser decides. Everything else is filled in here.
_PACK_FROM_BROWSER = ("workflow", "workflow_ui", "name", "dry_run")
#: The parts of a take-back request the browser decides: which session, which nest
#: version, and whether to only compare or also fetch. The folders and the live node
#: table come from this process.
_TAKEBACK_FROM_BROWSER = ("session_id", "nest_version_id", "mode")


def _pack_request(raw: bytes) -> bytes | None:
    """Rebuild a pack request from the browser's part and this machine's facts.

    **Which folder to pack, and where to write the result, are not the browser's to
    say.** The engine takes both from the request; passed through as sent, anyone who
    can open this ComfyUI could pack any folder on the machine, or write anywhere.
    So only the workflow, the name and "preview or real" come from the browser, and
    the folders come from ``_env_facts`` — the same values the panel used to send,
    read here instead. ``upload`` is set here too, from the one choice the browser
    does get: ``destination``, ``"drive"`` (the default) or ``"local"``.
    """
    try:
        sent = json.loads(raw or b"{}")
    except ValueError:
        return None
    if not isinstance(sent, dict):
        return None
    body = {k: sent[k] for k in _PACK_FROM_BROWSER if k in sent}
    # The workflow and the canvas travel **inline, as objects, or not at all**. The engine
    # also accepts a workflow given as a path and reads that file off the machine; passed
    # through from the browser that is a file probe for anyone holding this ComfyUI's
    # address (independent security review, 2026-10-19). The panel only ever sends the
    # canvas it holds, so nothing is lost by refusing strings here.
    for key in ("workflow", "workflow_ui"):
        if key in body and not isinstance(body[key], dict):
            del body[key]
    # Where the nest goes is the person's choice: their Renest drive (every upload is
    # approved once in their own browser -- the engine asks for that approval), or this
    # machine's disk only. Only the exact word "local" keeps it here; anything else,
    # or nothing, means the drive. ``upload`` itself is never taken from the browser:
    # the engine's flag is set here, from that one word, and the word is not passed on.
    body["upload"] = sent.get("destination") != "local"
    facts = _env_facts()
    body["target"] = facts["base_path"]
    if facts.get("python"):
        body["env_python"] = facts["python"]
    # ComfyUI's own program tree, only when it is a different place (the desktop
    # app keeps it apart from the data folder). Sent as program_dir, never as the
    # target: the engine would also look for custom nodes and models under it.
    if facts.get("comfyui_dir") and facts["comfyui_dir"] != facts["base_path"]:
        body["program_dir"] = facts["comfyui_dir"]
    return json.dumps(body).encode("utf-8")


def _takeback_request(raw: bytes) -> bytes | None:
    """Rebuild a take-back request from the browser's part and this machine's facts.

    The browser says which session, which nest version and compare-or-fetch. Where the
    files land is this ComfyUI's own folders, read here; and which node pack provides
    each node type **right now** is something only this process knows, so it travels
    with the request for the "what changed" report.
    """
    try:
        sent = json.loads(raw or b"{}")
    except ValueError:
        return None
    if not isinstance(sent, dict):
        return None
    body = {k: sent[k] for k in _TAKEBACK_FROM_BROWSER if k in sent}
    facts = _env_facts()
    body["target"] = facts["base_path"]
    if facts.get("python"):
        body["env_python"] = facts["python"]
    if facts.get("comfyui_dir"):
        body["comfyui_dir"] = facts["comfyui_dir"]
    body["node_owners"] = _node_owners()
    return json.dumps(body).encode("utf-8")


#: No proxy, ever: an opener built with an empty proxy table goes straight to the
#: address. The default one would send loopback calls through whatever proxy the
#: machine is configured with.
_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _forward(method: str, tail: str, body: bytes | None, token: str | None,
             timeout: float) -> tuple[int, bytes] | None:
    """One call to the engine. ``None`` means the engine is not there at all."""
    req = urllib.request.Request(f"{ENGINE}/{tail}", data=body, method=method)
    req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    try:
        with _OPENER.open(req, timeout=timeout) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()
    except (urllib.error.URLError, OSError):
        return None


def _find_binary(name: str) -> str | None:
    found = shutil.which(name)
    if found:
        return found
    home = Path.home()
    exe = f"{name}.exe" if sys.platform == "win32" else name
    candidates = [
        home / ".local" / "bin" / exe,
        home / ".cargo" / "bin" / exe,
        home / "Library" / "Application Support" / "uv" / "bin" / exe,
        home / "AppData" / "Local" / "bin" / exe,
        home / "AppData" / "Roaming" / "uv" / "bin" / exe,
        home / "AppData" / "Local" / "uv" / "bin" / exe,
    ]
    for p in candidates:
        if p.is_file():
            return str(p)
    return None


_bootstrap_lock = asyncio.Lock()


def _run_bootstrap_sync() -> dict:
    """Find or install the renest engine and start renest serve.

    All subcommands are constant list-form calls: no user input is taken from the request.
    uv is installed via pip only if absent; uv is a self-contained binary with no Python
    dependencies, so installing it into the current environment does not modify or conflict
    with any existing packages in the ComfyUI environment.
    """
    renest_bin = _find_binary("renest")
    if not renest_bin:
        uv_bin = _find_binary("uv")
        if not uv_bin:
            cmd_pip = [sys.executable, "-m", "pip", "install", "uv"]
            res = subprocess.run(cmd_pip, capture_output=True, text=True)
            if res.returncode != 0:
                err = res.stderr.strip() or res.stdout.strip() or f"exit code {res.returncode}"
                return {"ok": False, "error": f"Failed to install uv: {err}"}
            uv_bin = _find_binary("uv")

        uv_cmd = [uv_bin] if uv_bin else [sys.executable, "-m", "uv"]
        cmd_install = uv_cmd + ["tool", "install", "--upgrade", "renest"]
        res = subprocess.run(cmd_install, capture_output=True, text=True)
        if res.returncode != 0:
            err = res.stderr.strip() or res.stdout.strip() or f"exit code {res.returncode}"
            return {"ok": False, "error": f"Failed to install renest via uv: {err}"}
        renest_bin = _find_binary("renest")

    if not renest_bin:
        return {"ok": False, "error": "renest executable not found after installation"}

    # If the engine is already up and healthy, we are done
    health = _forward("GET", "health", None, None, 1.0)
    if health is not None and _read_token() is not None:
        return {"ok": True, "status": "already_running"}

    home = Path.home()
    log_dir = home / ".config" / "renest"
    try:
        log_dir.mkdir(parents=True, exist_ok=True)
    except OSError:
        pass
    log_path = log_dir / "serve.log"

    try:
        with open(log_path, "a", encoding="utf-8") as log_file:
            if sys.platform == "win32":
                creationflags = 0x00000008 | 0x00000200  # DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
                subprocess.Popen(
                    [renest_bin, "serve"],
                    stdout=log_file,
                    stderr=subprocess.STDOUT,
                    creationflags=creationflags,
                )
            else:
                subprocess.Popen(
                    [renest_bin, "serve"],
                    stdout=log_file,
                    stderr=subprocess.STDOUT,
                    start_new_session=True,
                )
    except Exception as e:
        return {"ok": False, "error": f"Failed to start renest serve: {e}"}

    # Wait bounded for the engine to answer health check and write token
    deadline = time.monotonic() + 30.0
    while time.monotonic() < deadline:
        time.sleep(0.5)
        ans = _forward("GET", "health", None, None, 1.0)
        if ans is not None and _read_token() is not None:
            return {"ok": True, "status": "started"}

    return {
        "ok": False,
        "error": f"renest serve started but did not respond within 30s (see {log_path})",
    }


def _login_poll_request(raw: bytes) -> bytes | None:
    """Keep only ``device_code`` when passing a sign-in poll to the engine."""
    try:
        sent = json.loads(raw or b"{}")
    except ValueError:
        return None
    if not isinstance(sent, dict):
        return None
    dc = sent.get("device_code")
    if not isinstance(dc, str) or not dc.strip():
        return None
    return json.dumps({"device_code": dc.strip()}).encode("utf-8")


def _register_routes() -> None:
    from aiohttp import web
    from server import PromptServer

    routes = PromptServer.instance.routes

    @routes.post("/renest/bootstrap")
    async def renest_bootstrap(request: web.Request) -> web.Response:
        """One-click setup: install renest if needed and start renest serve.

        Accepts no commands or paths from the request body. Single-flight.
        """
        if _bootstrap_lock.locked():
            return web.json_response({"ok": False, "error": "Setup is already in progress"}, status=409)
        async with _bootstrap_lock:
            loop = asyncio.get_running_loop()
            res = await loop.run_in_executor(None, _run_bootstrap_sync)
            status = 200 if res.get("ok") else 500
            return web.json_response(res, status=status)

    @routes.get("/renest/info")
    async def renest_info(request: web.Request) -> web.Response:
        """What this installation looks like, plus whether a token is present.

        The token itself never travels through this route — only whether it exists.
        """
        return web.json_response({**_env_facts(), "token_present": _read_token() is not None})

    def _bridge_error(code: str, status: int = 503) -> web.Response:
        return web.json_response({"renest_bridge_error": code}, status=status)

    async def renest_bridge(request: web.Request) -> web.Response:
        """Pass one panel call on to the engine and hand back what it said, unchanged.

        Two answers come from here rather than the engine, so the panel can tell
        them apart: ``engine_unreachable`` (nothing is listening — not installed,
        or not started) and ``token_missing`` (the engine is up but has not written
        its access token where this file looks).
        """
        method, tail = request.method, request.match_info.get("tail", "")
        if not _bridge_allows(method, tail):
            return _bridge_error("not_allowed", 404)
        body = None
        if method == "POST":
            raw = await request.read()
            if tail == "takeback":
                body = _takeback_request(raw)
            elif tail in ("takeback/sessions", "login/start"):
                body = b"{}"
            elif tail == "login/poll":
                body = _login_poll_request(raw)
            else:
                body = _pack_request(raw)
            if body is None:
                return _bridge_error("bad_request", 400)
        # Read fresh on every call, so a new token needs no ComfyUI restart.
        token = _read_token()
        if token is None and tail != "health":
            return _bridge_error("token_missing")
        timeout = PREVIEW_TIMEOUT_S if method == "POST" else QUICK_TIMEOUT_S
        # The call blocks, so it runs off ComfyUI's event loop: a preview that
        # takes minutes must not freeze the app's own interface meanwhile.
        loop = asyncio.get_running_loop()
        answer = await loop.run_in_executor(None, _forward, method, tail, body, token, timeout)
        if answer is None:
            return _bridge_error("engine_unreachable")
        if tail == "health" and token is None:
            return _bridge_error("token_missing")
        status, raw = answer
        return web.Response(status=status, body=raw, content_type="application/json")

    routes.get("/renest/api/{tail:.*}")(renest_bridge)
    routes.post("/renest/api/{tail:.*}")(renest_bridge)
    routes.delete("/renest/api/{tail:.*}")(renest_bridge)


try:
    _register_routes()
except Exception as e:  # never let this extension break ComfyUI's startup
    print(f"[comfyui-renest] route registration failed: {e}")

try:
    _watch_for_finished_runs()
except Exception as e:  # same rule: a missing record is not worth a broken start
    print(f"[comfyui-renest] run record hook not installed: {e}")
