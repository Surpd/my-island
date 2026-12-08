from __future__ import annotations

import argparse
import json
import secrets
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import parse_qs, urlparse

from backend.config import get_settings
from backend.services.google_contract import missing_classroom_read_scopes
from backend.scripts.classroom_access_check import check
from backend.services.google_live import GoogleLiveError, GoogleTokenStore, exchange_code
from backend.services.google_oauth import build_google_authorization_url, google_config


EXPECTED_ACCOUNT = "antischool.island@gmail.com"


class CallbackHandler(BaseHTTPRequestHandler):
    result: dict[str, str] = {}
    expected_state = ""

    def do_GET(self) -> None:  # noqa: N802
        query = parse_qs(urlparse(self.path).query)
        if query.get("state", [""])[0] != self.expected_state:
            CallbackHandler.result = {"error": "oauth_state_mismatch"}
        elif query.get("error"):
            CallbackHandler.result = {"error": query["error"][0]}
        elif query.get("code", [""])[0]:
            CallbackHandler.result = {"code": query["code"][0]}
        else:
            CallbackHandler.result = {"error": "oauth_callback_missing_code"}
        body = b"Google OAuth callback received. You can return to the terminal."
        self.send_response(200 if "code" in CallbackHandler.result else 400)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format: str, *args: object) -> None:
        return


def _callback_server(redirect_uri: str, state: str) -> HTTPServer:
    parsed = urlparse(redirect_uri)
    if parsed.scheme != "http" or parsed.hostname not in {"localhost", "127.0.0.1"}:
        raise GoogleLiveError("Local smoke test requires an http://localhost redirect URI")
    port = parsed.port or 80
    CallbackHandler.result = {}
    CallbackHandler.expected_state = state
    return HTTPServer((parsed.hostname, port), CallbackHandler)


def _authorize(config: object) -> dict[str, object]:
    state = secrets.token_urlsafe(32)
    redirect_uri = getattr(config, "redirect_uri", None)
    if not redirect_uri:
        raise GoogleLiveError("GOOGLE_OAUTH_REDIRECT_URI is required")
    server = _callback_server(redirect_uri, state)
    url = build_google_authorization_url(get_settings(), state, prompt="consent", integration="classroom")
    print("Open this URL in a browser and authorize antischool.island@gmail.com:", flush=True)
    print(url, flush=True)
    while not CallbackHandler.result:
        server.handle_request()
    print("OAuth callback received; exchanging code server-side.", flush=True)
    server.server_close()
    result = CallbackHandler.result
    if "error" in result:
        raise GoogleLiveError(result["error"])
    return exchange_code(config, result["code"])


def run(reauthorize: bool) -> int:
    settings = get_settings()
    config = google_config(settings)
    if not config.oauth_ready:
        raise GoogleLiveError("Google OAuth client configuration is incomplete")
    store = GoogleTokenStore(credential_key="classroom")
    token = _authorize(config) if reauthorize else store.load()
    if not token or not token.get("refresh_token"):
        raise GoogleLiveError("Run with --reauthorize to connect the school account")
    if missing_classroom_read_scopes(set(str(token.get("scope", "")).split())):
        raise GoogleLiveError("Classroom consent is incomplete; reconnect the school account")
    report = check(config, EXPECTED_ACCOUNT, token)
    if reauthorize:
        store.save(token)
    print(json.dumps(report))
    return 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Local, read-only Google Classroom smoke test")
    parser.add_argument("--reauthorize", action="store_true", help="explicitly start one new consent flow; normal runs reuse the ignored local refresh token")
    try:
        raise SystemExit(run(parser.parse_args().reauthorize))
    except (GoogleLiveError, ValueError) as error:
        print(f"Google smoke test blocked: {error}", file=sys.stderr)
        raise SystemExit(1) from error
