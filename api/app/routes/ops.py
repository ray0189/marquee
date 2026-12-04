"""Advanced settings (admin + the viewer's read-only playback defaults) and server monitoring."""

import re

from fastapi import APIRouter, Depends, HTTPException
from pydantic import ValidationError

from .. import advanced, audit, monitor
from ..deps import require_admin, require_link

router = APIRouter(dependencies=[Depends(require_admin)])  # mounted at /api/admin
viewer = APIRouter()  # mounted at /api

_LANG = re.compile(r"^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$")


def _errors(e: ValidationError) -> list[dict]:
    return [{"path": ".".join(str(p) for p in err["loc"]), "message": err["msg"]} for err in e.errors()]


@router.get("/advanced")
async def get_advanced():
    cur = await advanced.get()
    return {**cur.model_dump(), "restart_required_fields": sorted(advanced.RESTART_REQUIRED)}


@router.get("/advanced/meta")
async def advanced_meta():
    return {"sections": advanced.field_metadata(), "restart_required_fields": sorted(advanced.RESTART_REQUIRED)}


@router.put("/advanced")
async def put_advanced(body: dict):
    """Partial or full update: {"playback": {...}, "runtime": {...}}. Unknown sections or fields are refused
    (a typo must not be silently dropped). Returns the saved value and which changed fields need a restart."""
    unknown = [s for s in body if s not in advanced.SECTIONS]
    for s, model in advanced.SECTIONS.items():
        part = body.get(s)
        if part is None:
            continue
        if not isinstance(part, dict):
            unknown.append(s)
            continue
        unknown += [f"{s}.{k}" for k in part if k not in model.model_fields]
    if unknown:
        raise HTTPException(422, {"code": "UNKNOWN_FIELD", "message": f"Unknown setting(s): {', '.join(sorted(unknown))}", "fields": sorted(unknown)})
    old = await advanced.get()
    merged = old.model_dump()
    for s in advanced.SECTIONS:
        merged[s].update(body.get(s) or {})
    try:
        new = advanced.Advanced(**merged)
    except ValidationError as e:
        raise HTTPException(422, {"code": "INVALID", "message": "Some values are out of range.", "errors": _errors(e)})
    lang = new.playback.preferred_audio_language
    if not _LANG.match(lang):
        raise HTTPException(422, {"code": "INVALID", "message": "Preferred audio language must be a language code such as en or pt-BR.",
                                  "errors": [{"path": "playback.preferred_audio_language", "message": "not a language code"}]})
    changed = advanced.changed_paths(old, new)
    await advanced.put(new)
    if changed:
        await audit.record("advanced_settings_changed", detail=", ".join(changed))
    return {**new.model_dump(), "changed": changed, "restart_required": [c for c in changed if c in advanced.RESTART_REQUIRED]}


@router.post("/advanced/reset")
async def reset_advanced(section: str | None = None):
    """Reset everything (no section) or one section ("playback" / "runtime") to the defaults."""
    old = await advanced.get()
    if section is None:
        new = await advanced.reset()
    elif section in advanced.SECTIONS:
        new = await advanced.reset_section(section)
    else:
        raise HTTPException(422, {"code": "UNKNOWN_SECTION", "message": f"No section {section!r}"})
    changed = advanced.changed_paths(old, new)
    await audit.record("advanced_settings_reset", detail=section or "all")
    return {**new.model_dump(), "changed": changed, "restart_required": [c for c in changed if c in advanced.RESTART_REQUIRED]}


@router.get("/monitor")
async def monitor_snapshot():
    return await monitor.snapshot()


@viewer.get("/playback/defaults", dependencies=[Depends(require_link)])
async def playback_defaults():
    """The owner's playback defaults (non-sensitive). Runtime settings are never exposed to viewers."""
    return (await advanced.get()).playback.model_dump()
