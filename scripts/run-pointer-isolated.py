#!/usr/bin/env python3
"""Pointer and window-capture tests always run on a new, never-activated desktop.
Only explicit scene-seat runs the focus fixture on the interactive Default desktop.
Requires caller authorization to create an isolated desktop. No system mouse/keyboard steps run.
"""
import ctypes as C
from ctypes import wintypes as W
import msvcrt
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import uuid

if os.name != "nt":
    raise SystemExit("Windows isolated desktop only")
K = C.WinDLL("kernel32", use_last_error=True)
U = C.WinDLL("user32", use_last_error=True)
ROOT = Path(__file__).resolve().parent.parent
TESTS = {"scene-seat": "scene-private-focus-rc4.test.mjs", "host": "pointer-host.test.mjs", "e2e": "pointer-e2e.test.mjs", "layer": "pointer-layer-private.py", "scene": "scene-private-focus-rc4.test.mjs", "wait-region": "wait-region-private.test.mjs"}


def bind(lib, name, args, result):
    call = getattr(lib, name)
    call.argtypes, call.restype = args, result
    return call


def require(value, note):
    if not value:
        code = C.get_last_error()
        raise RuntimeError(f"{note}; Win32={code}")
    return value


class Startup(C.Structure):
    _fields_ = [
        ("cb", W.DWORD), ("reserved", W.LPWSTR), ("desktop", W.LPWSTR), ("title", W.LPWSTR),
        *((n, W.DWORD) for n in ("x", "y", "xs", "ys", "xc", "yc", "fill", "flags")),
        ("show", W.WORD), ("reservedBytes", W.WORD), ("reservedPtr", C.c_void_p),
        ("stdin", W.HANDLE), ("stdout", W.HANDLE), ("stderr", W.HANDLE),
    ]


class Process(C.Structure):
    _fields_ = [("process", W.HANDLE), ("thread", W.HANDLE), ("pid", W.DWORD), ("tid", W.DWORD)]


class Basic(C.Structure):
    _fields_ = [
        ("userProcess", C.c_longlong), ("userJob", C.c_longlong), ("flags", W.DWORD),
        ("min", C.c_size_t), ("max", C.c_size_t), ("active", W.DWORD), ("aff", C.c_size_t),
        ("prio", W.DWORD), ("schedule", W.DWORD),
    ]


class Extended(C.Structure):
    _fields_ = [
        ("basic", Basic), ("io", C.c_ulonglong * 6),
        *((n, C.c_size_t) for n in ("processLimit", "jobLimit", "peakProcess", "peakJob")),
    ]


class Accounting(C.Structure):
    _fields_ = [(f"t{i}", C.c_longlong) for i in range(4)] + [
        ("pageFaults", W.DWORD), ("total", W.DWORD), ("active", W.DWORD), ("terminated", W.DWORD)
    ]


desktop_new = bind(U, "CreateDesktopW", [W.LPCWSTR, W.LPCWSTR, C.c_void_p, W.DWORD, W.DWORD, C.c_void_p], W.HANDLE)
desktop_close = bind(U, "CloseDesktop", [W.HANDLE], W.BOOL)
input_desktop = bind(U, "OpenInputDesktop", [W.DWORD, W.BOOL, W.DWORD], W.HANDLE)
thread_desktop = bind(U, "GetThreadDesktop", [W.DWORD], W.HANDLE)
window_station = bind(U, "GetProcessWindowStation", [], W.HANDLE)
object_info = bind(U, "GetUserObjectInformationW", [W.HANDLE, C.c_int, C.c_void_p, W.DWORD, C.POINTER(W.DWORD)], W.BOOL)
thread_id = bind(K, "GetCurrentThreadId", [], W.DWORD)
job_new = bind(K, "CreateJobObjectW", [C.c_void_p, W.LPCWSTR], W.HANDLE)
job_cfg = bind(K, "SetInformationJobObject", [W.HANDLE, C.c_int, C.c_void_p, W.DWORD], W.BOOL)
job_query = bind(K, "QueryInformationJobObject", [W.HANDLE, C.c_int, C.c_void_p, W.DWORD, C.POINTER(W.DWORD)], W.BOOL)
job_assign = bind(K, "AssignProcessToJobObject", [W.HANDLE, W.HANDLE], W.BOOL)
job_member = bind(K, "IsProcessInJob", [W.HANDLE, W.HANDLE, C.POINTER(W.BOOL)], W.BOOL)
job_stop = bind(K, "TerminateJobObject", [W.HANDLE, W.UINT], W.BOOL)
create_process = bind(K, "CreateProcessW", [
    W.LPCWSTR, W.LPWSTR, C.c_void_p, C.c_void_p, W.BOOL, W.DWORD, C.c_void_p, W.LPCWSTR,
    C.POINTER(Startup), C.POINTER(Process),
], W.BOOL)
resume = bind(K, "ResumeThread", [W.HANDLE], W.DWORD)
wait = bind(K, "WaitForSingleObject", [W.HANDLE, W.DWORD], W.DWORD)
exit_code = bind(K, "GetExitCodeProcess", [W.HANDLE, C.POINTER(W.DWORD)], W.BOOL)
terminate = bind(K, "TerminateProcess", [W.HANDLE, W.UINT], W.BOOL)
handle_close = bind(K, "CloseHandle", [W.HANDLE], W.BOOL)


def name_of(handle):
    buff = C.create_unicode_buffer(260)
    n = W.DWORD()
    require(handle and object_info(handle, 2, buff, C.sizeof(buff), C.byref(n)),
            "Could not verify user-object name")
    return buff.value


def active_name():
    h = require(input_desktop(0, 0, 1), "Could not verify inactive desktop")
    try:
        return name_of(h)
    finally:
        desktop_close(h)


def name_is(actual, expected):
    return actual.casefold() == expected.casefold()


def assert_private(winsta, private, active):
    require(name_is(name_of(window_station()), winsta), "Unexpected window station")
    require(name_is(name_of(thread_desktop(thread_id())), private),
            "Child thread did not enter the isolated test desktop")
    detected = active_name()
    if os.environ.get("YUPING_SCENE_SEAT") == "1":
        require(private == active == detected == "Default", "Default desktop required")
        return
    require(not name_is(detected, private) and name_is(detected, active),
            "Input desktop changed or points at the test desktop")


def start_suspended(exe, args, desktop, fds):
    si, proc = Startup(), Process()
    si.cb, si.desktop, si.flags = C.sizeof(si), desktop, 0x100
    si.stdin, si.stdout, si.stderr = fds
    command = C.create_unicode_buffer(subprocess.list2cmdline([exe, *args]))
    require(create_process(exe, command, None, None, 1, 0x08000004, None, str(ROOT),
                           C.byref(si), C.byref(proc)), "Could not start the isolated child")
    return proc


class LayerProcess:
    """Visual fixture child with inherited job, explicit private desktop, and redirected JSON pipes."""
    def __init__(self, exe, desktop, args=()):
        with os.fdopen(os.dup(2), 'wb', buffering=0) as err:
            r, w = os.pipe()
            a, b = os.pipe()
            with os.fdopen(r,'rb',buffering=0) as ci, os.fdopen(b,'wb',buffering=0) as co:
                self.stdin = os.fdopen(w,'w',encoding='utf-8',newline='\n')
                self.stdout = os.fdopen(a,'r',encoding='utf-8')
                fds = [msvcrt.get_osfhandle(fd.fileno()) for fd in (ci,co,err)]
                try:
                    for h in fds: os.set_handle_inheritable(h,True)
                    self.info = start_suspended(str(exe), list(args), desktop, fds)
                finally:
                    for h in fds: os.set_handle_inheritable(h,False)
        self.pid = self.info.pid
        self.returncode = None
        try:
            member = W.BOOL()
            require(job_member(self.info.process,None,C.byref(member)) and member.value,
                    "Visual helper outside the test job")
            require(resume(self.info.thread) != 0xFFFFFFFF, "Could not resume visual helper")
        except Exception:
            self.kill()
            self.close_handles()
            raise
    def poll(self):
        if wait(self.info.process,0) != 0: return None
        code = W.DWORD()
        require(exit_code(self.info.process,C.byref(code)), "Visual helper exit code unavailable")
        self.returncode = code.value
        return self.returncode
    def wait(self,timeout):
        if wait(self.info.process,int(timeout*1000)) != 0:
            raise subprocess.TimeoutExpired("visual helper",timeout)
        return self.poll()
    def kill(self):
        if self.poll() is None: terminate(self.info.process,124)
    def close_handles(self):
        handle_close(self.info.thread); handle_close(self.info.process)

def child_run(winsta, private, active, node, which, log_check):
    assert_private(winsta, private, active)
    if which == "layer":
        # Keep all windows and the shipped visual helper in the verified, never-activated desktop.
        import runpy
        ns = runpy.run_path(str(ROOT / "scripts" / "pointer-layer-private.py"))
        is_member = W.BOOL()
        current = bind(K, "GetCurrentProcess", [], W.HANDLE)
        require(job_member(current(), None, C.byref(is_member)) and is_member.value, "Visual probe did not inherit the isolation job")
        Path(log_check).write_text("Verified isolated desktop and test job\n", encoding="utf-8")
        ns["run"](ROOT, lambda: assert_private(winsta, private, active), lambda exe,args=(): LayerProcess(exe,winsta+"\\"+private,args))
        return 0
    # Parent owns an unnamed, non-breakaway kill-on-close job; direct Node child inherits it.
    fds = tuple(msvcrt.get_osfhandle(i) for i in [0, 1, 2])
    for h in set(fds):
        os.set_handle_inheritable(h, True)
    proc = start_suspended(node, [str(ROOT / "scripts" / TESTS[which])], winsta + "\\" + private, fds)
    code = W.DWORD(124)
    try:
        member = W.BOOL()
        require(job_member(proc.process, None, C.byref(member)) and member.value,
                "Test runner did not inherit the isolation job")
        assert_private(winsta, private, active)
        Path(log_check).write_text("Verified isolated desktop and test job\n", encoding="utf-8")
        print("Default interactive fixture" if which=="scene-seat" else "Verified: separate fixture desktop, scoped child job, system-input branch disabled", flush=True)
        require(resume(proc.thread) != 0xFFFFFFFF, "Failed to resume the approved test process")
        if wait(proc.process, 104000) == 0:
            require(exit_code(proc.process, C.byref(code)), "Test process exit code unavailable")
        assert_private(winsta, private, active)
    finally:
        if wait(proc.process, 0) != 0:
            terminate(proc.process, 124)
            wait(proc.process, 1000)
        handle_close(proc.thread)
        handle_close(proc.process)
    return code.value


def in_job(job):
    acc = Accounting()
    require(job_query(job, 1, C.byref(acc), C.sizeof(acc), None), "Could not verify isolation job cleanup")
    return acc.active


def main(node, which):
    node = str(Path(node).resolve(strict=True))
    if Path(node).name.casefold() not in {"node.exe", "deepseek harness.exe"} or which not in TESTS:
        raise SystemExit("Usage: python scripts/run-pointer-isolated.py ABSOLUTE_NODE_EXE [host|e2e|layer|scene|scene-seat|wait-region]")
    for k in ("DSH_UIA_QA_PRIVATE_DESKTOP", "POINTER_E2E_KEEP", "POINTERHOST_TEST_SLOW", "POINTERHOST_TEST_KEEP"):
        os.environ.pop(k, None)
    # This is an attestation for script logic, not an alternate way of granting desktop isolation.
    os.environ["DSH_UIA_QA_ISOLATED_DESKTOP"] = "1"
    # The caller may request installed DSH tool schema integration using the actual Electron binary as Node.
    if Path(node).name.casefold() == "deepseek harness.exe":
        os.environ["ELECTRON_RUN_AS_NODE"] = "1"
        if which == "e2e":
            os.environ["DSH_UIA_QA_REAL_TOOLS"] = "1"
    else:
        os.environ.pop("ELECTRON_RUN_AS_NODE", None)
        os.environ.pop("DSH_UIA_QA_REAL_TOOLS", None)
    os.environ["YUPING_SCENE_SEAT"] = "1" if which == "scene-seat" else "0"
    winsta = name_of(window_station())
    active = active_name()
    private = "YuPingRelease_" + uuid.uuid4().hex
    require(not name_is(private, active), "Test desktop identifier equals input desktop")
    os.environ["YUPING_QA_EXPECTED_DESKTOP"] = private
    os.environ["YUPING_QA_EXPECTED_INPUT_DESKTOP"] = active
    if which == "scene-seat":
        require(active == "Default", "Default desktop required")
        private = active
        os.environ["YUPING_QA_EXPECTED_DESKTOP"] = private
    hd = None if which == "scene-seat" else require(desktop_new(private, None, None, 0, 0x01FF, None), "Cannot create isolated desktop")
    job, proc = None, None
    failed, code = None, W.DWORD(124)
    try:
        with tempfile.TemporaryDirectory(prefix="yuping-isolated-pointer-") as tmp, \
             tempfile.TemporaryFile(mode="w+b") as log, open(os.devnull, "rb") as nil:
            for k in ("HOME", "USERPROFILE", "DSH_HOME", "TMP", "TEMP"):
                os.environ[k] = tmp
            # Windows PowerShell may resolve its per-user cache relative to the
            # plugin directory when the fixture has a synthetic user profile.
            os.environ["PSModuleAnalysisCachePath"] = str(Path(tmp) / "ModuleAnalysisCache")
            marker = str(Path(tmp) / "verified.txt")
            job = require(job_new(None, None), "Cannot create dedicated job")
            cfg = Extended()
            cfg.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE; no breakaway.
            require(job_cfg(job, 9, C.byref(cfg), C.sizeof(cfg)), "Cannot enforce job cleanup")
            output, nul = msvcrt.get_osfhandle(log.fileno()), msvcrt.get_osfhandle(nil.fileno())
            for h in (output, nul):
                os.set_handle_inheritable(h, True)
            try:
                proc = start_suspended(sys.executable, [__file__, "--inside", winsta, private, active, node, which, marker],
                                       winsta + "\\" + private, (nul, output, output))
                require(job_assign(job, proc.process), "Cannot confine suspended probe in job")
                require(name_is(active_name(), active), "Input desktop changed: cancel probe")
                require(resume(proc.thread) != 0xFFFFFFFF, "Cannot resume the isolated probe")
                if wait(proc.process, 112000) == 0:
                    require(exit_code(proc.process, C.byref(code)), "Missing test runner exit code")
                if not Path(marker).exists():
                    failed = "Isolated child was not independently verified; no valid result"
                cutoff = time.monotonic() + 1.2
                while in_job(job) and time.monotonic() < cutoff:
                    time.sleep(0.02)
                pending = in_job(job)
                if pending:
                    job_stop(job, 124)
                    cutoff = time.monotonic() + 4
                    while in_job(job) and time.monotonic() < cutoff:
                        time.sleep(0.02)
                    require(in_job(job) == 0, "Isolated fixture processes failed to exit")
                    if code.value == 0:
                        failed = f"Test reported success but required stopping {pending} leftover fixture processes"
                require(name_is(active_name(), active), "Input desktop changed during test")
            finally:
                if proc and wait(proc.process, 0) != 0:
                    terminate(proc.process, 124)
                    wait(proc.process, 1000)
                if job:
                    handle_close(job)
                    job = None
                log.seek(0)
                # Node logs UTF-8 Chinese and glyphs even when Windows redirects to a GBK console.
                sys.stdout.buffer.write(log.read())
                sys.stdout.buffer.flush()
    finally:
        if job:
            handle_close(job)
        if proc:
            handle_close(proc.thread)
            handle_close(proc.process)
        if hd:
            require(desktop_close(hd), "Could not release owned inactive test desktop")
    if failed:
        raise RuntimeError(failed)
    print("Test complete; all fixture process handles closed")
    return code.value


if __name__ == "__main__":
    if len(sys.argv) == 8 and sys.argv[1] == "--inside":
        _, _, winsta, private, active, node, which, marker = sys.argv
        if (not private.startswith("YuPingRelease_") and not (which=="scene-seat" and private=="Default")) or which not in TESTS:
            raise SystemExit("Invalid isolated probe arguments")
        sys.exit(child_run(winsta, private, active, node, which, marker))
    if len(sys.argv) != 3:
        raise SystemExit("Usage: python scripts/run-pointer-isolated.py ABSOLUTE_NODE_EXE [host|e2e|layer|scene|scene-seat]")
    sys.exit(main(sys.argv[1], sys.argv[2]))
