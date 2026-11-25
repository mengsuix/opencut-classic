import asyncio
import json
import os
import signal
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

from app import fx_render


class CompositionTest(unittest.TestCase):
    def test_root_ignores_comments_css_and_script_text(self):
        prefix = """<!-- <div data-width='33' data-height='34'> -->
<style>.fake { content: '<div data-width="35" data-height="36">'; }</style>
<script>const fake = '<div data-width="37" data-height="38">';</script>
"""
        html = prefix + "<section data-width='640' data-height='360' data-duration='2.5'></section>"
        tag, attrs, offset = fx_render._composition_root(html)
        self.assertEqual(tag, "section")
        self.assertEqual(attrs["data-width"], "640")
        self.assertEqual(offset, len(prefix))
        self.assertEqual(fx_render._parse_composition(html), (640, 360, 2.5))

    def test_only_root_attributes_determine_composition(self):
        html = '<div data-width="640" data-height="360" data-duration="2"><span data-width="9999" data-height="9999" data-duration="99"></span></div>'
        self.assertEqual(fx_render._parse_composition(html), (640, 360, 2))

    def test_missing_or_duplicate_root_dimensions_are_rejected(self):
        for html in [
            '<!-- data-width="640" data-height="360" -->',
            '<div data-height="360"></div>',
            '<div data-width="640"></div>',
            '<div data-width="640" data-height=""></div>',
            '<div data-width="640" DATA-WIDTH="640" data-height="360"></div>',
        ]:
            with self.subTest(html=html), self.assertRaises(fx_render.FxRenderError):
                fx_render._composition_root(html)

    def test_numeric_limits_and_nonfinite_values(self):
        invalid = {
            "width": ["31", "3841", "640.5", "nan", "inf", "", "bad"],
            "height": ["31", "3841", "360.5", "nan", "-inf", "", "bad"],
            "duration": ["0.49", "60.01", "nan", "inf", "", "bad"],
            "fps": ["0", "60.01", "nan", "inf", "", "bad"],
            "start": ["1", "-1", "nan", "inf", "", "bad"],
        }
        for key, values in invalid.items():
            for value in values:
                attrs = {"width": "640", "height": "360", "duration": "2", "fps": "30", "start": "0"}
                attrs[key] = value
                html = "<div " + " ".join(f"data-{name}='{text}'" for name, text in attrs.items()) + "></div>"
                with self.subTest(key=key, value=value), self.assertRaises(fx_render.FxRenderError):
                    fx_render._parse_composition(html)
        for width, height, duration, fps in [(32, 32, 0.5, 1), (3840, 3840, 60, 60)]:
            html = f'<div data-width="{width}" data-height="{height}" data-duration="{duration}" data-fps="{fps}"></div>'
            self.assertEqual(fx_render._parse_composition(html), (width, height, duration))

    def test_prepare_injects_defaults_on_actual_root_and_covers_timestamps(self):
        html = "<!-- <div data-width='32' data-height='32'> -->\n<html><head></head><body><div data-width='640' data-height='360'></div></body></html>"
        prepared = fx_render._prepare_html(html, [1, 7])
        _, attrs, offset = fx_render._composition_root(prepared)
        self.assertTrue(prepared[offset:].startswith("<div"))
        self.assertEqual(attrs["data-composition-id"], "main")
        self.assertEqual(attrs["data-start"], "0")
        self.assertEqual(attrs["data-duration"], "7.5")
        self.assertIn("data-no-timeline", attrs)
        self.assertIn('<meta charset="utf-8">', prepared)
        self.assertEqual(fx_render._parse_composition(prepared), (640, 360, 7.5))

    def test_prepare_preserves_existing_contract_and_is_idempotent(self):
        html = "<meta charset='utf-8'><div data-width='640' data-height='360' data-composition-id='custom' data-start='0' data-duration='2'><script>window.__timelines = {};</script></div>"
        self.assertEqual(fx_render._prepare_html(html, None), html)
        prepared = fx_render._prepare_html("<div data-width='640' data-height='360'></div>", None)
        self.assertEqual(fx_render._prepare_html(prepared, None), prepared)
        with self.assertRaises(fx_render.FxRenderError):
            fx_render._prepare_html("<div></div>", None)

    def test_gsap_regex_accepts_only_pinned_core_distribution(self):
        for path in ["3.12.5/dist/gsap.min.js", "3.13.0/dist/gsap.js"]:
            for quote in ["'", '"']:
                url = f"https://cdn.jsdelivr.net/npm/gsap@{path}"
                html = f"<script defer src={quote}{url}{quote}></script>"
                self.assertEqual(fx_render.GSAP_CDN_SCRIPT_RE.search(html).group("url"), url)
        for path in [
            "3.12.5/dist/ScrollTrigger.min.js", "3.12.5/dist/Flip.js",
            "3/dist/gsap.min.js", "3.12/dist/gsap.js", "latest/dist/gsap.js",
            "^3.12.5/dist/gsap.js", "4.0.0/dist/gsap.js",
            "3.12.5/src/gsap.js", "3.12.5/dist/gsap.js?x=1",
        ]:
            with self.subTest(path=path):
                self.assertIsNone(fx_render.GSAP_CDN_SCRIPT_RE.search(f'<script src="https://cdn.jsdelivr.net/npm/gsap@{path}"></script>'))


class TimestampTest(unittest.TestCase):
    def test_defaults_sorting_deduplication_and_rounding(self):
        self.assertEqual(fx_render._validate_timestamps(None, 1), [0.2, 0.5, 0.8])
        self.assertEqual(fx_render._validate_timestamps([0.994, 0.2, 0, 0.201], 1), [0, 0.2, 0.99])
        self.assertEqual(len(fx_render._validate_timestamps([i / 100 for i in range(12)], 1)), 12)

    def test_end_frame_and_rounding_to_end_are_rejected(self):
        for duration, value in [(1, 1), (1, 1.01), (1, 0.999), (0.5, 0.499), (1, -0.001)]:
            with self.subTest(duration=duration, value=value), self.assertRaises(fx_render.FxRenderError):
                fx_render._validate_timestamps([value], duration)

    def test_invalid_values_and_excess_frame_count_are_rejected(self):
        for timestamps in [[], (), "0", [True], [False], [None], ["0.1"], [float("nan")], [float("inf")], [float("-inf")], [i / 100 for i in range(13)]]:
            with self.subTest(timestamps=timestamps), self.assertRaises(fx_render.FxRenderError):
                fx_render._validate_timestamps(timestamps, 1)


class GsapCacheTest(unittest.IsolatedAsyncioTestCase):
    async def test_cache_keys_use_complete_url_and_concurrent_calls_download_once(self):
        urls = [
            "https://cdn.jsdelivr.net/npm/gsap@3.12.5/dist/gsap.min.js",
            "https://cdn.jsdelivr.net/npm/gsap@3.13.0/dist/gsap.min.js",
            "https://cdn.jsdelivr.net/npm/gsap@3.13.0/dist/gsap.js",
        ]
        def download(url, dest):
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_text(f"/* {url} */", encoding="utf-8")
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(fx_render.config, "AGENT_DATA_DIR", Path(folder)), mock.patch.object(fx_render, "_GSAP_CACHE_LOCK", asyncio.Lock()), mock.patch.object(fx_render, "_download_file", side_effect=download) as downloader:
            html = "".join(f'<script src="{url}"></script>' for url in urls)
            results = await asyncio.gather(*(fx_render._inline_gsap_cdn(html) for _ in range(4)))
            self.assertEqual(downloader.call_count, 3)
            self.assertEqual({call.args[0] for call in downloader.call_args_list}, set(urls))
            self.assertEqual(len(list((Path(folder) / "vendor").glob("*.js"))), 3)
            self.assertTrue(all(result == results[0] for result in results))
            for url in urls:
                self.assertIn(f"<script>/* {url} */</script>", results[0])
            await fx_render._inline_gsap_cdn(html)
            self.assertEqual(downloader.call_count, 3)

    async def test_download_failure_preserves_cdn_reference_and_plugins(self):
        html = '<script src="https://cdn.jsdelivr.net/npm/gsap@3.13.0/dist/gsap.min.js"></script><script src="https://cdn.jsdelivr.net/npm/gsap@3.13.0/dist/ScrollTrigger.min.js"></script>'
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(fx_render.config, "AGENT_DATA_DIR", Path(folder)), mock.patch.object(fx_render, "_GSAP_CACHE_LOCK", asyncio.Lock()), mock.patch.object(fx_render, "_download_file", side_effect=OSError("offline")) as downloader:
            self.assertEqual(await fx_render._inline_gsap_cdn(html), html)
            downloader.assert_called_once()


class MediaLocalizationTest(unittest.TestCase):
    def test_session_handle_is_hardlinked_once_and_html_is_unchanged(self):
        name = "m-123-" + "a" * 32 + ".webm"
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(fx_render.config, "AGENT_DATA_DIR", Path(folder)):
            source = Path(folder) / "media" / "session" / name
            source.parent.mkdir(parents=True)
            source.write_bytes(b"webm")
            work = Path(folder) / "work"
            html = f'<video src="media/{name}"></video><video src="media/{name}"></video>'
            with mock.patch.object(fx_render.os, "link", wraps=os.link) as link:
                self.assertEqual(fx_render._localize_media_sources(html, work, "session"), html)
                link.assert_called_once()
            self.assertEqual(source.stat().st_ino, (work / "media" / name).stat().st_ino)

    def test_hardlink_failure_falls_back_to_copy(self):
        name = "m-123-" + "b" * 32 + ".webm"
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(fx_render.config, "AGENT_DATA_DIR", Path(folder)):
            source = Path(folder) / "media" / "session" / name
            source.parent.mkdir(parents=True)
            source.write_bytes(b"webm")
            work = Path(folder) / "work"
            with mock.patch.object(fx_render.os, "link", side_effect=OSError("cross-device")):
                fx_render._localize_media_sources(f'<video src="media/{name}">', work, "session")
            self.assertEqual((work / "media" / name).read_bytes(), b"webm")

    def test_missing_other_session_and_symlink_handles_are_rejected(self):
        name = "m-123-" + "c" * 32 + ".webm"
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(fx_render.config, "AGENT_DATA_DIR", Path(folder)):
            other = Path(folder) / "media" / "other" / name
            other.parent.mkdir(parents=True)
            other.write_bytes(b"webm")
            work = Path(folder) / "work"
            html = f'<video src="media/{name}">'
            with self.assertRaises(fx_render.FxRenderError):
                fx_render._localize_media_sources(html, work, "session")
            symlink = Path(folder) / "media" / "session" / name
            symlink.parent.mkdir()
            symlink.symlink_to(other)
            with self.assertRaises(fx_render.FxRenderError):
                fx_render._localize_media_sources(html, work, "session")
            other.unlink()
            with self.assertRaises(fx_render.FxRenderError):
                fx_render._localize_media_sources(html, work, "other")
            self.assertFalse(work.exists())

    def test_nonhandle_sources_are_not_localized(self):
        name = "m-123-" + "d" * 32 + ".webm"
        html = f'<video src="https://example.com/media/{name}"><video src="media/m-123-deadbeef.webm"><video src="../media/{name}">'
        with tempfile.TemporaryDirectory() as folder:
            self.assertEqual(fx_render._localize_media_sources(html, Path(folder), "session"), html)
            self.assertEqual(list(Path(folder).iterdir()), [])


class RenderPipelineTest(unittest.IsolatedAsyncioTestCase):
    async def test_render_localizes_current_session_media_before_runner(self):
        name = "m-123-" + "e" * 32 + ".webm"
        html = f'<div data-width="640" data-height="360"><video src="media/{name}"></video></div>'
        async def render(work):
            self.assertEqual((work / "media" / name).read_bytes(), b"source")
            self.assertIn('data-composition-id="main"', (work / "index.html").read_text())
            (work / "renders").mkdir()
            (work / "renders" / "fx.webm").write_bytes(b"rendered")
            return "ok"
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(fx_render.config, "AGENT_DATA_DIR", Path(folder)), mock.patch.object(fx_render, "_RENDER_SEMAPHORE", asyncio.Semaphore(1)), mock.patch.object(fx_render, "_WAITING_JOBS", 0), mock.patch.object(fx_render, "_ACTIVE_JOBS", set()), mock.patch.object(fx_render, "_run_render", new=mock.AsyncMock(side_effect=render)):
            source = Path(folder) / "media" / "session" / name
            source.parent.mkdir(parents=True)
            source.write_bytes(b"source")
            result = await fx_render.render_fx("session", html)
            self.assertEqual(result["kind"], "video")
            self.assertEqual((result["width"], result["height"], result["durationSeconds"]), (640, 360, 5))
            self.assertEqual(Path(result["path"]).read_bytes(), b"rendered")
            self.assertEqual(fx_render._ACTIVE_JOBS, set())

    async def test_missing_handle_removes_failed_job_without_starting_runner(self):
        name = "m-123-" + "f" * 32 + ".webm"
        html = f'<div data-width="640" data-height="360"><video src="media/{name}"></video></div>'
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(fx_render.config, "AGENT_DATA_DIR", Path(folder)), mock.patch.object(fx_render, "_RENDER_SEMAPHORE", asyncio.Semaphore(1)), mock.patch.object(fx_render, "_WAITING_JOBS", 0), mock.patch.object(fx_render, "_ACTIVE_JOBS", set()), mock.patch.object(fx_render, "_run_render", new=mock.AsyncMock()) as runner:
            with self.assertRaises(fx_render.FxRenderError):
                await fx_render.render_fx("session", html)
            runner.assert_not_awaited()
            self.assertEqual(list((Path(folder) / "fx" / "session").iterdir()), [])
            self.assertEqual(fx_render._ACTIVE_JOBS, set())
            self.assertFalse(fx_render._RENDER_SEMAPHORE.locked())


    async def test_cancelled_localization_finishes_before_job_cleanup_and_slot_release(self):
        loop = asyncio.get_running_loop()
        started = asyncio.Event()
        release = threading.Event()
        jobs = []
        original_localize = fx_render._localize_media_sources
        def localize(html, work, session_id):
            jobs.append(work)
            loop.call_soon_threadsafe(started.set)
            if not release.wait(3):
                raise TimeoutError("test localization gate timed out")
            return original_localize(html, work, session_id)
        name = "m-123-" + "a" * 32 + ".webm"
        html = f'<div data-width="640" data-height="360"><video src="media/{name}"></video></div>'
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(fx_render.config, "AGENT_DATA_DIR", Path(folder)), mock.patch.object(fx_render, "_RENDER_SEMAPHORE", asyncio.Semaphore(1)), mock.patch.object(fx_render, "_WAITING_JOBS", 0), mock.patch.object(fx_render, "_ACTIVE_JOBS", set()), mock.patch.object(fx_render, "_localize_media_sources", side_effect=localize), mock.patch.object(fx_render, "_run_render", new=mock.AsyncMock()) as runner:
            source = Path(folder) / "media" / "session" / name
            source.parent.mkdir(parents=True)
            source.write_bytes(b"source")
            task = asyncio.create_task(fx_render.render_fx("session", html))
            try:
                await asyncio.wait_for(started.wait(), 1)
                task.cancel()
                await asyncio.sleep(0)
                self.assertFalse(task.done())
                self.assertTrue(fx_render._RENDER_SEMAPHORE.locked())
                self.assertEqual(fx_render._ACTIVE_JOBS, {jobs[0]})
                self.assertTrue(jobs[0].exists())
                release.set()
                with self.assertRaises(asyncio.CancelledError):
                    await asyncio.wait_for(task, 2)
                self.assertFalse(jobs[0].exists())
                self.assertEqual(source.read_bytes(), b"source")
                self.assertEqual(fx_render._ACTIVE_JOBS, set())
                self.assertFalse(fx_render._RENDER_SEMAPHORE.locked())
                runner.assert_not_awaited()
            finally:
                release.set()
                await asyncio.gather(task, return_exceptions=True)


class RenderQueueTest(unittest.IsolatedAsyncioTestCase):
    async def test_full_queue_rejects_immediately_without_acquiring(self):
        semaphore = mock.Mock()
        semaphore.acquire = mock.AsyncMock()
        with mock.patch.object(fx_render, "_WAITING_JOBS", 8):
            with self.assertRaisesRegex(fx_render.FxRenderError, "队列已满"):
                async with fx_render._render_slot(semaphore):
                    self.fail("full queue entered")
            self.assertEqual(fx_render._WAITING_JOBS, 8)
        semaphore.acquire.assert_not_awaited()

    async def test_queue_timeout_restores_waiting_count_without_releasing(self):
        semaphore = asyncio.Semaphore(0)
        self.assertEqual(fx_render.config.FX_QUEUE_TIMEOUT_SECONDS, 30)
        with mock.patch.object(fx_render, "_WAITING_JOBS", 0), mock.patch.object(fx_render.config, "FX_QUEUE_TIMEOUT_SECONDS", 0.01):
            with self.assertRaisesRegex(fx_render.FxRenderError, "等待渲染资源超时"):
                async with fx_render._render_slot(semaphore):
                    self.fail("unavailable slot entered")
            self.assertEqual(fx_render._WAITING_JOBS, 0)
            self.assertTrue(semaphore.locked())

    async def test_cancelled_waiter_restores_count_and_active_slot_releases(self):
        semaphore = asyncio.Semaphore(0)
        async def wait():
            async with fx_render._render_slot(semaphore):
                pass
        with mock.patch.object(fx_render, "_WAITING_JOBS", 0):
            task = asyncio.create_task(wait())
            while fx_render._WAITING_JOBS == 0:
                await asyncio.sleep(0)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
            self.assertEqual(fx_render._WAITING_JOBS, 0)
            self.assertTrue(semaphore.locked())
            semaphore.release()
            with self.assertRaisesRegex(ValueError, "inside"):
                async with fx_render._render_slot(semaphore):
                    self.assertEqual(fx_render._WAITING_JOBS, 0)
                    raise ValueError("inside")
            self.assertFalse(semaphore.locked())


class ArtifactCleanupTest(unittest.TestCase):
    def test_cleanup_skips_active_jobs_but_removes_expired_idle_jobs(self):
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(fx_render.config, "AGENT_DATA_DIR", Path(folder)):
            root = Path(folder) / "fx" / "session"
            active, idle, recent = [root / name for name in ["fx-100-aaaaaaaa", "fx-100-bbbbbbbb", "fx-950-cccccccc"]]
            for job in [active, idle, recent]:
                job.mkdir(parents=True)
            with mock.patch.object(fx_render, "_ACTIVE_JOBS", {active}):
                self.assertEqual(fx_render.cleanup_fx_artifacts(100, now=1000), 1)
            self.assertTrue(active.is_dir())
            self.assertFalse(idle.exists())
            self.assertTrue(recent.is_dir())


class RenderProcessTest(unittest.IsolatedAsyncioTestCase):
    async def test_render_and_snapshot_share_runner(self):
        work = Path("/tmp/fx-test-work")
        with mock.patch.object(fx_render, "_run_hyperframes", new=mock.AsyncMock(return_value="ok")) as runner:
            self.assertEqual(await fx_render._run_render(work), "ok")
            self.assertEqual(runner.await_args.args, (work, ["render", "--quiet", "--format", "webm", "-o", str(work / "renders" / "fx.webm")]))
            self.assertEqual(await fx_render._run_snapshot(work, at="0.5,1"), "ok")
            self.assertEqual(runner.await_args.args, (work, ["snapshot", "--no-end", "--at", "0.5,1", "-o", str(work / "renders")]))

    async def test_runner_checks_installation_and_reports_nonzero_exit(self):
        with mock.patch.object(fx_render.Path, "is_file", return_value=False), mock.patch.object(fx_render.asyncio, "create_subprocess_exec", new=mock.AsyncMock()) as spawn:
            with self.assertRaisesRegex(fx_render.FxRenderError, "未安装"):
                await fx_render._run_hyperframes(Path("/tmp"), [])
            spawn.assert_not_awaited()
        proc = mock.Mock(returncode=7)
        proc.communicate = mock.AsyncMock(return_value=(b"failure log", None))
        with mock.patch.object(fx_render.Path, "is_file", return_value=True), mock.patch.object(fx_render.asyncio, "create_subprocess_exec", new=mock.AsyncMock(return_value=proc)), mock.patch.object(fx_render, "_ACTIVE_PROCESSES", set()):
            with self.assertRaisesRegex(fx_render.FxRenderError, "(?s)exit=7.*failure log"):
                await fx_render._run_hyperframes(Path("/tmp"), [])
            self.assertEqual(fx_render._ACTIVE_PROCESSES, set())

    @unittest.skipUnless(os.name == "posix", "process-group cleanup requires POSIX")
    async def test_real_timeout_kills_parent_and_detached_child(self):
        await self._check_process_cleanup(cancel=False)

    @unittest.skipUnless(os.name == "posix", "process-group cleanup requires POSIX")
    async def test_real_cancellation_kills_parent_and_detached_child(self):
        await self._check_process_cleanup(cancel=True)

    async def _check_process_cleanup(self, cancel):
        spawn = asyncio.create_subprocess_exec
        processes = []
        child_pid = None
        ready = asyncio.Event()
        with tempfile.TemporaryDirectory() as folder:
            pid_file = Path(folder) / "child.pid"
            child_code = "import signal,time; signal.signal(signal.SIGTERM,signal.SIG_IGN); time.sleep(60)"
            code = (
                "import json,signal,subprocess,sys,time; from pathlib import Path; "
                "signal.signal(signal.SIGTERM,signal.SIG_IGN); "
                f"child=subprocess.Popen([sys.executable,'-c',{child_code!r}],start_new_session=True); "
                f"Path({str(pid_file)!r}).write_text(json.dumps(child.pid)); time.sleep(60)"
            )
            async def local_cli(*args, **kwargs):
                nonlocal child_pid
                if args[0] != "node":
                    return await spawn(*args, **kwargs)
                proc = await spawn(sys.executable, "-c", code, **kwargs)
                processes.append(proc)
                async def child_started():
                    while not pid_file.exists():
                        await asyncio.sleep(0.01)
                await asyncio.wait_for(child_started(), 3)
                child_pid = json.loads(pid_file.read_text())
                ready.set()
                return proc
            task = None
            try:
                with mock.patch.object(fx_render.Path, "is_file", return_value=True), mock.patch.object(fx_render.asyncio, "create_subprocess_exec", side_effect=local_cli), mock.patch.object(fx_render.config, "FX_RENDER_TIMEOUT_SECONDS", 10 if cancel else 0.05), mock.patch.object(fx_render, "_ACTIVE_PROCESSES", set()):
                    task = asyncio.create_task(fx_render._run_hyperframes(Path(folder), []))
                    await asyncio.wait_for(ready.wait(), 4)
                    if cancel:
                        await asyncio.sleep(0)
                        task.cancel()
                        with self.assertRaises(asyncio.CancelledError):
                            await asyncio.wait_for(task, 4)
                    else:
                        with self.assertRaisesRegex(fx_render.FxRenderError, "渲染超时"):
                            await asyncio.wait_for(task, 4)
                    self.assertEqual(fx_render._ACTIVE_PROCESSES, set())
                self.assertIsNotNone(processes[0].returncode)
                ps = await spawn("ps", "-p", str(child_pid), "-o", "stat=", stdout=asyncio.subprocess.PIPE)
                output, _ = await ps.communicate()
                self.assertTrue(not output.strip() or output.strip().startswith(b"Z"), output.decode())
            finally:
                if task is not None and not task.done():
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)
                for pid in [proc.pid for proc in processes] + ([child_pid] if child_pid else []):
                    try:
                        os.killpg(pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                for proc in processes:
                    await proc.wait()


if __name__ == "__main__":
    unittest.main()
