"""Check whether Google denies anonymous CSV access to the pinned workbook."""
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from backend.services.google_live import GoogleLiveError


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def anonymous_export_denied(spreadsheet_id):
    # Callers validate the pinned destination before invoking this anonymous check.
    # No credentials, cookie processor, redirect following, or body reads are used.
    request = Request(f"https://docs.google.com/spreadsheets/d/{quote(spreadsheet_id, safe='')}/export?format=csv")
    opener = build_opener(ProxyHandler({}), _NoRedirect())
    try:
        with opener.open(request, timeout=10):
            return False
    except HTTPError as error:
        with error:
            if error.code == 401:
                return True
            if error.code not in {301, 302, 303, 307, 308}:
                return False
            destination = urlsplit(error.headers.get("Location", ""))
            return (destination.scheme == "https" and destination.netloc == "accounts.google.com"
                    and destination.path in {"/ServiceLogin", "/v3/signin/identifier", "/signin/v2/identifier"})
    except (URLError, OSError):
        raise GoogleLiveError("Google did not confirm anonymous spreadsheet access") from None
