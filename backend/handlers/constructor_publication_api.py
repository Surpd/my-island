"""School-only explicit constructor publication, disabled unless opted in."""
from __future__ import annotations

import hashlib
import os
from typing import Any, Callable

from fastapi import APIRouter, Header, HTTPException, Request, Response
from pydantic import BaseModel, Field

from backend.services.constructor_publication import (
    PublicationBlocked, PublicationConflict, preview_publication,
    publish_publication, list_publications, restore_publication, preview_restore, publication_receipt,
    withdraw_week_publication,
)
from backend.services.schedule_experiments import ExperimentNotFound, ExperimentConflict


class PreviewBody(BaseModel):
    scope_kind: str
    expected_revision: int = Field(ge=1)
    week_start: str | None = None


class PublishBody(PreviewBody):
    preview_token: str
    confirmed: bool = False
    operation_id: str | None = Field(default=None, min_length=1, max_length=128)
    recovery_owner: str | None = Field(default=None, min_length=1, max_length=128)


class RestorePreviewBody(BaseModel):
    publication_id: str
    expected_head_revision: int = Field(ge=1)


class RestoreBody(RestorePreviewBody):
    preview_token: str
    confirmed: bool = False
    operation_id: str | None = Field(default=None, min_length=1, max_length=128)
    recovery_owner: str | None = Field(default=None, min_length=1, max_length=128)


class WithdrawBody(BaseModel):
    week_start: str
    expected_head_revision: int = Field(ge=0)
    expected_effective_week_id: str = Field(min_length=1, max_length=256)
    reason: str = Field(min_length=1, max_length=1000)
    operation_id: str = Field(min_length=1, max_length=128)
    confirmed: bool = False


class ResolutionBody(BaseModel):
    expected_revision: int = Field(ge=1)
    lesson_ids: list[str] = Field(min_length=1)


class ResolutionApplyBody(ResolutionBody):
    preview_token: str
    action: str
    reason: str = Field(min_length=1)
    room: str | None = None
    exception_id: str | None = None


class AudienceBulkPreviewBody(BaseModel):
    expected_revision: int = Field(ge=1)
    scope: str
    day: int | None = None
    class_id: str | None = None
    lesson_id: str | None = None


class AudienceBulkApplyBody(AudienceBulkPreviewBody):
    preview_token: str
    reason: str = Field(min_length=1)


def create_constructor_publication_router(
    resolve_stores: Callable[[], tuple[Any, Any]],
    require_school_admin: Callable[[str | None], Any],
    require_school_preview_admin: Callable[[str | None, Request], Any] | None = None,
) -> APIRouter:
    """Caller supplies existing trusted school-session and store adapters.

    resolve_stores returns (directory/source, drafts). A read-only source plus
    separate draft DB is intentionally insufficient for atomic publication.
    """
    router = APIRouter(prefix="/api/admin/schedule/constructor")

    def admin(token: str | None, *, preview_only: bool = False, request: Request | None = None) -> tuple[Any, Any]:
        if os.getenv("MY_ISLAND_CONSOLIDATED_SCHEDULE") != "1":
            raise HTTPException(404, "Constructor publication is disabled")
        actor = (require_school_preview_admin(token, request)
                 if preview_only and request is not None and require_school_preview_admin is not None
                 else require_school_admin(token))
        source, drafts = resolve_stores()
        same = source is drafts or (not source.database_url and not drafts.database_url
                                    and str(source.path) == str(drafts.path))
        if preview_only:
            return source, None if same else drafts
        if not same:
            raise HTTPException(409, "Publication requires one approved transactional school database; split source/draft stores are read-only")
        if isinstance(actor, tuple):
            actor = actor[1] if len(actor) > 1 else actor[0]
        elif isinstance(actor, dict):
            actor = actor.get("id") or actor.get("user_id")
        return drafts, actor

    def call(fn: Callable, *args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except PublicationConflict as error:
            raise HTTPException(409, str(error)) from error
        except ExperimentConflict as error:
            raise HTTPException(409, 'Draft changed; reload before confirming') from error
        except PublicationBlocked as error:
            raise HTTPException(422, error.preview) from error
        except ExperimentNotFound as error:
            raise HTTPException(404, "Constructor draft not found") from error
        except ValueError as error:
            raise HTTPException(422, str(error)) from error
        except Exception as error:
            if getattr(error, "sqlstate", None) in {"40001", "40P01"}:
                raise HTTPException(409, "Concurrent school data changed; review a fresh publication preview") from error
            if getattr(error, "sqlstate", None) == "57014":
                raise HTTPException(504, "Проверка расписания заняла слишком много времени. Повторите её.") from error
            raise

    @router.post("/{draft_id}/publication/preview")
    def preview(draft_id: str, body: PreviewBody, request: Request, x_school_admin_session: str | None = Header(default=None)):
        database, draft_database = admin(x_school_admin_session, preview_only=True, request=request)
        return call(preview_publication, database, draft_id, draft_database=draft_database, **body.model_dump())

    def resolution_stores(token, request: Request | None = None):
        if os.getenv("MY_ISLAND_CONSOLIDATED_SCHEDULE") != "1":
            raise HTTPException(404, "Constructor publication is disabled")
        actor = (require_school_preview_admin(token, request)
                 if request is not None and require_school_preview_admin is not None
                 else require_school_admin(token))
        if isinstance(actor,tuple):actor=actor[1] if len(actor)>1 else actor[0]
        if isinstance(actor,dict):actor=actor.get('id') or actor.get('user_id')
        source,drafts=resolve_stores()
        if getattr(drafts,'read_only',False):raise HTTPException(409,'Draft store is read only')
        return source,drafts,actor

    @router.post('/{draft_id}/resolution/preview')
    def resolution_preview_route(draft_id: str,body:ResolutionBody,request:Request,x_school_admin_session: str|None=Header(default=None)):
        from backend.services.constructor_resolution import resolution_preview
        source,drafts,_=resolution_stores(x_school_admin_session,request)
        return call(resolution_preview,drafts,draft_id,audience_database=source,**body.model_dump())

    @router.post('/{draft_id}/resolution/apply')
    def resolution_apply_route(draft_id: str,body:ResolutionApplyBody,request:Request,x_school_admin_session: str|None=Header(default=None)):
        from backend.services.constructor_resolution import apply_resolution
        source,drafts,actor=resolution_stores(x_school_admin_session,request)
        return call(apply_resolution,drafts,draft_id,audience_database=source,actor_user_id=actor,**body.model_dump())

    @router.post('/{draft_id}/audiences/preview')
    def bulk_audience_preview_route(draft_id: str, body: AudienceBulkPreviewBody, request: Request, x_school_admin_session: str | None = Header(default=None)):
        from backend.services.constructor_resolution import bulk_audience_preview
        source, drafts_override = admin(x_school_admin_session, preview_only=True, request=request)
        drafts = source if drafts_override is None else drafts_override
        if getattr(drafts, "read_only", False):
            raise HTTPException(409, "Draft store is read only")
        return call(bulk_audience_preview,drafts,draft_id,audience_database=source,**body.model_dump())

    @router.post('/{draft_id}/audiences/apply')
    def bulk_audience_apply_route(draft_id: str, body: AudienceBulkApplyBody, request: Request, x_school_admin_session: str | None = Header(default=None)):
        from backend.services.constructor_resolution import apply_bulk_audience
        # A normal signed-in school admin may confirm the one lesson they just
        # reviewed. Existing bulk scopes keep their stronger school-token gate.
        source,drafts,actor=resolution_stores(x_school_admin_session, request if body.scope == 'lesson' else None)
        return call(apply_bulk_audience,drafts,draft_id,audience_database=source,actor_user_id=actor,**body.model_dump())

    @router.get('/publication/{publication_id}/source')
    def published_source_route(publication_id: str,x_school_admin_session: str|None=Header(default=None)):
        from backend.services.constructor_publication import get_published_source
        database,_=admin(x_school_admin_session,preview_only=True)
        return call(get_published_source,database,publication_id)

    def recovery_owner(actor) -> str:
        if actor is None:
            raise HTTPException(403, "School administrator identity required")
        return hashlib.sha256(f"my-island:publication-recovery:v1:{actor}".encode()).hexdigest()

    def command_payload(body: PublishBody | RestoreBody, actor):
        if body.recovery_owner is not None and body.recovery_owner != recovery_owner(actor):
            raise HTTPException(403, "Publication request belongs to another administrator")
        return body.model_dump(exclude={"recovery_owner"})

    @router.get("/publication/recovery-context")
    def recovery_context(response: Response, x_school_admin_session: str | None = Header(default=None)):
        _, actor = admin(x_school_admin_session)
        response.headers["Cache-Control"] = "private, no-store"
        return {"owner": recovery_owner(actor)}

    @router.post("/{draft_id}/publication/publish")
    def publish(draft_id: str, body: PublishBody, x_school_admin_session: str | None = Header(default=None)):
        database, actor = admin(x_school_admin_session)
        return call(publish_publication, database, draft_id, actor_user_id=actor, **command_payload(body, actor))

    @router.get("/{draft_id}/publications")
    def history(draft_id: str, x_school_admin_session: str | None = Header(default=None)):
        database, _ = admin(x_school_admin_session, preview_only=True)
        return call(list_publications, database, draft_id)

    @router.get("/publication/receipts/{operation_id}")
    def receipt(operation_id: str, response: Response, x_school_admin_session: str | None = Header(default=None)):
        database, actor = admin(x_school_admin_session)
        result = call(publication_receipt, database, operation_id, actor)
        if result is None:
            raise HTTPException(404, "Publication receipt not found", headers={"Cache-Control": "private, no-store"})
        response.headers["Cache-Control"] = "private, no-store"
        return result

    @router.post("/publication/restore")
    def restore(body: RestoreBody, x_school_admin_session: str | None = Header(default=None)):
        database, actor = admin(x_school_admin_session)
        return call(restore_publication, database, actor_user_id=actor, **command_payload(body, actor))

    @router.post("/publication/restore/preview")
    def restore_preview(body: RestorePreviewBody, x_school_admin_session: str | None = Header(default=None)):
        database, _ = admin(x_school_admin_session)
        return call(preview_restore, database, **body.model_dump())

    @router.post("/publication/withdraw")
    def withdraw(body: WithdrawBody, response: Response, x_school_admin_session: str | None = Header(default=None)):
        database, actor = admin(x_school_admin_session)
        response.headers["Cache-Control"] = "private, no-store"
        return call(withdraw_week_publication, database, actor_user_id=actor, **body.model_dump())

    @router.post("/publication/{publication_id}/sheet-retry")
    def retry_week_sheet(publication_id: str, x_school_admin_session: str | None = Header(default=None)):
        from backend.services.published_week_sheets import enabled
        database, _ = admin(x_school_admin_session)
        if not enabled():
            raise HTTPException(404, "Weekly Sheets delivery is disabled")
        with database.connection() as connection:
            row = database.execute(connection, """UPDATE published_week_sheet_jobs SET state='pending',next_attempt=0,error_code=NULL
                WHERE publication_id=? AND state IN ('retry','blocked') AND EXISTS(
                    SELECT 1 FROM schedule_publication_heads h WHERE h.scope_key='week:' || published_week_sheet_jobs.week_start
                    AND h.revision=published_week_sheet_jobs.head_revision) RETURNING state""", (publication_id,)).fetchone()
        if not row:
            raise HTTPException(409, "Only a current failed delivery can be retried")
        return {"state": row["state"]}

    return router
