import sys
import unittest
from pathlib import Path

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app.browser_access import TrustedBrowserOriginMiddleware

ORIGIN = 'https://transcribe-chats.pages.dev'


class BrowserAccessTests(unittest.TestCase):
    def setUp(self):
        app = FastAPI()
        app.add_middleware(CORSMiddleware, allow_origins=[ORIGIN], allow_methods=['GET', 'POST'], allow_headers=['*'])
        app.add_middleware(TrustedBrowserOriginMiddleware, allowed_origins=[ORIGIN])
        self.calls = 0

        @app.post('/v1/jobs')
        def create_job():
            self.calls += 1
            return {'job_id': 'synthetic'}

        self.client = TestClient(app)

    def test_hosted_preflight_and_upload_are_allowed(self):
        preflight = self.client.options('/v1/jobs', headers={
            'Origin': ORIGIN, 'Access-Control-Request-Method': 'POST',
            'Access-Control-Request-Headers': 'content-type',
        })
        self.assertEqual(preflight.status_code, 200)
        self.assertEqual(preflight.headers['Access-Control-Allow-Origin'], ORIGIN)
        response = self.client.post('/v1/jobs', headers={'Origin': ORIGIN}, files={'file': ('synthetic.wav', b'synthetic')})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers['Access-Control-Allow-Origin'], ORIGIN)
        self.assertEqual(self.calls, 1)

    def test_untrusted_simple_upload_cannot_start_work(self):
        for origin in ['https://evil.example', 'null', ORIGIN + '.evil.example']:
            response = self.client.post('/v1/jobs', headers={'Origin': origin}, files={'file': ('synthetic.wav', b'synthetic')})
            self.assertEqual(response.status_code, 403)
        self.assertEqual(self.calls, 0)

    def test_local_cli_requests_still_work(self):
        self.assertEqual(self.client.post('/v1/jobs').status_code, 200)
