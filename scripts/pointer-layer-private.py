"""Visual-only Z-order probe for a native pointer cue. Run through run-pointer-isolated.py layer."""
import ctypes as C
from ctypes import wintypes as W
import hashlib
import json
import os
from pathlib import Path
import queue
import shutil
import tempfile
import subprocess
import threading
import time


def run(root, assert_private, start_helper):
    # The caller attests this non-input desktop and its kill-on-close job, and rechecks before exit.
    assert_private()
    k, u = C.WinDLL('kernel32'), C.WinDLL('user32')

    def bind(dll, name, result, *types):
        f = getattr(dll, name)
        f.restype, f.argtypes = result, types
        return f

    h, p, i, b, t = W.HWND, C.c_void_p, W.INT, W.BOOL, W.DWORD
    new = bind(u, 'CreateWindowExW', h, t, W.LPCWSTR, W.LPCWSTR, t, i, i, i, i, h, p, p, p)
    destroy = bind(u, 'DestroyWindow', b, h)
    show = bind(u, 'ShowWindow', b, h, i)
    pos = bind(u, 'SetWindowPos', b, h, h, i, i, i, i, t)
    focus = bind(u, 'GetFocus', h)
    setfocus = bind(u, 'SetFocus', h, h)
    active = bind(u, 'GetActiveWindow', h)
    setactive = bind(u, 'SetActiveWindow', h, h)
    foreground = bind(u, 'GetForegroundWindow', h)
    visible = bind(u, 'IsWindowVisible', b, h)
    iconic = bind(u, 'IsIconic', b, h)
    rect = bind(u, 'GetWindowRect', b, h, C.POINTER(W.RECT))
    getstyle = bind(u, 'GetWindowLongW', W.LONG, h, i)
    pid_for = bind(u, 'GetWindowThreadProcessId', t, h, C.POINTER(t))
    caption = bind(u, 'GetWindowTextW', i, h, W.LPWSTR, i)
    classname = bind(u, 'GetClassNameW', i, h, W.LPWSTR, i)
    pop = bind(u, 'PeekMessageW', b, C.POINTER(W.MSG), h, t, t, t)
    dispatch = bind(u, 'DispatchMessageW', C.c_ssize_t, C.POINTER(W.MSG))
    cbtype = C.WINFUNCTYPE(b, h, W.LPARAM)
    enum = bind(u, 'EnumWindows', b, cbtype, W.LPARAM)
    try:
        u.SetProcessDpiAwarenessContext(C.c_void_p(-4))
    except AttributeError:
        u.SetProcessDPIAware()

    def pump():
        msg = W.MSG()
        while pop(C.byref(msg), None, 0, 0, 1):
            dispatch(C.byref(msg))

    def order():
        windows = []
        @cbtype
        def collect(handle, _):
            windows.append(handle)
            return True
        assert enum(collect, 0)
        return windows

    def pid(handle):
        out = t()
        pid_for(handle, C.byref(out))
        return out.value

    def bounds(handle):
        r = W.RECT()
        assert rect(handle, C.byref(r))
        return (r.left, r.top, r.right, r.bottom)

    def until(label, test):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            pump()
            if test():
                print("PASS:", label, flush=True)
                return
            time.sleep(.015)
        raise AssertionError(label)

    # Both STATICs are created on this isolated thread and are the only windows the fixture mutates.
    style = 0x80000000  # WS_POPUP; initially hidden
    target = new(0, 'STATIC', 'Layer QA target', style, 80, 80, 280, 210, None, None, None, None)
    cover = new(0, 'STATIC', 'Layer QA cover', style, 90, 90, 240, 170, None, None, None, None)
    assert target and cover and pid(target) == os.getpid() and pid(cover) == os.getpid()
    exe = root / 'worker' / 'bin' / 'pointerhost.exe'
    child = peer = None
    asar = os.environ.get("DSH_UIA_QA_ASAR")
    border_exe = None
    if asar:
        bundle = Path(asar).resolve(strict=True)
        assert bundle.name.lower()=="app.asar" and bundle.is_file(), "expected installed rc.4 app.asar"
        border_exe = (bundle.with_name("app.asar.unpacked")/"dsh"/"node_modules"/"@deepseek-ai"/
                      "dsh-cua-animations"/"native"/"bin"/"win32-x64"/"dsh-cua-animator.exe").resolve(strict=True)
    try:
        print("Helper SHA256:", hashlib.sha256(exe.read_bytes()).hexdigest(), flush=True)
        show(target, 4)
        show(cover, 4)
        # Establish keyboard focus in our own thread only. No attempt to set the system foreground.
        setactive(cover)
        setfocus(cover)
        assert pos(cover, None, 0, 0, 0, 0, 0x0013)
        pump()
        assert active() == cover and focus() == cover, "test cover must have focus"
        assert_private()
        # Match installed helper staging: use the private harness temp root and verify exact bytes.
        tmp_root = Path(tempfile.gettempdir()).resolve()
        assert tmp_root.name.startswith("yuping-isolated-pointer-")
        staged = tmp_root / "pointerhost-layer-qa.exe"
        shutil.copyfile(exe, staged)
        assert staged.read_bytes() == exe.read_bytes()
        child = start_helper(staged, ["--visual-border-exe", str(border_exe)] if border_exe else [])
        out = queue.Queue()
        def read():
            for s in child.stdout:
                out.put(s)
        threading.Thread(target=read, daemon=True).start()
        seq = 0
        def call(op, **args):
            nonlocal seq
            assert op in {'hello', 'overlay.cue', 'overlay.clear', 'overlay.settle', 'overlay.reserve', 'pointer.create', 'pointer.close', 'shutdown'}
            seq += 1
            child.stdin.write(json.dumps(dict(id=seq, op=op, **args)) + '\n')
            child.stdin.flush()
            deadline = time.monotonic()+(25 if op=="hello" else 8)
            while time.monotonic() < deadline:
                pump()
                try: line=out.get(timeout=.01)
                except queue.Empty:
                    if child.poll() is not None: raise AssertionError("Helper exited before "+op+"; code="+str(child.returncode))
                    continue
                reply = json.loads(line)
                assert reply.get("id") == seq and reply.get("ok"), (op,reply)
                return reply
            raise AssertionError("No visual helper reply for "+op+"; status="+str(child.poll()))

        assert call("hello", protocol=1, warmOverlay=True)["pid"] == child.pid
        def layers():
            found = []
            for hwnd in order():
                if pid(hwnd) != child.pid: continue
                c = C.create_unicode_buffer(256)
                s = C.create_unicode_buffer(256)
                classname(hwnd,c,len(c)); caption(hwnd,s,len(s))
                if 'DSHPointerOverlay' in c.value or s.value == 'DSHPointerOverlay': found.append(hwnd)
            return found
        def relation(*ordered):
            allh = order()
            return all(hh in allh for hh in ordered) and all(allh.index(a)<allh.index(v) for a,v in zip(ordered,ordered[1:]))
        def cue():
            call("overlay.cue", slot="ui-layer-qa", hwnd=str(target), colorIndex=2,
                 x=35, y=35, gesture={"kind":"move"})
        until("setup: covering window above target", lambda: relation(cover,target))
        until("warmup creates only a hidden surface", lambda: len(layers()) == 1 and not visible(layers()[0]))
        call("overlay.reserve", enabled=True)
        call("overlay.reserve", enabled=False)
        until("unused reservation released at turn end", lambda: not layers())
        call("overlay.reserve", enabled=True)
        until("later turn can prepare again", lambda: len(layers()) == 1 and not visible(layers()[0]))
        prepared = layers()[0]
        end = time.monotonic() + 10.5
        while time.monotonic() < end:
            pump()
            assert layers() == [prepared] and not visible(prepared)
            time.sleep(.05)
        assert active()==cover and focus()==cover
        cue()
        until("one native cue window on isolated desktop", lambda: len(layers()) == 1)
        layer = layers()[0]
        assert layer == prepared, 'first cue must reuse the hidden surface'
        until("first cue visible before the long pause", lambda: visible(layer))
        call("overlay.settle", slot="ui-layer-qa")
        start = time.monotonic()
        while time.monotonic() - start < 31.5:
            pump()
            if time.monotonic() - start < 29:
                assert visible(layer), "premature disappearance"
            time.sleep(.05)
        until("dwell and fade replace the old surface with one hidden spare",
              lambda: len(layers()) == 1 and layer not in layers() and not visible(layers()[0]))
        spare = layers()[0]
        left, top, right, bottom = bounds(spare)
        assert right - left == bottom - top == 1
        def cpu_ms():
            fields = [C.c_uint64() for _ in range(4)]
            assert C.windll.kernel32.GetProcessTimes(W.HANDLE(child.info.process), *[C.byref(v) for v in fields])
            return (fields[2].value + fields[3].value) / 10000
        cpu = cpu_ms()
        end = time.monotonic() + 4
        while time.monotonic() < end:
            pump()
            assert layers() == [spare] and not visible(spare)
            time.sleep(.05)
        print("Idle after fade, process CPU over 4 s (ms):", cpu_ms() - cpu, flush=True)
        cue()
        until("second cue reuses the spare after 35 s", lambda: layers() == [spare] and visible(spare))
        layer = spare
        call("overlay.reserve", enabled=False)
        ex = getstyle(layer,-20)
        assert ex & 0x80000 and ex & 0x08000000 and ex & 0x20, "layered, non-activating, mouse-transparent"
        until("covered target: cover > visible overlay > target", lambda: visible(layer) and relation(cover,layer,target))
        assert not (getstyle(layer,-20) & 8), "non-topmost target must not create a desktop-topmost overlay"
        assert focus()==cover and active()==cover and foreground() != layer, "first cue took focus"
        # Move/resize background target without changing z-order. The cover still overlaps the cue.
        assert pos(target,None,85,85,300,230,0x14)
        until("background move/resize respects cover and tracks target geometry",
              lambda: bounds(target)==bounds(layer) and relation(cover,layer,target))
        # Reorder only our synthetic cover; positive assertion forbids 'fix' by hiding the indicator.
        assert pos(cover,1,0,0,0,0,0x13)
        until("uncovered: visible overlay above target, cover below", lambda: visible(layer) and relation(layer,target,cover))
        assert pos(cover,None,0,0,0,0,0x13)
        until("re-cover: unrelated window above both", lambda: relation(cover,layer,target))
        assert focus()==cover and active()==cover and foreground() != layer, "layout change took focus"
        show(target,7)  # SW_SHOWMINNOACTIVE
        until("minimized target hides its overlay", lambda: iconic(target) and not visible(layer))
        show(target,4)  # SW_SHOWNOACTIVATE
        assert pos(cover,None,0,0,0,0,0x13)
        until("restored target under cover with matching visible cue", lambda: not iconic(target) and visible(layer)
              and relation(cover,layer,target) and bounds(target)==bounds(layer))
        assert focus()==cover and active()==cover and foreground() != layer, "restored cue took focus"
        # Exercise band changes without touching any unrelated window or activating the target.
        assert pos(target,-1,0,0,0,0,0x13)
        assert pos(cover,-1,0,0,0,0,0x13)
        until("topmost target: overlay still under preceding topmost cover",
              lambda: visible(layer) and relation(cover,layer,target) and bool(getstyle(layer,-20)&8))
        assert pos(target,-2,0,0,0,0,0x13)
        assert pos(cover,-2,0,0,0,0,0x13)
        until("normal band restored below cover", lambda: visible(layer) and relation(cover,layer,target)
              and not (getstyle(layer,-20)&8))
        if border_exe is not None:
            # Official border support is opt-in via the release harness's installed rc.4 bundle.
            # Only the visual settle instruction is used, against this process's own inert target.
            peer = start_helper(border_exe)
            peer.stdin.write(json.dumps({'id':1,'method':'settle','owner':'private-layer-test','window':str(target)})+'\n')
            peer.stdin.flush()
            def border():
                for item in order():
                    if pid(item) != peer.pid or not visible(item): continue
                    name=C.create_unicode_buffer(256)
                    caption(item,name,len(name))
                    if name.value == 'DSH window border': return item
                return None
            until("official border exists on isolated desktop",lambda: bool(border()))
            other = border()
            def stable_order():
                end=time.monotonic()+.55
                while time.monotonic()<end:
                    pump()
                    if not visible(other) or not relation(cover,layer,other,target): return False
                    time.sleep(.01)
                return True
            until("visible official border and pointer remain stably below the cover",stable_order)
            assert active()==cover and focus()==cover, "official border disturbed cover focus"

        call("overlay.clear",slot="ui-layer-qa",graceful=False)
        until("cleared cue HWND removed", lambda: not layers())
        for animated in (False, True):
            def click_end(i):
                call("overlay.cue", slot="burst", hwnd=str(target), colorIndex=2,
                     x=40+i*2, y=50, animate=animated, gesture={"kind":"click","holdMs":0})
                call("overlay.clear",slot="burst",graceful=True)
            click_end(0)
            until("first click survives immediate turn end", lambda: len(layers())==1 and visible(layers()[0]))
            layer = layers()[0]
            for i in range(1, 21):
                pump()
                assert layers()==[layer] and visible(layer), "overlay replaced during burst"
                click_end(i)
                time.sleep(.012)
            call("overlay.cue", slot="burst", hwnd=str(target), colorIndex=2,
                 x=41, y=52, space="client", animate=animated, gesture={"kind":"move"})
            call("overlay.clear",slot="burst",graceful=True)
            end=time.monotonic()+.30
            while time.monotonic()<end:
                pump()
                assert layers()==[layer] and visible(layer), "last click ended too early"
                time.sleep(.008)
            until("graceful end releases overlay", lambda: not layers())
            print("PASS stable native HWND, first click + 20 rapid clicks, motion", animated)
        # Bound pointers outlive turns. They share a single hidden spare, never one per binding.
        for pointer, hwnd in (("a", target), ("b", cover)):
            call("pointer.create", pointerId=pointer, hwnd=str(hwnd), colorIndex=1)
        call("overlay.reserve", enabled=False)
        until("two live bindings share one hidden spare", lambda: len(layers()) == 1 and not visible(layers()[0]))
        bound_spare = layers()[0]
        call("pointer.close", pointerId="a")
        assert layers() == [bound_spare] and not visible(bound_spare)
        call("pointer.close", pointerId="b")
        until("last binding releases its unused spare", lambda: not layers())
        call("shutdown")
        assert child.wait(timeout=5)==0
        assert active()==cover and focus()==cover and foreground()!=layer
        assert_private()
        print("Visual layer probe passed. Synthetic cover retained active window and keyboard focus; "
              "no input dispatched, no input-desktop switch.",flush=True)
    finally:
        for proc in (peer, child):
            if not proc: continue
            proc.stdin.close()
            if proc.poll() is None:
                try: proc.wait(timeout=2)
                except subprocess.TimeoutExpired: proc.kill(); proc.wait(timeout=2)
            proc.stdout.close()
            proc.close_handles()
        destroy(cover); destroy(target)
