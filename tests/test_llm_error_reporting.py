from __future__ import annotations

import sys
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[1]
BACKEND_DIR = REPO_ROOT / "backend"
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from core.llm_client import LLMError
from api.routers import descriptions


class _FailingLLM:
    is_available = True

    def chat(self, **kwargs):
        async def _gen():
            raise LLMError(
                "authentication_failed",
                "LLM API 认证失败",
                retryable=False,
                status_code=401,
            )
            yield {}  # pragma: no cover - makes this an async generator

        return _gen()


class LlmErrorReportingTests(unittest.IsolatedAsyncioTestCase):
    def test_error_payload_keeps_code_and_message(self):
        info = descriptions._llm_error_payload(
            LLMError("authentication_failed", "LLM API 认证失败", status_code=401)
        )
        self.assertEqual(info["code"], "authentication_failed")
        self.assertIn("认证失败", info["message"])

    def test_summary_prefers_authentication_failure(self):
        summary = descriptions._summarize_llm_errors([
            {"code": "timeout", "message": "超时"},
            {"code": "authentication_failed", "message": "LLM API 认证失败"},
        ])
        self.assertEqual(summary["error_code"], "authentication_failed")
        self.assertEqual(summary["error"], "LLM API 认证失败")

    def test_summary_empty_when_no_errors(self):
        self.assertEqual(
            descriptions._summarize_llm_errors([]),
            {"error_code": "", "error": ""},
        )

    async def test_llm_tags_records_failure_reason(self):
        errors = []
        tags = await descriptions._llm_tags(_FailingLLM(), "a.wav", "描述", errors)
        self.assertEqual(tags, [])
        self.assertEqual(len(errors), 1)
        self.assertEqual(errors[0]["code"], "authentication_failed")
        self.assertIn("认证失败", errors[0]["message"])

    async def test_batch_tags_returns_failure_reason_instead_of_silent_zero(self):
        class _Result:
            def __init__(self, rows=None, one=None):
                self._rows = rows or []
                self._one = one

            def fetchall(self):
                return self._rows

            def fetchone(self):
                return self._one

        class _Cursor:
            def __init__(self):
                self.calls = 0

            def execute(self, sql, params=None):
                self.calls += 1
                if self.calls == 1:
                    return _Result(rows=[{
                        "file_uuid": "u1",
                        "path": "/sounds/a.wav",
                        "filename": "a.wav",
                        "ai_description": "[auto]a.wav",
                    }])
                return _Result(one=(1,))

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        class _DB:
            def get_cursor(self):
                return _Cursor()

            def invalidate_all_tags(self):
                pass

        with (
            mock.patch.object(descriptions, "get_db_manager", return_value=_DB()),
            mock.patch("core.llm_client.get_llm_client", return_value=_FailingLLM()),
            mock.patch.object(descriptions, "_defer_user_index", lambda *a, **k: None),
        ):
            response = await descriptions.batch_generate_tags({"limit": 5})

        self.assertTrue(response["success"])
        self.assertEqual((response["processed"], response["tagged"], response["failed"]), (1, 0, 1))
        self.assertEqual(response["error_code"], "authentication_failed")
        self.assertIn("认证失败", response["error"])
        self.assertEqual(response["remaining"], 1)


if __name__ == "__main__":
    unittest.main()
