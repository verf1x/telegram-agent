import unittest

from fixture import Lab


class Reuse(unittest.TestCase):
    def test_resume(self):
        with Lab() as lab:
            box = lab.box()
            box.run()
            original = box.cid, box.tid
            box.disconnect()
            box.run()
            self.assertEqual((box.cid, box.tid), original)
            self.assertEqual(box.work.joinpath("result").read_text(), "xx")

    def test_idle_only(self):
        from fixture import Idle

        with Lab() as lab, Idle(0.2) as idle:
            a, b = lab.box(), lab.box()
            a.run()
            b.run(f"test ! -e {a.work}/result")
            idle.release(a)
            idle.pressure()
            self.assertIsNone(a.cid)
            self.assertTrue(b.cid)
            idle.release(b)
            idle.wait()
            self.assertIsNone(b.cid)
            self.assertEqual(a.work.joinpath("result").read_text(), "x")

    def test_disconnect_during_resumed_turn(self):
        from fixture import command

        with Lab() as lab:
            box = lab.box()
            box.run()
            box.disconnect()
            box.connect()

            def drop():
                box.destroy()
                return command(
                    f"test ! -e {lab.root}/host || touch {lab.root}/fallback"
                )

            result = box.turn(command("hostname"), drop)
            self.assertIn("exec-server transport disconnected", result)
            self.assertFalse((lab.root / "fallback").exists())

    def test_background_process_disqualifies_reuse(self):
        from fixture import Idle, docker

        with Lab() as lab, Idle(30) as idle:
            box = lab.box()
            box.run()
            docker("exec", "-d", box.cid, "sleep", "60")
            idle.release(box)
            self.assertIsNone(box.cid)
            self.assertEqual((box.work / "result").read_text(), "x")
