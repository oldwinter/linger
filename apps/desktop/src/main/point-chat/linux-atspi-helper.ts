export const LINUX_ATSPI_PYTHON_SCRIPT = String.raw`
import json, sys, time
try:
    import pyatspi
except Exception:
    sys.exit(1)

cache = {}
order = []
seq = 0

def is_secure(acc):
    try:
        role = (acc.getRoleName() or "").lower()
    except Exception:
        return True
    return role in ("password text", "password") or "password" in role

def get_bounds(acc):
    try:
        c = acc.queryComponent()
        ext = c.getExtents(pyatspi.DESKTOP_COORDS)
        return {"x": float(ext.x), "y": float(ext.y), "width": float(ext.width), "height": float(ext.height)}
    except Exception:
        return {"x": 0.0, "y": 0.0, "width": 0.0, "height": 0.0}

def get_text(acc, limit):
    try:
        t = acc.queryText()
        s = t.getText(0, min(t.characterCount, limit + 1)) or ""
        return (s[:limit], len(s) > limit)
    except Exception:
        return ("", False)

def get_selected(acc, limit):
    try:
        t = acc.queryText()
        if t.getNSelections() > 0:
            a, b = t.getSelection(0)
            s = t.getText(a, min(b, a + limit + 1)) or ""
            return (s[:limit], len(s) > limit)
    except Exception:
        pass
    return ("", False)

def find_at(x, y, exclude_pids):
    desktop = pyatspi.Registry.getDesktop(0)
    for app in desktop:
        if app is None:
            continue
        try:
            pid = app.get_process_id()
            if pid in exclude_pids:
                continue
        except Exception:
            pid = 0
        for frame in app:
            if frame is None:
                continue
            try:
                st = frame.getState()
                if not (st.contains(pyatspi.STATE_SHOWING) and st.contains(pyatspi.STATE_VISIBLE)):
                    continue
                hit = frame.queryComponent().getAccessibleAtPoint(int(x), int(y), pyatspi.DESKTOP_COORDS)
                if hit is None:
                    continue
                cur = hit
                for _ in range(16):
                    nxt = None
                    try:
                        nxt = cur.queryComponent().getAccessibleAtPoint(int(x), int(y), pyatspi.DESKTOP_COORDS)
                    except Exception:
                        nxt = None
                    if nxt is None or nxt == cur:
                        break
                    cur = nxt
                chain = []
                node = cur
                while node is not None and len(chain) < 16:
                    chain.append(node)
                    if node == frame:
                        break
                    node = node.parent
                return (app, frame, pid, chain)
            except Exception:
                continue
    return None

def store_entry(app, frame, pid, chain):
    global seq
    seq += 1
    tok = f"pt_{seq}"
    entry = {"token": tok, "app": app, "frame": frame, "pid": pid, "chain": chain, "depth": 0}
    cache[tok] = entry
    order.append(tok)
    while len(order) > 8:
        cache.pop(order.pop(0), None)
    return entry

def lookup_entry(tok):
    e = cache.get(tok)
    if e is not None:
        order.remove(tok)
        order.append(tok)
    return e

def chain_secure(chain):
    return any(is_secure(n) for n in chain)

def hover_payload(rid, e):
    idx = max(0, min(len(e["chain"]) - 1, e["depth"]))
    el = e["chain"][idx]
    sec = chain_secure(e["chain"])
    val = "" if sec else get_text(el, 240)[0]
    return {
        "id": rid, "ok": True, "found": True, "kind": "ax_element", "token": e["token"],
        "pid": e["pid"], "app_name": getattr(e["app"], "name", "") or "",
        "window_title": getattr(e["frame"], "name", "") or "",
        "role": el.getRoleName() or "", "title": getattr(el, "name", "") or "",
        "description": getattr(el, "description", "") or "", "value_preview": val,
        "is_secure": sec, "bounds": get_bounds(el), "depth_index": idx,
        "max_depth_index": max(0, len(e["chain"]) - 1),
    }

sys.stdout.write(json.dumps({"ready": "linger-cg-query-v1"}) + "\n")
sys.stdout.flush()

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        req = json.loads(line)
        rid = req.get("id")
        op = req.get("op", "")
        ex = set(req.get("exclude_pids") or [])
        if op == "point_element_at":
            hit = find_at(req.get("x", 0), req.get("y", 0), ex)
            if hit is None:
                out = {"id": rid, "ok": True, "found": False}
            else:
                out = hover_payload(rid, store_entry(*hit))
        elif op == "point_list_windows":
            # AT-SPI cannot enumerate non-accessible X11/Wayland windows; report
            # complete=False so desktop-crop fallback fails closed safely.
            out = {"id": rid, "ok": True, "complete": False, "windows": []}
        elif op == "point_adjust_depth":
            e = lookup_entry(req.get("token", ""))
            if e is None:
                out = {"id": rid, "ok": True, "found": False}
            else:
                e["depth"] = max(0, min(len(e["chain"]) - 1, e["depth"] + int(req.get("delta", 0))))
                out = hover_payload(rid, e)
        elif op == "point_extract_context":
            deadline = time.monotonic() + 0.18
            max_chars = max(64, min(32000, int(req.get("max_chars") or 3200)))
            max_sibs = max(0, min(64, int(req.get("max_siblings") if req.get("max_siblings") is not None else 12)))
            e = lookup_entry(req.get("token") or "")
            if e is None:
                hit = find_at(req.get("x", 0), req.get("y", 0), ex)
                e = store_entry(*hit) if hit is not None else None
            if e is None:
                out = {"id": rid, "ok": True, "found": False}
            else:
                idx = max(0, min(len(e["chain"]) - 1, e["depth"]))
                el = e["chain"][idx]
                sec = chain_secure(e["chain"])
                val, vt = ("", False) if sec else get_text(el, max_chars)
                sel, st = ("", False) if sec else get_selected(el, max_chars)
                trunc = vt or st
                surrounding = []
                rem = max(0, max_chars - len(val))
                if not sec and max_sibs > 0:
                    containers = []
                    if idx + 1 < len(e["chain"]):
                        containers.append((e["chain"][idx + 1], None))
                    if idx + 2 < len(e["chain"]):
                        containers.append((e["chain"][idx + 2], e["chain"][idx + 1]))
                    for cont, skip_node in containers:
                        if time.monotonic() >= deadline:
                            trunc = True
                            break
                        for child in cont:
                            if time.monotonic() >= deadline:
                                trunc = True
                                break
                            if child is None or child == el or (skip_node is not None and child == skip_node):
                                continue
                            if is_secure(child):
                                continue
                            if len(surrounding) >= max_sibs or rem <= 0:
                                trunc = True
                                break
                            cap = min(320, rem)
                            cval, ct = get_text(child, cap)
                            cname = (getattr(child, "name", "") or "").strip()
                            txt = (cname if cname else cval.strip())[:cap]
                            if txt:
                                if ct or len(cname) > cap:
                                    trunc = True
                                surrounding.append({"role": child.getRoleName() or "", "text": txt})
                                rem = max(0, rem - len(txt))
                out = {
                    "id": rid, "ok": True, "found": True, "kind": "ax_element", "pid": e["pid"],
                    "app_name": getattr(e["app"], "name", "") or "",
                    "window_title": getattr(e["frame"], "name", "") or "",
                    "browser_url": "", "role": el.getRoleName() or "", "subrole": "",
                    "role_description": "", "title": getattr(el, "name", "") or "",
                    "description": getattr(el, "description", "") or "", "value": val,
                    "selected_text": sel, "is_secure": sec, "bounds": get_bounds(el),
                    "surrounding": surrounding, "truncated": trunc,
                }
        else:
            out = {"id": rid, "ok": False, "error": "unsupported_op"}
        sys.stdout.write(json.dumps(out) + "\n")
        sys.stdout.flush()
    except Exception:
        sys.stdout.write(json.dumps({"id": None, "ok": True, "found": False}) + "\n")
        sys.stdout.flush()
`;
