"""Per-user Windows Credential Manager storage for the desktop helper."""
import ctypes as c
from ctypes import wintypes as w

TARGET = "ListeningHelper/DeepSeek"
GENERIC = 1
LOCAL_MACHINE = 2
NOT_FOUND = 1168
api = c.WinDLL("Advapi32", use_last_error=True)


class Credential(c.Structure):
    _fields_ = [
        ("flags", w.DWORD), ("kind", w.DWORD), ("target", w.LPWSTR),
        ("comment", w.LPWSTR), ("modified", w.FILETIME), ("size", w.DWORD),
        ("blob", c.c_void_p), ("persist", w.DWORD), ("count", w.DWORD),
        ("attributes", c.c_void_p), ("alias", w.LPWSTR), ("user", w.LPWSTR),
    ]


Pointer = c.POINTER(Credential)
api.CredReadW.argtypes = [w.LPCWSTR, w.DWORD, w.DWORD, c.POINTER(Pointer)]
api.CredWriteW.argtypes = [Pointer, w.DWORD]
api.CredDeleteW.argtypes = [w.LPCWSTR, w.DWORD, w.DWORD]
api.CredFree.argtypes = [c.c_void_p]
api.CredFree.restype = None


def load():
    item = Pointer()
    if not api.CredReadW(TARGET, GENERIC, 0, c.byref(item)):
        if c.get_last_error() == NOT_FOUND:
            return None
        raise c.WinError(c.get_last_error())
    try:
        return c.string_at(item.contents.blob, item.contents.size).decode("utf-16-le")
    finally:
        api.CredFree(item)


def save(key):
    raw = key.encode("utf-16-le")
    buf = c.create_string_buffer(raw)
    item = Credential(kind=GENERIC, target=TARGET, user="DeepSeek",
                      size=len(raw), blob=c.cast(buf, c.c_void_p), persist=LOCAL_MACHINE)
    if not api.CredWriteW(c.byref(item), 0):
        raise c.WinError(c.get_last_error())


def clear():
    if not api.CredDeleteW(TARGET, GENERIC, 0) and c.get_last_error() != NOT_FOUND:
        raise c.WinError(c.get_last_error())
