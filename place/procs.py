#!/usr/bin/env python3
"""This user's processes on macOS, one JSON array: [{pid, ppid, start, mb, peak_mb, cpu, cwd, argv}].

`mb` is the physical footprint, what Activity Monitor calls Memory: it counts compressed and swapped pages, which
ps's rss drops exactly when the machine is short of memory. `peak_mb` is the most the process ever held. One system
call per field and no other process, so it takes about 30 ms of CPU for 900 processes. `cpu` is seconds, reaped
children included.
"""
import ctypes
import json
import os

MAX_WORDS, MAX_WORD = 60, 300
lib = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True)
libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)


class Timebase(ctypes.Structure):
    _fields_ = [("numer", ctypes.c_uint32), ("denom", ctypes.c_uint32)]


base = Timebase()
libc.mach_timebase_info(ctypes.byref(base))
TICK = base.numer / base.denom / 1e9

count = lib.proc_listallpids(None, 0)
pids = (ctypes.c_int * (count + 200))()
count = lib.proc_listallpids(pids, ctypes.sizeof(pids))

bsd = (ctypes.c_uint32 * 34)()  # struct proc_bsdinfo: ppid is word 4, uid word 5, the start time words 30 (s) and 32 (us)
usage = (ctypes.c_uint64 * 64)()  # struct rusage_info_v4, after its 16-byte uuid
paths = ctypes.create_string_buffer(2352)  # struct proc_vnodepathinfo: the cwd's path is at byte 152
args = ctypes.create_string_buffer(1 << 20)


def argv(pid):
    """KERN_PROCARGS2: argc, the executable's path, zero padding, then the arguments."""
    size = ctypes.c_size_t(len(args))
    mib = (ctypes.c_int * 3)(1, 49, pid)
    if libc.sysctl(mib, 3, args, ctypes.byref(size), None, 0) != 0 or size.value < 4:
        return []
    raw = ctypes.string_at(args, size.value)
    argc = int.from_bytes(raw[:4], "little")
    rest = raw[raw.index(b"\0", 4) :].lstrip(b"\0") if b"\0" in raw[4:] else b""
    return [word[:MAX_WORD].decode("utf-8", "replace") for word in rest.split(b"\0", min(argc, MAX_WORDS))[: min(argc, MAX_WORDS)]]


out = []
me = os.getuid()
for pid in pids[:count]:
    if lib.proc_pidinfo(pid, 3, ctypes.c_uint64(0), bsd, 136) != 136 or bsd[5] != me:
        continue
    if lib.proc_pid_rusage(pid, 4, ctypes.byref(usage)) != 0:
        continue
    got = lib.proc_pidinfo(pid, 9, ctypes.c_uint64(0), paths, 2352)
    cwd = ctypes.string_at(ctypes.addressof(paths) + 152).decode("utf-8", "replace") if got == 2352 else ""
    out.append({
        "pid": pid,
        "ppid": bsd[4],
        "start": (bsd[30] | bsd[31] << 32) + bsd[32] / 1e6,
        "mb": round(usage[9] / 1048576),
        "peak_mb": round(usage[30] / 1048576),
        "cpu": round((usage[2] + usage[3] + usage[12] + usage[13]) * TICK, 1),
        "cwd": cwd,
        "argv": argv(pid),
    })
print(json.dumps(out, separators=(",", ":")))
