"""What the machine running the tests can and cannot do, so a test skips for a stated reason instead of failing.

Imported by the tests that plant symbolic links or named pipes, or that check POSIX file modes. Windows cannot
create a symbolic link without a privilege that an ordinary account lacks unless Developer Mode is on (the
GitHub Windows runner can), has no named pipe in the file system, and keeps no owner/group/other mode bits (`private_mode` below).
"""
import os, subprocess, unittest

WINDOWS = os.name == "nt"

requires_fifo = unittest.skipUnless(hasattr(os, "mkfifo"), "no named pipes in the file system on this platform")


def _poppler():
    try:
        r = subprocess.run(["pdftotext", "-v"], capture_output=True, text=True, timeout=20)
    except (OSError, subprocess.SubprocessError):
        return False
    return "poppler" in (r.stdout + r.stderr).lower()


# `pdftotext -layout` orders the lines of a page by its own rules; the tests that compare line numbers hold for
# poppler's, not for Xpdf's (the Windows build in common use), which puts two charts of one row on different lines.
requires_poppler = unittest.skipUnless(_poppler(), "needs poppler's pdftotext: Xpdf's -layout orders a page's lines differently")


def symlink(target, link, **kw):
    """os.symlink, or skip the test when this Windows account may not create symbolic links (WinError 1314)."""
    try:
        os.symlink(target, link, **kw)
    except OSError as e:
        if WINDOWS and getattr(e, "winerror", None) == 1314:
            raise unittest.SkipTest("this Windows account may not create symbolic links (enable Developer Mode or run as administrator)")
        raise


SYSTEM, ADMINISTRATORS, OWNER_RIGHTS = "S-1-5-18", "S-1-5-32-544", "S-1-3-4"
BROAD = {"S-1-5-32-545": "Users", "S-1-5-11": "Authenticated Users", "S-1-1-0": "Everyone"}


def dacl(path):
    """(protected, [(ace type, sid)]) of a file or folder on Windows: whether it takes nothing from its parent, and each
    entry of its access list as the type (0 allow, 1 deny) and the SID's text."""
    import ctypes
    from ctypes import wintypes
    adv = ctypes.WinDLL("advapi32", use_last_error=True)
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    ptr = ctypes.c_void_p
    k32.LocalFree.argtypes = (ptr,)
    adv.GetNamedSecurityInfoW.argtypes = (wintypes.LPCWSTR, ctypes.c_int, wintypes.DWORD, ptr, ptr, ctypes.POINTER(ptr), ptr, ctypes.POINTER(ptr))
    adv.GetNamedSecurityInfoW.restype = wintypes.DWORD
    adv.GetSecurityDescriptorControl.argtypes = (ptr, ctypes.POINTER(wintypes.WORD), ctypes.POINTER(wintypes.DWORD))
    adv.GetAclInformation.argtypes = (ptr, ptr, wintypes.DWORD, ctypes.c_int)
    adv.GetAce.argtypes = (ptr, wintypes.DWORD, ctypes.POINTER(ptr))
    adv.ConvertSidToStringSidW.argtypes = (ptr, ctypes.POINTER(ctypes.c_wchar_p))
    acl, sd = ptr(), ptr()
    code = adv.GetNamedSecurityInfoW(path, 1, 0x4, None, None, ctypes.byref(acl), None, ctypes.byref(sd))  # DACL
    if code:
        raise ctypes.WinError(code)
    try:
        control, revision = wintypes.WORD(), wintypes.DWORD()
        adv.GetSecurityDescriptorControl(sd, ctypes.byref(control), ctypes.byref(revision))
        info = (wintypes.DWORD * 3)()  # ACL_SIZE_INFORMATION: AceCount, AclBytesInUse, AclBytesFree
        adv.GetAclInformation(acl, info, ctypes.sizeof(info), 2)
        entries = []
        for n in range(info[0]):
            ace = ptr()
            adv.GetAce(acl, n, ctypes.byref(ace))
            kind = ctypes.c_ubyte.from_address(ace.value).value
            text = ctypes.c_wchar_p()
            adv.ConvertSidToStringSidW(ace.value + 8, ctypes.byref(text))  # the SID follows the header and the mask
            entries.append((kind, text.value))
            k32.LocalFree(ctypes.cast(text, ptr))
        return bool(control.value & 0x1000), entries  # SE_DACL_PROTECTED
    finally:
        k32.LocalFree(sd)


def user_sid():
    """The SID, as text, of the user running the tests, from `whoami` and not from the code under test."""
    r = subprocess.run(["whoami", "/user", "/fo", "csv", "/nh"], capture_output=True, text=True, check=True,
                       creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    return r.stdout.strip().split(",")[1].strip('"')


def assert_owner_and_admin_only(test, path):
    """On Windows: the access list of path names only SYSTEM, Administrators, OWNER RIGHTS and the running user, all
    allowed, and the running user is on it (OWNER RIGHTS means nothing on a folder another account owns)."""
    protected, entries = dacl(path)
    sids = {sid for _, sid in entries}
    test.assertEqual(sids - {SYSTEM, ADMINISTRATORS, OWNER_RIGHTS, user_sid()}, set(), path)
    test.assertIn(user_sid(), sids, path)
    test.assertEqual({kind for kind, _ in entries}, {0}, path)
    return protected


def private_mode(test, path):
    """A file the scripts keep for the user alone has mode 0600. Windows has no such bit: the access list of the file
    and of its folder is checked instead. The folder's is protected and holds none of Users, Authenticated Users
    and Everyone; the file's holds only SYSTEM, Administrators, OWNER RIGHTS and the running user."""
    if not WINDOWS:
        import stat
        test.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)
    else:
        test.assertTrue(os.path.isfile(path))
        test.assertTrue(assert_owner_and_admin_only(test, os.path.dirname(path)), "the folder's list takes nothing from its parent")
        assert_owner_and_admin_only(test, path)
