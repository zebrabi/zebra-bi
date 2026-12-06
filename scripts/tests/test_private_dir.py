"""Tests for story.private_dir, the one place the folder that holds auth.json, sign-in.json, refusal.json and the report
builder's key is made private. Run: python3 -I -m unittest discover <plugin>/scripts/tests

On Windows the folder's access list is read back and compared; elsewhere the folder's mode is. Nothing touches the
real token store.
"""
import contextlib, io, os, shutil, stat, subprocess, sys, tempfile, unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
sys.path.insert(0, HERE)

import story as S  # noqa: E402
from hostcaps import BROAD, WINDOWS, assert_owner_and_admin_only, dacl, user_sid  # noqa: E402


def grant_users(path):
    """Give the built-in Users group read access to path and everything made in it, as a data folder can inherit."""
    r = subprocess.run(["icacls", path, "/grant", "*S-1-5-32-545:(OI)(CI)R"], capture_output=True, text=True,
                       creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    assert r.returncode == 0, r.stdout + r.stderr


class PrivateDir(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        S._private_dirs.clear()

    def tearDown(self):
        shutil.rmtree(self.tmp)

    @unittest.skipIf(WINDOWS, "Windows keeps no owner/group/other mode bits; its folder list is tested below")
    def test_a_new_folder_is_for_the_user_alone(self):
        path = os.path.join(self.tmp, "data")
        S.private_dir(path)
        self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o700)

    @unittest.skipUnless(WINDOWS, "Windows only: other platforms keep a folder private with its mode, tested above")
    def test_a_new_folder_has_a_private_list_that_files_inherit(self):
        path = os.path.join(self.tmp, "data")
        S.private_dir(path)
        self.assertTrue(assert_owner_and_admin_only(self, path))
        S.write_atomic(os.path.join(path, "auth.json"), "{}", mode=0o600)
        assert_owner_and_admin_only(self, os.path.join(path, "auth.json"))

    @unittest.skipUnless(WINDOWS, "Windows only: a POSIX folder's mode is set on creation and left alone after")
    def test_a_folder_the_host_made_is_closed_and_so_are_its_files(self):
        path = os.path.join(self.tmp, "data")
        os.mkdir(path)  # as the host makes CLAUDE_PLUGIN_DATA: it keeps the list it inherited
        with open(os.path.join(path, "auth.json"), "w") as f:  # a token kept before this version, with the folder's list
            f.write("{}")
        grant_users(path)
        for target in (path, os.path.join(path, "auth.json")):
            self.assertIn("S-1-5-32-545", {sid for _, sid in dacl(target)[1]}, "the set-up for the test did not open it")
        S.private_dir(path)
        self.assertTrue(assert_owner_and_admin_only(self, path))
        assert_owner_and_admin_only(self, os.path.join(path, "auth.json"))  # the file that was already there
        for target in (path, os.path.join(path, "auth.json")):
            self.assertEqual(set(BROAD) & {sid for _, sid in dacl(target)[1]}, set())

    @unittest.skipUnless(WINDOWS, "Windows only")
    def test_a_file_replaced_in_a_closed_folder_stays_closed(self):
        path = os.path.join(self.tmp, "data")
        S.private_dir(path)
        target = os.path.join(path, "auth.json")
        for text in ("{}", '{"a": 1}'):  # the second write goes through os.replace over the first
            S.write_atomic(target, text, mode=0o600)
            assert_owner_and_admin_only(self, target)

    @unittest.skipUnless(WINDOWS, "Windows only")
    def test_the_user_is_named_on_the_list(self):
        # OWNER RIGHTS means nothing on a folder owned by Administrators, SYSTEM or another account, so without the
        # user's own entry the user would lock themselves out of a folder the host made from an elevated shell.
        path = os.path.join(self.tmp, "data")
        S.private_dir(path)
        self.assertIn(user_sid(), {sid for _, sid in dacl(path)[1]})
        self.assertEqual(S._windows_sid(), user_sid())

    @unittest.skipUnless(WINDOWS, "Windows only")
    def test_a_folder_that_already_has_the_list_is_not_written_again(self):
        path = os.path.join(self.tmp, "data")
        S.private_dir(path)
        S._private_dirs.clear()
        with mock.patch.object(S, "_windows_set", wraps=S._windows_set) as write:
            S.private_dir(path)
        write.assert_not_called()

    @unittest.skipUnless(WINDOWS, "Windows only")
    def test_a_folder_is_remembered_by_its_normalised_path(self):
        path = os.path.join(self.tmp, "Data")
        S.private_dir(path)
        S.private_dir(path.upper())
        S.private_dir(os.path.join(path, "..", "Data"))
        self.assertEqual(len(S._private_dirs), 1)

    @unittest.skipUnless(WINDOWS, "Windows only")
    def test_a_folder_that_holds_other_files_is_not_rewritten(self):
        path = os.path.join(self.tmp, "data")
        os.mkdir(path)
        with open(os.path.join(path, "notes.txt"), "w") as f:  # something else lives here
            f.write("x")
        S.write_atomic(os.path.join(path, "auth.json"), "{}", mode=0o600)
        grant_users(path)
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            S.private_dir(path)
        self.assertIn("S-1-5-32-545", {sid for _, sid in dacl(path)[1]}, "the folder was rewritten")
        self.assertIn("S-1-5-32-545", {sid for _, sid in dacl(os.path.join(path, "notes.txt"))[1]})
        assert_owner_and_admin_only(self, os.path.join(path, "auth.json"))
        self.assertEqual(err.getvalue().count(chr(10)), 1)  # one line, which names the folder
        self.assertIn(path, err.getvalue())
        S.write_atomic(os.path.join(path, "sign-in.json"), "{}", mode=0o600)  # a file made later is closed as it is written
        assert_owner_and_admin_only(self, os.path.join(path, "sign-in.json"))

    @unittest.skipUnless(WINDOWS, "Windows only")
    def test_a_volume_without_access_lists_says_so_once(self):
        path = os.path.join(self.tmp, "data")
        err = io.StringIO()
        with mock.patch.object(S, "_windows_set", return_value=50), contextlib.redirect_stderr(err):
            S.private_dir(path)
        self.assertEqual(err.getvalue().count(chr(10)), 1)
        self.assertIn(path, err.getvalue())
        self.assertIn("CLAUDE_PLUGIN_DATA", err.getvalue())

    def test_a_folder_that_cannot_be_closed_fails_with_the_way_out(self):
        saved = S.AUTH
        S.AUTH = os.path.join(self.tmp, "data", "auth.json")
        try:
            with mock.patch.object(S, "private_dir", side_effect=PermissionError(13, "Access is denied")):
                with self.assertRaises(S.Failed) as caught:
                    S.save_auth({})
            self.assertIn("CLAUDE_PLUGIN_DATA", str(caught.exception))
            self.assertIn(os.path.join(self.tmp, "data"), str(caught.exception))
        finally:
            S.AUTH = saved

    def test_an_existing_folder_is_not_an_error(self):
        path = os.path.join(self.tmp, "data")
        S.private_dir(path)
        S.private_dir(path)
        self.assertTrue(os.path.isdir(path))


if __name__ == "__main__":
    unittest.main()
