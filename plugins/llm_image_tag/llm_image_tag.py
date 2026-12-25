#!/usr/bin/env python3
"""
LLM Image Tag Plugin

This plugin uses a vision-capable LLM to suggest tags for an image. It can be started
from the UI (operations menu on the image page) or run as a task.

It is self-contained and does not require the CommunityScrapers repo at runtime.
"""

from __future__ import annotations

import base64
import json
import mimetypes
import os
import re
import time
import sys
import traceback
import urllib.error
import urllib.request
from typing import Any, Optional, List, Dict
import io
from PIL import Image

# Stash helper classes
try:
    from StashPluginHelper import StashPluginHelper, taskQueue  # type: ignore
except Exception:
    from stash_helper_fallback import StashPluginHelper, taskQueue  # type: ignore

# ----------------------------
# Configuration and utilities
# ----------------------------

DEFAULT_BASE_URL = "http://localhost:11434/v1"
DEFAULT_MODEL = "gemma3:4b-it-q8_0"
DEFAULT_TEMP = 0.7
DEFAULT_MAX_TOKENS = -1
DEFAULT_TIMEOUT = 3600.0

PROMPT_DEFAULT = (
    "You are a tagging assistant. Look carefully at the image and return ONLY a JSON array "
    "of short, general-purpose tags that DIRECTLY describe what is clearly visible in the image. "
    "Include as many tags as are applicable; there is no strict upper limit. "
    "Use lowercase ASCII letters/digits; multiword tags may contain spaces. "
    "Do NOT use dashes; use spaces between words. "
    "Do NOT guess or infer hidden attributes. Include a tag only if it is clearly visible in the image. "
    "No private data, no people-identification or names, no hashes, no numbering, no explanations, "
    "no code fences, no extra text."
)

# Do not set a hard-coded default for llmBaseUrl here to avoid masking UI-saved config.
# The final value is resolved in _resolve_base_url() with robust precedence.
settings = {
    "llmModel": DEFAULT_MODEL,
    "llmTemp": DEFAULT_TEMP,
    "llmMaxTokens": DEFAULT_MAX_TOKENS,
    "llmTimeout": DEFAULT_TIMEOUT,
    "batchAllowCreateNewTags": False,
    "batchSkipAlreadyTagged": False,
    "zzdebugTracing": False,
}

try:
    from llm_image_tag_settings import config  # type: ignore
except Exception:
    config = {}

stash = StashPluginHelper(settings=settings, config=config, maxbytes=10 * 1024 * 1024)


def _as_bool(value: Any, default: bool = False) -> bool:
    if isinstance(value, bool):
        return value
    if value is None:
        return default
    if isinstance(value, (int, float)):
        return bool(value)
    text = str(value).strip().lower()
    if text in ("true", "1", "yes", "on"):
        return True
    if text in ("false", "0", "no", "off"):
        return False
    return default


def _setting_bool(name: str, default: bool = False) -> bool:
    raw = _fetch_plugin_setting(name)
    if raw is None:
        try:
            raw = stash.Setting(name, None)
        except Exception:
            raw = None
    if raw is None:
        return default
    return _as_bool(raw, default)


def _emit_progress(fraction: float) -> None:
    try:
        value = max(0.0, min(1.0, float(fraction)))
        sys.stderr.write(f"\x01p\x02{value}\n")
        sys.stderr.flush()
    except Exception:
        pass

def _fetch_llm_base_url_from_settings() -> Optional[str]:
    """
    Best-effort fetch of saved 'llmBaseUrl' from Stash via GraphQL configuration.
    """
    try:
        query = """
            query($ids: [ID!]) {
                configuration {
                    plugins(include: $ids)
                }
            }
        """
        variables = {"ids": ["llm_image_tag", "LLMImageTag"]}
        resp = stash._graphql(query, variables)  # type: ignore[attr-defined]
        if not isinstance(resp, dict):
            return None
        plugins_map = (((resp.get("data") or {}).get("configuration") or {}).get("plugins")) or {}
        if not isinstance(plugins_map, dict):
            return None
        for pid in variables["ids"]:
            settings_map = plugins_map.get(pid)
            if isinstance(settings_map, dict):
                v = settings_map.get("llmBaseUrl")
                if isinstance(v, str) and v.strip():
                    return v.strip()
        return None
    except Exception:
        return None


def _fetch_plugin_setting(name):
    try:
        query = """
            query($ids: [ID!]) {
                configuration {
                    plugins(include: $ids)
                }
            }
        """
        variables = {"ids": ["llm_image_tag", "LLMImageTag"]}
        resp = stash._graphql(query, variables)  # type: ignore[attr-defined]
        if not isinstance(resp, dict):
            return None
        plugins_map = (((resp.get("data") or {}).get("configuration") or {}).get("plugins")) or {}
        if not isinstance(plugins_map, dict):
            return None
        for pid in variables["ids"]:
            settings_map = plugins_map.get(pid)
            if isinstance(settings_map, dict):
                v = settings_map.get(name)
                if v is not None:
                    return str(v)
        return None
    except Exception:
        return None


def _resolve_base_url() -> str:
    """
    Resolve LLM base URL with robust precedence similar to whisper_transcribe:
      1) explicit args.llmBaseUrl
      2) UI setting via helper
      3) raw JSON payload in settings/pluginSettings
      4) GraphQL configuration fetch
      5) env LLM_BASE_URL
      6) built-in default
    """
    # 1 explicit arg
    try:
        arg_url = ((stash.JSON_INPUT or {}).get("args") or {}).get("llmBaseUrl") if isinstance(stash.JSON_INPUT, dict) else None
        if isinstance(arg_url, str) and arg_url.strip():
            return arg_url.strip().rstrip("/")
    except Exception:
        pass

    # 2 helper-provided UI setting
    try:
        ui_url = stash.Setting("llmBaseUrl", None)
        if isinstance(ui_url, str) and ui_url.strip():
            return ui_url.strip().rstrip("/")
    except Exception:
        pass

    # 3 direct read of raw JSON payload
    raw_url = None
    try:
        if isinstance(stash.JSON_INPUT, dict):
            settings_src = stash.JSON_INPUT.get("settings") or {}
            if isinstance(settings_src, dict):
                raw_url = settings_src.get("llmBaseUrl")
            elif isinstance(settings_src, list):
                for item in settings_src:
                    if isinstance(item, dict) and item.get("key") == "llmBaseUrl":
                        raw_url = item.get("value")
                        break
            if not raw_url:
                alt_src = stash.JSON_INPUT.get("pluginSettings") or {}
                if isinstance(alt_src, dict):
                    raw_url = alt_src.get("llmBaseUrl")
                elif isinstance(alt_src, list):
                    for item in alt_src:
                        if isinstance(item, dict) and item.get("key") == "llmBaseUrl":
                            raw_url = item.get("value")
                            break
        if isinstance(raw_url, str) and raw_url.strip():
            return raw_url.strip().rstrip("/")
    except Exception:
        pass

    # 4 GraphQL configuration fetch
    try:
        fetched = _fetch_llm_base_url_from_settings()
        if isinstance(fetched, str) and fetched.strip():
            return fetched.strip().rstrip("/")
    except Exception:
        pass

    # 5 environment variable
    env_url = os.getenv("LLM_BASE_URL")
    if isinstance(env_url, str) and env_url.strip():
        return env_url.strip().rstrip("/")

    # 6 default
    return DEFAULT_BASE_URL.rstrip("/")

def _env_or_setting(name: str, env: str, default: Any) -> Any:
    v = stash.Setting(name, None)
    if v is None:
        v = os.getenv(env, None)
    if v is None or (isinstance(v, str) and not v.strip()):
        return default
    return v

BASE_URL: str = _resolve_base_url()
MODEL: str = str(_env_or_setting("llmModel", "LLM_MODEL", DEFAULT_MODEL))
TEMP: float = float(_env_or_setting("llmTemp", "LLM_TEMP", DEFAULT_TEMP))
MAX_TOKENS: int = int(_env_or_setting("llmMaxTokens", "LLM_MAX_TOKENS", DEFAULT_MAX_TOKENS))
TIMEOUT: float = float(_env_or_setting("llmTimeout", "LLM_TIMEOUT", DEFAULT_TIMEOUT))
ENABLE_THINKING: bool = _env_or_setting("enableThinking", "LLM_ENABLE_THINKING", True)
if isinstance(ENABLE_THINKING, str):
    ENABLE_THINKING = ENABLE_THINKING.strip().lower() in ("true", "1", "yes", "on")
_ENABLE_THINKING_RAW = stash.Setting("enableThinking", None)

if ENABLE_THINKING:
    try:
        fetched = _fetch_plugin_setting("enableThinking")
        _ENABLE_THINKING_GQL = fetched
        if fetched is not None:
            fetched_str = str(fetched).strip().lower()
            if fetched_str in ("false", "0", "no", "off"):
                ENABLE_THINKING = False
    except Exception as e:
        _ENABLE_THINKING_GQL = f"ERROR:{e}"
else:
    _ENABLE_THINKING_GQL = "skipped"
API_KEY: str = os.getenv("LLM_API_KEY", "none")
PROMPT: str = os.getenv("LLM_TAG_PROMPT", PROMPT_DEFAULT)
INCLUDE_TAG_DESCRIPTIONS: bool = _env_or_setting("includeTagDescriptions", "LLM_INCLUDE_TAG_DESCRIPTIONS", True)
if isinstance(INCLUDE_TAG_DESCRIPTIONS, str):
    INCLUDE_TAG_DESCRIPTIONS = INCLUDE_TAG_DESCRIPTIONS.strip().lower() in ("true", "1", "yes", "on")

INCLUDE_TAG_IMAGES: bool = _env_or_setting("includeTagImages", "LLM_INCLUDE_TAG_IMAGES", False)
if isinstance(INCLUDE_TAG_IMAGES, str):
    INCLUDE_TAG_IMAGES = INCLUDE_TAG_IMAGES.strip().lower() in ("true", "1", "yes", "on")

MAX_TAG_IMAGES: int = int(_env_or_setting("maxTagImages", "LLM_MAX_TAG_IMAGES", 50))

SAVE_DEBUG_LOG: bool = _env_or_setting("saveDebugLog", "LLM_SAVE_DEBUG_LOG", False)
if isinstance(SAVE_DEBUG_LOG, str):
    SAVE_DEBUG_LOG = SAVE_DEBUG_LOG.strip().lower() in ("true", "1", "yes", "on")

if not SAVE_DEBUG_LOG:
    try:
        fetched = _fetch_plugin_setting("saveDebugLog")
        if fetched is not None:
            fetched_str = str(fetched).strip().lower()
            if fetched_str in ("true", "1", "yes", "on"):
                SAVE_DEBUG_LOG = True
    except Exception:
        pass

def _http_get(url: str, timeout: float = TIMEOUT) -> tuple[int, Dict[str, str], bytes]:
    req = urllib.request.Request(url, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read()
            headers = {k: v for k, v in resp.headers.items()}
            return (getattr(resp, "status", 200), headers, body)
    except urllib.error.HTTPError as e:
        return (e.code, {k: v for k, v in e.headers.items()} if e.headers else {}, e.read() if hasattr(e, "read") else b"")
    except Exception as e:
        raise RuntimeError(f"HTTP GET failed for {url}: {e}") from e

def _sanitize_payload_for_log(payload: Dict[str, Any]) -> Dict[str, Any]:
    import copy
    safe = copy.deepcopy(payload)
    for m in safe.get("messages", []):
        content = m.get("content")
        if isinstance(content, list):
            for part in content:
                if isinstance(part, dict) and part.get("type") == "image_url":
                    img = part.get("image_url", {})
                    url = img.get("url", "")
                    if url.startswith("data:"):
                        img["url"] = f"data:...;base64,<{len(url)} bytes>"
    return safe


def _save_debug_log(payload: Dict[str, Any]) -> None:
    if not SAVE_DEBUG_LOG:
        return
    try:
        results_dir = os.path.join(_plugin_dir(), "results")
        os.makedirs(results_dir, exist_ok=True)
        sanitized = _sanitize_payload_for_log(payload)
        path = os.path.join(results_dir, "debug_last_run.json")
        tmp_path = path + ".tmp"
        with open(tmp_path, "w", encoding="utf-8") as handle:
            json.dump(sanitized, handle, indent=2)
        os.replace(tmp_path, path)
    except Exception:
        pass


def _http_post_json(url: str, json_body: Dict[str, Any], headers: Optional[Dict[str, str]] = None, timeout: float = TIMEOUT) -> Dict[str, Any]:
    h = {"Content-Type": "application/json"}
    if headers:
        h.update(headers)
    data = json.dumps(json_body).encode("utf-8")
    try:
        stash.Error(f"[LLMImageTag] LLM Request Payload: {json.dumps(_sanitize_payload_for_log(json_body), indent=2)}")
    except Exception:
        pass
    req = urllib.request.Request(url, data=data, headers=h, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
            try:
                return json.loads(raw.decode("utf-8", errors="ignore"))
            except Exception as e:
                raise RuntimeError(f"Non-JSON response from {url}: {raw[:500]!r} ({e})") from e
    except urllib.error.HTTPError as e:
        detail = getattr(e, "read", lambda: b"")()
        raise RuntimeError(f"HTTP {e.code} {e.reason} from {url}: {detail[:500].decode('utf-8', errors='ignore')}") from e
    except Exception as e:
        raise RuntimeError(f"HTTP POST failed for {url}: {e}") from e

def _read_image_bytes(path_or_url: str) -> tuple[bytes, str]:
    if path_or_url.startswith("http://") or path_or_url.startswith("https://"):
        status, headers, body = _http_get(path_or_url, timeout=TIMEOUT)
        if status < 200 or status >= 300:
            raise RuntimeError(f"Failed to fetch image URL {path_or_url}: HTTP {status}")
        content_type = headers.get("Content-Type") or "application/octet-stream"
        data, mime = body, content_type
    else:
        mime = mimetypes.guess_type(os.path.basename(path_or_url))[0] or "image/jpeg"
        with open(path_or_url, "rb") as f:
            data = f.read()

    # Convert WebP images to PNG (or JPEG) in memory before base64 encoding
    if mime == "image/webp":
        try:
            img = Image.open(io.BytesIO(data))
            with io.BytesIO() as out:
                img.save(out, format="PNG")
                data = out.getvalue()
                mime = "image/png"
        except Exception as e:
            # Log but continue with original data if conversion fails
            stash.Error(f"Failed to convert WebP to PNG: {e}")

    return data, mime

def _message_content_to_str(msg: Any) -> str:
    if isinstance(msg, str):
        return msg
    if isinstance(msg, list):
        parts: list[str] = []
        for part in msg:
            if isinstance(part, str):
                parts.append(part)
                continue
            if isinstance(part, dict):
                txt = part.get("text") or part.get("content")
                if txt:
                    parts.append(str(txt))
        if parts:
            return "\n".join(parts)
    if msg is None:
        return ""
    try:
        return json.dumps(msg)
    except Exception:
        return str(msg)

def _server_base_url() -> str:
    sc = stash.JSON_INPUT.get("server_connection") or stash.JSON_INPUT.get("serverConnection") or {}
    if isinstance(sc, dict):
        scheme = sc.get("Scheme") or sc.get("scheme") or "http"
        host = sc.get("endpoint") or sc.get("Endpoint") or sc.get("host")
        if host:
            return f"{scheme}://{host}"
    return "http://localhost:9999"


def _fetch_tag_image_base64(image_path, tag_name):
    if not image_path:
        return None
    if "default=true" in image_path:
        return None

    base_url = _server_base_url()
    full_url = image_path if image_path.startswith("http") else base_url + image_path

    try:
        req = urllib.request.Request(full_url, method="GET")
        with urllib.request.urlopen(req, timeout=10) as resp:
            body = resp.read()
            content_type = resp.headers.get("Content-Type") or "image/png"
            b64 = base64.b64encode(body).decode("utf-8")
            stash.Log(f"[LLMImageTag] Fetched tag image for '{tag_name}' ({len(body)} bytes, {content_type})")
            return b64, content_type
    except Exception as e:
        stash.Error(f"[LLMImageTag] Failed to fetch image for tag '{tag_name}': {e}")
        return None


def _fetch_plugin_setting(name):
    try:
        query = """
            query($ids: [ID!]) {
                configuration {
                    plugins(include: $ids)
                }
            }
        """
        variables = {"ids": ["llm_image_tag", "LLMImageTag"]}
        resp = stash._graphql(query, variables)  # type: ignore[attr-defined]
        if not isinstance(resp, dict):
            return None
        plugins_map = (((resp.get("data") or {}).get("configuration") or {}).get("plugins")) or {}
        if not isinstance(plugins_map, dict):
            return None
        for pid in variables["ids"]:
            settings_map = plugins_map.get(pid)
            if isinstance(settings_map, dict):
                v = settings_map.get(name)
                if v is not None:
                    return str(v)
        return None
    except Exception:
        return None


def _resolve_use_tag_images() -> bool:
    use_images = INCLUDE_TAG_IMAGES or bool(_env_or_setting("includeTagImages", "LLM_INCLUDE_TAG_IMAGES", False))
    if isinstance(use_images, str):
        use_images = use_images.strip().lower() in ("true", "1", "yes", "on")
    if not use_images:
        gql_val = _fetch_plugin_setting("includeTagImages")
        if gql_val is not None:
            use_images = gql_val.strip().lower() in ("true", "1", "yes", "on")
            stash.Log(f"[LLMImageTag] includeTagImages from GraphQL: {gql_val!r} -> use_images={use_images}")
    return use_images


def _append_tag_images(content, existing_tags):
    content.append({"type": "text", "text": "Note: the images below show the tag's representative image. This does NOT guarantee that the tag's content appears in the image — use your own judgment based on the actual image."})
    tag_images_added = 0
    for tag in existing_tags:
        if MAX_TAG_IMAGES > 0 and tag_images_added >= MAX_TAG_IMAGES:
            break
        image_path = tag.get("image_path") or tag.get("imagePath")
        name = tag.get("name", "")
        result = _fetch_tag_image_base64(image_path, name)
        if result:
            b64_tag, mime_tag = result
            content.append({"type": "text", "text": f"Image for tag '{name}':"})
            content.append({"type": "image_url", "image_url": {"url": f"data:{mime_tag};base64,{b64_tag}"}})
            tag_images_added += 1
    if tag_images_added:
        stash.Log(f"[LLMImageTag] Added {tag_images_added} tag image(s) to prompt")
    else:
        stash.Log(f"[LLMImageTag] No custom tag images found to include")


def _call_llm_b64_image_nonstreaming(b64: str, mime: str, existing_tags: Optional[list[dict[str, str]]] = None) -> str:
    url = f"{BASE_URL}/chat/completions"
    headers = {"Authorization": f"Bearer {API_KEY}"} if API_KEY else {}
    messages: list[dict[str, Any]] = [{"role": "system", "content": PROMPT}]
    use_images = _resolve_use_tag_images()
    if existing_tags:
        intro, payload = _format_tags_for_prompt(existing_tags, INCLUDE_TAG_DESCRIPTIONS)
        tag_text = json.dumps(payload, ensure_ascii=False)
        content: list[dict[str, Any]] = [{"type": "text", "text": f"EXISTING TAGS (provided as input context, these are NOT your output):\n\n{intro}\n\n{tag_text}"}]
        if use_images:
            _append_tag_images(content, existing_tags)
        messages.append({"role": "user", "content": content})
    messages.append({"role": "user", "content": [{"type": "text", "text": "The following is the image to analyze:"}]})
    messages.append({"role": "user", "content": [{"type": "image_url", "image_url": {"url": f"data:{mime};base64,{b64}"}}]})

    # Log text-only parts
    try:
        log_lines: list[str] = []
        for m in messages:
            content = m.get("content")
            if isinstance(content, str):
                log_lines.append(f"{m.get('role')}: {content}")
            elif isinstance(content, list):
                for part in content:
                    if isinstance(part, dict) and part.get("type") == "text":
                        log_lines.append(f"{m.get('role')}: {part.get('text','')}")
        if log_lines:
            stash.Error("[LLMImageTag] Prompt (text only):\n" + "\n".join(log_lines))
    except Exception:
        pass

    payload = {"model": MODEL, "messages": messages, "temperature": TEMP, "max_tokens": MAX_TOKENS}
    if not ENABLE_THINKING:
        payload["enable_thinking"] = False
        payload["chat_template_kwargs"] = {"enable_thinking": False}
        payload["reasoning_control"] = True
        payload["reasoning_format"] = "auto"
    _save_debug_log(payload)
    data = _http_post_json(url, payload, headers=headers, timeout=TIMEOUT)
    try:
        msg = (data["choices"][0]["message"]) or {}
        content = _message_content_to_str(msg.get("content"))
        if not content:
            content = _message_content_to_str(msg)
        return content
    except Exception:
        raise RuntimeError(f"Unexpected LLM response: {data!r}")


def _write_stream_progress(image_id, request_id, reasoning, output, done, error=None):
    if not image_id or not request_id:
        return
    results_dir = os.path.join(_plugin_dir(), "results")
    os.makedirs(results_dir, exist_ok=True)
    safe_request_id = re.sub(r"[^A-Za-z0-9_-]", "_", str(request_id).strip())
    payload = {
        "image_id": int(image_id),
        "done": bool(done),
        "reasoning": str(reasoning) if reasoning else "",
        "output": str(output) if output else "",
        "error": str(error) if error else None,
    }
    tmp_path = os.path.join(results_dir, f"{image_id}_{safe_request_id}_stream.json.tmp")
    final_path = os.path.join(results_dir, f"{image_id}_{safe_request_id}_stream.json")
    with open(tmp_path, "w", encoding="utf-8") as handle:
        json.dump(payload, handle)
    os.replace(tmp_path, final_path)


def _call_llm_b64_image_streaming(b64, mime, existing_tags, request_id, image_id):
    url = f"{BASE_URL}/chat/completions"
    h = {"Content-Type": "application/json"}
    if API_KEY and API_KEY != "none":
        h["Authorization"] = f"Bearer {API_KEY}"

    messages: list[dict[str, Any]] = [{"role": "system", "content": PROMPT}]
    use_images = _resolve_use_tag_images()
    if existing_tags:
        intro, payload = _format_tags_for_prompt(existing_tags, INCLUDE_TAG_DESCRIPTIONS)
        tag_text = json.dumps(payload, ensure_ascii=False)
        content: list[dict[str, Any]] = [{"type": "text", "text": f"EXISTING TAGS (provided as input context, these are NOT your output):\n\n{intro}\n\n{tag_text}"}]
        if use_images:
            _append_tag_images(content, existing_tags)
        messages.append({"role": "user", "content": content})
    messages.append({"role": "user", "content": [{"type": "text", "text": "The following is the image to analyze:"}]})
    messages.append({"role": "user", "content": [{"type": "image_url", "image_url": {"url": f"data:{mime};base64,{b64}"}}]})

    payload = {"model": MODEL, "messages": messages, "temperature": TEMP, "max_tokens": MAX_TOKENS, "stream": True}
    if not ENABLE_THINKING:
        payload["enable_thinking"] = False
        payload["chat_template_kwargs"] = {"enable_thinking": False}
        payload["reasoning_control"] = True
        payload["reasoning_format"] = "auto"

    _save_debug_log(payload)

    try:
        log_lines: list[str] = []
        for m in messages:
            content = m.get("content")
            if isinstance(content, str):
                log_lines.append(f"{m.get('role')}: {content}")
            elif isinstance(content, list):
                for part in content:
                    if isinstance(part, dict) and part.get("type") == "text":
                        log_lines.append(f"{m.get('role')}: {part.get('text','')}")
        if log_lines:
            stash.Error("[LLMImageTag] Prompt (text only):\n" + "\n".join(log_lines))
    except Exception:
        pass

    try:
        stash.Error(f"[LLMImageTag] LLM Request Payload: {json.dumps(_sanitize_payload_for_log(payload), indent=2)}")
    except Exception:
        pass
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers=h, method="POST")

    reasoning_parts: list[str] = []
    output_parts: list[str] = []
    partial_line = ""

    _write_stream_progress(image_id, request_id, "", "", done=False)

    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            while True:
                byte = resp.read(1)
                if not byte:
                    break
                partial_line += byte.decode("utf-8", errors="replace")

                if not partial_line.endswith("\n"):
                    continue

                line = partial_line.strip()
                partial_line = ""
                if not line:
                    continue
                if not line.startswith("data: "):
                    continue
                data_str = line[len("data: "):]
                if data_str == "[DONE]":
                    break
                try:
                    event = json.loads(data_str)
                except json.JSONDecodeError:
                    continue
                choices = event.get("choices")
                if not choices or not isinstance(choices, list):
                    continue
                delta = (choices[0] or {}).get("delta", {})
                if not isinstance(delta, dict):
                    continue

                rc = delta.get("reasoning_content")
                c = delta.get("content")

                if isinstance(rc, str) and rc:
                    reasoning_parts.append(rc)
                if isinstance(c, str) and c:
                    output_parts.append(c)

                _write_stream_progress(
                    image_id, request_id,
                    "".join(reasoning_parts),
                    "".join(output_parts),
                    done=False,
                )
    except Exception as e:
        _write_stream_progress(
            image_id, request_id,
            "".join(reasoning_parts),
            "".join(output_parts),
            done=True, error=str(e),
        )
        raise

    reasoning_text = "".join(reasoning_parts)
    output_text = "".join(output_parts)

    if not output_text and not reasoning_text:
        raise RuntimeError("No content received from LLM stream")

    _write_stream_progress(image_id, request_id, reasoning_text, output_text, done=True)

    return reasoning_text, output_text


def _call_llm_b64_image(b64: str, mime: str, existing_tags: Optional[list[dict[str, str]]] = None, request_id: Optional[str] = None, image_id: Optional[int] = None) -> tuple[str, str]:
    if request_id and image_id:
        try:
            reasoning, content = _call_llm_b64_image_streaming(b64, mime, existing_tags, request_id, image_id)
            return reasoning, content
        except Exception as e:
            stash.Error(f"[LLMImageTag] Streaming failed ({e}), falling back to non-streaming")

    content = _call_llm_b64_image_nonstreaming(b64, mime, existing_tags)
    reasoning = _extract_reasoning_from_content(content)
    return reasoning, content


def _extract_reasoning_from_content(content: str) -> str:
    think_match = re.search(r"<think>(.*?)</think>", content, flags=re.DOTALL | re.IGNORECASE)
    if think_match:
        return think_match.group(1).strip()
    return ""



def _strip_think_blocks(text: str) -> str:
    return re.sub(r"<think>.*?</think>", "", text, flags=re.DOTALL | re.IGNORECASE)

def _parse_tags(text: str) -> List[str]:
    text = text.strip()
    tags: List[str] = []
    start = text.find("["); end = text.rfind("]")
    if start != -1 and end != -1 and end > start:
        maybe_json = text[start : end + 1]
        try:
            arr = json.loads(maybe_json)
            if isinstance(arr, list):
                tags = [str(x) for x in arr]
        except Exception:
            pass
    if not tags:
        sep = "," if "," in text else "\n"
        tags = [t.strip() for t in text.split(sep)]

    cleaned: List[str] = []
    for t in tags:
        t = t.strip().strip("#").strip().lower()
        t = "".join(ch for ch in t if (ch.isalnum() or ch in "- _"))
        if 1 <= len(t) <= 50:
            cleaned.append(t)
    seen = set()
    uniq: List[str] = []
    for t in cleaned:
        if t and t not in seen:
            seen.add(t)
            uniq.append(t)
    return uniq

def _fetch_tag_lookup() -> dict[str, Any]:
    prompt_entries: list[dict[str, str]] = []
    name_to_id: dict[str, str] = {}
    alias_to_id: dict[str, str] = {}
    try:
        query = """
            query($filter: FindFilterType) {
              findTags(filter: $filter) {
                tags { id name aliases description ignore_auto_tag image_path }
              }
            }
        """
        variables = {"filter": {"per_page": -1}}
        resp = stash._graphql(query, variables)  # type: ignore[attr-defined]
        entries: list[dict[str, str]] = []
        sample_real: list[str] = []
        sample_default: list[str] = []
        if isinstance(resp, dict):
            tags = (((resp.get("data") or {}).get("findTags") or {}).get("tags")) or []
            for t in tags or []:
                if not isinstance(t, dict):
                    continue
                if t.get("ignore_auto_tag"):
                    continue
                tag_id = t.get("id")
                if tag_id is None:
                    continue
                tag_id = str(tag_id)
                name = t.get("name")
                description = t.get("description") or ""
                image_path = t.get("image_path")
                if name:
                    lname = str(name).strip().lower()
                    if lname and lname not in name_to_id:
                        name_to_id[lname] = tag_id
                    entries.append({"name": str(name), "description": str(description), "image_path": image_path})
                    if image_path and isinstance(image_path, str):
                        if "default=true" in image_path:
                            if len(sample_default) < 3:
                                sample_default.append(f"{name}: {image_path[:100]}...")
                        else:
                            if len(sample_real) < 3:
                                sample_real.append(f"{name}: {image_path[:100]}...")
                for alias in t.get("aliases") or []:
                    lalias = str(alias).strip().lower()
                    if lalias and lalias not in alias_to_id:
                        alias_to_id[lalias] = tag_id
                    entries.append({"name": str(alias), "description": str(description), "image_path": image_path})
        seen = set()
        uniq: list[dict[str, str]] = []
        real_count = 0
        for entry in entries:
            name = entry["name"]
            if name not in seen:
                seen.add(name)
                uniq.append(entry)
                ip = entry.get("image_path")
                if ip and isinstance(ip, str) and "default=true" not in ip:
                    real_count += 1
        stash.Log(f"[LLMImageTag] Tags fetched: {len(uniq)} total, {real_count} with custom images")
        if sample_real:
            stash.Log(f"[LLMImageTag] Sample custom image tags: {sample_real}")
        if sample_default:
            stash.Log(f"[LLMImageTag] Sample default image tags: {sample_default}")
        prompt_entries = uniq
    except Exception as e:
        stash.Error(f"[LLMImageTag] Failed to fetch existing tags: {e}")
    return {
        "prompt": prompt_entries,
        "name_to_id": name_to_id,
        "alias_to_id": alias_to_id,
    }


def _existing_tags() -> list[dict[str, str]]:
    return _fetch_tag_lookup()["prompt"]

def _format_tags_for_prompt(tags: list[dict[str, str]], include_descriptions: bool) -> tuple[str, str]:
    if include_descriptions:
        intro = (
            "The following input is a JSON array of existing tags already in the database, each with a name "
            "and description. Use the descriptions to understand what each tag means. Choose from these tags "
            "where applicable, but you may suggest additional tags that are not in this list. "
            "Do not guess or infer hidden attributes."
        )
        payload = [{"name": entry["name"]} if not entry.get("description") else {"name": entry["name"], "description": entry["description"]} for entry in tags]
    else:
        intro = (
            "The following input is a JSON array of existing tags already in the database. "
            "Choose from these where applicable, but you may suggest additional tags that are not in this list. "
            "Do not guess or infer hidden attributes."
        )
        payload = [entry["name"] for entry in tags]
    return intro, payload

def _fetch_image_path(image_id: int) -> Optional[str]:
    try:
        query = """
            query($id: ID!) {
              findImage(id: $id) {
                paths { image }
                files { path }
              }
            }
        """
        resp = stash._graphql(query, {"id": str(image_id)})  # type: ignore[attr-defined]
        img = (resp or {}).get("data", {}).get("findImage") or {}
        path = None
        paths = img.get("paths") or {}
        if isinstance(paths, dict):
            path = paths.get("image")
        if not path:
            files = img.get("files") or []
            if isinstance(files, list) and files:
                path = (files[0] or {}).get("path")
        return path
    except Exception as e:
        stash.Error(f"[LLMImageTag] GraphQL path lookup failed for image {image_id}: {e}")
        return None

def _fetch_image_state(image_id: int) -> tuple[Optional[str], set[str]]:
    try:
        query = """
            query($id: ID!) {
              findImage(id: $id) {
                paths { image }
                files { path }
                tags { id }
              }
            }
        """
        resp = stash._graphql(query, {"id": str(image_id)})  # type: ignore[attr-defined]
        if not isinstance(resp, dict):
            return None, set()
        img = (resp.get("data") or {}).get("findImage")
        if not isinstance(img, dict):
            return None, set()
        path = None
        files = img.get("files") or []
        if isinstance(files, list) and files:
            first = files[0]
            if isinstance(first, dict) and first.get("path"):
                path = first["path"]
        if not path:
            paths = img.get("paths") or {}
            if isinstance(paths, dict):
                path = paths.get("image")
        tag_ids = set()
        for tag in img.get("tags") or []:
            if isinstance(tag, dict) and tag.get("id") is not None:
                tag_ids.add(str(tag["id"]))
        return path, tag_ids
    except Exception as e:
        stash.Error(f"[LLMImageTag] GraphQL state lookup failed for image {image_id}: {e}")
        return None, set()


def tags_from_image(path_or_url: str, request_id: Optional[str] = None, image_id: Optional[int] = None, existing_tags: Optional[list[dict[str, str]]] = None) -> tuple[List[str], str, str]:
    if existing_tags is not None:
        existing = existing_tags
    else:
        try:
            existing = _existing_tags()
        except Exception:
            existing = []
    try:
        data, mime = _read_image_bytes(path_or_url)
        b64 = base64.b64encode(data).decode("utf-8")
        reasoning, content = _call_llm_b64_image(b64, mime, existing_tags=existing, request_id=request_id, image_id=image_id)
        stash.Error(f"[LLMImageTag] LLM raw output: {content}")
        cleaned = _strip_think_blocks(content)
        tags = _parse_tags(cleaned)
        return tags, reasoning, content
    except Exception as e:
        tb = traceback.format_exc()
        stash.Error(f"[LLMImageTag] Tagging failed for {path_or_url}: {e}\n{tb}")
        return [], "", ""

def tag_image(image_id: int, request_id: Optional[str] = None) -> tuple[Optional[List[str]], str, str]:
    path = _fetch_image_path(image_id)
    if not path:
        stash.Error(f"[LLMImageTag] No image path found for id={image_id}")
        return None, "", ""
    tags, reasoning, output = tags_from_image(path, request_id=request_id, image_id=image_id)
    if not tags:
        stash.Error(f"[LLMImageTag] No tags returned for image {image_id}")
    else:
        stash.Error(f"[LLMImageTag] Suggested tags for image {image_id}: {tags}")

    return tags, reasoning, output

def _parse_id_list(value: Any) -> list[int]:
    if isinstance(value, (str, bytes)):
        raw = value.decode("utf-8", errors="ignore") if isinstance(value, bytes) else value
        parts: list[Any] = raw.split(",")
    elif isinstance(value, (list, tuple)):
        parts = list(value)
    elif value is None:
        parts = []
    else:
        parts = [value]
    result: list[int] = []
    seen: set[int] = set()
    for part in parts:
        if part is None or isinstance(part, bool):
            continue
        try:
            if isinstance(part, int):
                item_id = part
            elif isinstance(part, float):
                if not part.is_integer():
                    continue
                item_id = int(part)
            else:
                text = str(part).strip()
                if not text:
                    continue
                item_id = int(text)
        except (TypeError, ValueError):
            continue
        if item_id not in seen:
            seen.add(item_id)
            result.append(item_id)
    return result


def _arg_bool_or_setting(args: dict[str, Any], key: str, setting_name: str) -> bool:
    if key in args and args.get(key) is not None:
        return _as_bool(args.get(key), False)
    return _setting_bool(setting_name, False)


def _batch_status_paths(request_id: Optional[str]) -> tuple[str, str, Optional[str]]:
    results_dir = os.path.join(_plugin_dir(), "results")
    os.makedirs(results_dir, exist_ok=True)
    safe_request_id = None
    if isinstance(request_id, str) and request_id.strip():
        safe_request_id = re.sub(r"[^A-Za-z0-9_-]", "_", request_id.strip())
    suffix = safe_request_id or f"{int(time.time() * 1000)}"
    final_path = os.path.join(results_dir, f"batch_{suffix}.json")
    tmp_path = final_path + ".tmp"
    return final_path, tmp_path, safe_request_id


def _write_batch_status(final_path: str, tmp_path: str, payload: dict[str, Any]) -> None:
    try:
        with open(tmp_path, "w", encoding="utf-8") as handle:
            json.dump(payload, handle)
        os.replace(tmp_path, final_path)
    except Exception as e:
        stash.Error(f"[LLMImageTag] Failed to write batch status: {e}")


def _create_tag(name: str) -> Optional[str]:
    try:
        mutation = """
            mutation TagCreate($input: TagCreateInput!) {
              tagCreate(input: $input) { id name }
            }
        """
        resp = stash._graphql(mutation, {"input": {"name": name}})  # type: ignore[attr-defined]
        if not isinstance(resp, dict) or resp.get("errors"):
            return None
        created = (resp.get("data") or {}).get("tagCreate")
        if isinstance(created, dict) and created.get("id") is not None:
            return str(created["id"])
        return None
    except Exception as e:
        stash.Error(f"[LLMImageTag] Failed to create tag '{name}': {e}")
        return None


def _resolve_batch_tag_id(
    raw_name: Any,
    lookup: dict[str, Any],
    allow_create: bool,
    created_tags: list[str],
    lookup_refreshed: bool,
) -> tuple[Optional[str], bool]:
    name = str(raw_name or "").strip()
    if not name:
        return None, lookup_refreshed
    needle = name.lower()
    name_to_id = lookup.setdefault("name_to_id", {})
    alias_to_id = lookup.setdefault("alias_to_id", {})
    tag_id = name_to_id.get(needle) or alias_to_id.get(needle)
    if tag_id:
        return tag_id, lookup_refreshed
    if not allow_create:
        return None, lookup_refreshed
    created_id = _create_tag(name)
    if created_id:
        name_to_id[needle] = created_id
        if name not in created_tags:
            created_tags.append(name)
        return created_id, lookup_refreshed
    if not lookup_refreshed:
        refreshed = _fetch_tag_lookup()
        lookup["name_to_id"] = refreshed.get("name_to_id", {})
        lookup["alias_to_id"] = refreshed.get("alias_to_id", {})
        lookup["prompt"] = refreshed.get("prompt", [])
        lookup_refreshed = True
        tag_id = lookup["name_to_id"].get(needle) or lookup["alias_to_id"].get(needle)
        if tag_id:
            return tag_id, lookup_refreshed
    return None, lookup_refreshed


def _apply_image_tag_ids(image_id: int, existing_ids: set[str], new_ids: list[str]) -> bool:
    combined = sorted(existing_ids)
    for tag_id in new_ids:
        if tag_id not in existing_ids and tag_id not in combined:
            combined.append(tag_id)
    mutation = """
        mutation ImageUpdate($input: ImageUpdateInput!) {
          imageUpdate(input: $input) { id }
        }
    """
    try:
        resp = stash._graphql(mutation, {"input": {"id": str(image_id), "tag_ids": combined}})  # type: ignore[attr-defined]
        if not isinstance(resp, dict) or resp.get("errors"):
            return False
        return bool((resp.get("data") or {}).get("imageUpdate"))
    except Exception as e:
        stash.Error(f"[LLMImageTag] Failed to apply tags to image {image_id}: {e}")
        return False


def tag_image_batch_task() -> None:
    args = stash.JSON_INPUT.get("args", {}) if stash.JSON_INPUT else {}
    if not isinstance(args, dict):
        args = {}
    image_ids = _parse_id_list(args.get("image_ids"))
    request_id = args.get("request_id")
    allow_create = _arg_bool_or_setting(args, "allow_create_new", "batchAllowCreateNewTags")
    skip_tagged = _arg_bool_or_setting(args, "skip_tagged", "batchSkipAlreadyTagged")
    final_path, tmp_path, safe_request_id = _batch_status_paths(request_id)
    status: dict[str, Any] = {
        "request_id": safe_request_id,
        "total": len(image_ids),
        "done": 0,
        "applied": 0,
        "skipped": 0,
        "failed": 0,
        "created_tags": [],
        "errors": [],
        "current": None,
        "finished": False,
        "error": None,
    }
    _write_batch_status(final_path, tmp_path, status)
    _emit_progress(0.0)
    stash.Log(f"[LLMImageTag] Batch tag start: {len(image_ids)} image(s), allow_create={allow_create}, skip_tagged={skip_tagged}")

    if not image_ids:
        status["finished"] = True
        _write_batch_status(final_path, tmp_path, status)
        _emit_progress(1.0)
        return

    try:
        lookup = _fetch_tag_lookup()
    except Exception as e:
        lookup = {"prompt": [], "name_to_id": {}, "alias_to_id": {}}
        stash.Error(f"[LLMImageTag] Failed to load tag lookup for batch: {e}")
    lookup_refreshed = False
    created_tags: list[str] = status["created_tags"]
    errors: list[dict[str, Any]] = status["errors"]
    total = len(image_ids)

    for index, image_id in enumerate(image_ids):
        status["current"] = image_id
        _write_batch_status(final_path, tmp_path, status)
        try:
            image_path, existing_ids = _fetch_image_state(image_id)
            if not image_path:
                raise RuntimeError(f"No image path found for image {image_id}")
            is_url = image_path.startswith("http://") or image_path.startswith("https://")
            if not is_url and not os.path.isfile(image_path):
                raise RuntimeError(f"Image file does not exist: {image_path}")
            if skip_tagged and existing_ids:
                status["skipped"] += 1
            else:
                tags, reasoning, output = tags_from_image(
                    image_path,
                    request_id=None,
                    image_id=None,
                    existing_tags=lookup.get("prompt", []),
                )
                new_ids: list[str] = []
                for raw_tag in tags or []:
                    tag_id, lookup_refreshed = _resolve_batch_tag_id(
                        raw_tag, lookup, allow_create, created_tags, lookup_refreshed
                    )
                    if tag_id and tag_id not in existing_ids and tag_id not in new_ids:
                        new_ids.append(tag_id)
                if new_ids:
                    if not _apply_image_tag_ids(image_id, existing_ids, new_ids):
                        raise RuntimeError(f"imageUpdate failed for image {image_id}")
                    status["applied"] += 1
                else:
                    status["skipped"] += 1
        except Exception as e:
            status["failed"] += 1
            errors.append({"id": image_id, "error": str(e)})
            stash.Error(f"[LLMImageTag] Batch image {image_id} failed: {e}")
        status["done"] = index + 1
        status["current"] = None
        _write_batch_status(final_path, tmp_path, status)
        _emit_progress((index + 1) / total if total else 1.0)

    status["finished"] = True
    _write_batch_status(final_path, tmp_path, status)
    stash.Log(
        f"[LLMImageTag] Batch tag complete: total={total} applied={status['applied']} "
        f"skipped={status['skipped']} failed={status['failed']} created={len(created_tags)}"
    )


def tag_image_task() -> None:
    try:
        image_id = stash.JSON_INPUT.get("args", {}).get("image_id") if stash.JSON_INPUT else None
        request_id = stash.JSON_INPUT.get("args", {}).get("request_id") if stash.JSON_INPUT else None
        if image_id is None:
            stash.Error("[LLMImageTag] No image_id supplied to tag_image_task")
            return
        image_id = int(image_id)
        # Create the stream file up front so UI polling gets a 200 instead of
        # a 404 while the image is loaded and the LLM request is prepared.
        _write_stream_progress(image_id, request_id, "", "", done=False)
        tags, reasoning, output = tag_image(image_id, request_id=request_id)
        error = None
        if tags is None:
            error = "No image path found."
            tags = []
        _write_result(image_id, tags, error=error, request_id=request_id, reasoning=reasoning, output=output)
    except Exception as e:
        tb = traceback.format_exc()
        stash.Error(f"[LLMImageTag] Exception in tag_image_task: {e}\nTraceBack={tb}")
        try:
            image_id = stash.JSON_INPUT.get("args", {}).get("image_id") if stash.JSON_INPUT else None
            if image_id is not None:
                request_id = stash.JSON_INPUT.get("args", {}).get("request_id") if stash.JSON_INPUT else None
                _write_result(int(image_id), [], error=str(e), request_id=request_id, reasoning="", output="")
        except Exception:
            pass

def _plugin_dir() -> str:
    sc = stash.JSON_INPUT.get("server_connection") or stash.JSON_INPUT.get("serverConnection") or {}
    if isinstance(sc, dict):
        for key in ("plugin_dir", "PluginDir", "pluginDir"):
            val = sc.get(key)
            if isinstance(val, str) and val:
                return val
    return os.path.dirname(os.path.abspath(__file__))

def _write_result(image_id: int, tags: List[str], error: Optional[str] = None, request_id: Optional[str] = None, reasoning: str = "", output: str = "") -> None:
    results_dir = os.path.join(_plugin_dir(), "results")
    os.makedirs(results_dir, exist_ok=True)
    safe_request_id = None
    if isinstance(request_id, str) and request_id.strip():
        safe_request_id = re.sub(r"[^A-Za-z0-9_-]", "_", request_id.strip())
    payload = {
        "image_id": image_id,
        "tags": tags,
        "error": error,
        "request_id": safe_request_id,
        "reasoning": reasoning,
        "output": output,
    }
    suffix = f"_{safe_request_id}" if safe_request_id else ""
    tmp_path = os.path.join(results_dir, f"{image_id}{suffix}.json.tmp")
    final_path = os.path.join(results_dir, f"{image_id}{suffix}.json")
    with open(tmp_path, "w", encoding="utf-8") as handle:
        json.dump(payload, handle)
    os.replace(tmp_path, final_path)
    if safe_request_id:
        stream_path = os.path.join(results_dir, f"{image_id}_{safe_request_id}_stream.json")
        try:
            os.remove(stream_path)
        except OSError:
            pass


def _cleanup_old_results(max_age_seconds: int = 3600) -> None:
    results_dir = os.path.join(_plugin_dir(), "results")
    if not os.path.isdir(results_dir):
        return
    now = time.time()
    count = 0
    for fname in os.listdir(results_dir):
        if not fname.endswith(".json"):
            continue
        fpath = os.path.join(results_dir, fname)
        try:
            if now - os.path.getmtime(fpath) > max_age_seconds:
                os.remove(fpath)
                count += 1
        except OSError:
            pass
    if count:
        stash.Log(f"[LLMImageTag] Cleaned up {count} old result file(s)")


# -------------
# Entry point
# -------------
try:
    _cleanup_old_results()
    if stash.Setting("zzdebugTracing", False):
        stash.Error(f"[LLMImageTag] Using BASE_URL={BASE_URL!r} model={MODEL!r} temp={TEMP} max_tokens={MAX_TOKENS} timeout={TIMEOUT}")
    stash.Error(f"[LLMImageTag] ENABLE_THINKING raw={_ENABLE_THINKING_RAW!r} gql={_ENABLE_THINKING_GQL!r} resolved={ENABLE_THINKING!r} env={os.getenv('LLM_ENABLE_THINKING')!r}")
    if not ENABLE_THINKING:
        stash.Error(f"[LLMImageTag] Thinking DISABLED: will add chat_template_kwargs, reasoning_control, reasoning_format to all LLM requests")
    if stash.PLUGIN_TASK_NAME == "tag_image_batch":
        stash.Error(f"PLUGIN_TASK_NAME={stash.PLUGIN_TASK_NAME}")
        tag_image_batch_task()
    elif stash.JSON_INPUT and (stash.JSON_INPUT.get("args", {}).get("mode") == "tag_image_batch"):
        stash.Error("Dispatch via args.mode=tag_image_batch")
        tag_image_batch_task()
    elif stash.PLUGIN_TASK_NAME == "tag_image_task":
        stash.Error(f"PLUGIN_TASK_NAME={stash.PLUGIN_TASK_NAME}")
        tag_image_task()
    elif stash.JSON_INPUT and (stash.JSON_INPUT.get("args", {}).get("mode") == "tag_image_task"):
        stash.Error("Dispatch via args.mode=tag_image_task")
        tag_image_task()
    else:
        stash.Error(f"[LLMImageTag] No task specified (PLUGIN_TASK_NAME={stash.PLUGIN_TASK_NAME}). Nothing to do.")
except Exception as e:
    tb = traceback.format_exc()
    stash.Error(f"[LLMImageTag] Exception while running plugin: {e}\nTraceBack={tb}")

# Ensure valid JSON on stdout for raw interface
try:
    print("null")
except Exception:
    pass
