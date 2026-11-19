from starlette.responses import JSONResponse


class TrustedBrowserOriginMiddleware:
    """Reject browser requests from sites outside the explicit CORS allowlist.

    CORS alone does not block simple multipart POSTs from executing. CLI and
    Docker health checks without an Origin header continue to work locally.
    """

    def __init__(self, app, allowed_origins):
        self.app = app
        self.allowed_origins = frozenset(allowed_origins)

    async def __call__(self, scope, receive, send):
        if scope['type'] == 'http':
            origins = [value.decode('latin-1') for key, value in scope['headers'] if key == b'origin']
            if origins and (len(origins) != 1 or origins[0] not in self.allowed_origins):
                await JSONResponse({'detail': 'Browser origin is not allowed.'}, status_code=403)(scope, receive, send)
                return
        await self.app(scope, receive, send)
