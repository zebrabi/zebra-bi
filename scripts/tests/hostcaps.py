"""What the machine running the tests can and cannot do, so a test skips for a stated reason instead of failing.

Imported by the tests that plant symbolic links or named pipes, or that check POSIX file modes. Windows cannot
create a symbolic link without a privilege that an ordinary account lacks unless Developer Mode is on (the
GitHub Windows runner can), has no named pipe in the file system, and keeps no owner/group/other mode bits.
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
requires_posix_modes = unittest.skipIf(WINDOWS, "Windows keeps no owner/group/other mode bits; a directory cannot be made read-only with chmod")


def symlink(target, link, **kw):
    """os.symlink, or skip the test when this Windows account may not create symbolic links (WinError 1314)."""
    try:
        os.symlink(target, link, **kw)
    except OSError as e:
        if WINDOWS and getattr(e, "winerror", None) == 1314:
            raise unittest.SkipTest("this Windows account may not create symbolic links (enable Developer Mode or run as administrator)")
        raise


def private_mode(test, path):
    """A file the scripts keep for the user alone has mode 0600. Windows has no such bit: it is not checked there,
    and what protects the file is the access list of the folder it sits in."""
    if not WINDOWS:
        import stat
        test.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)
    else:
        test.assertTrue(os.path.isfile(path))
