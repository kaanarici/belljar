# SPDX-License-Identifier: Apache-2.0
from __future__ import annotations

import hashlib
from dataclasses import dataclass, field
from typing import Any, Literal

HandoffReason = Literal["interactive_challenge", "auth_required", "security_block", "manual"]
HandoffState = Literal["active", "paused_for_human", "resumed"]
LiveViewMode = Literal["watch", "interactive"]
CdpScope = Literal["cdp_owner", "cdp_observer"]
CdpCompatibility = Literal["quiet", "playwright"]


def detect_image_format(data: bytes) -> tuple[str, str]:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png", "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "jpeg", "image/jpeg"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp", "image/webp"
    return "unknown", "application/octet-stream"


def _redact_url_token(raw_url: str) -> str:
    if "#token=" in raw_url:
        base, _ = raw_url.split("#token=", 1)
        return f"{base}#token=[REDACTED]"
    if "ticket=" in raw_url:
        base, _ = raw_url.split("ticket=", 1)
        return f"{base}ticket=[REDACTED]"
    return raw_url


@dataclass(frozen=True)
class TabInfo:
    target_id: str
    url: str
    title: str
    active: bool
    opener_id: str | None = None

    @classmethod
    def from_wire(cls, raw: dict[str, Any]) -> TabInfo:
        opener = raw.get("openerId")
        return cls(
            target_id=str(raw["targetId"]),
            url=str(raw.get("url", "")),
            title=str(raw.get("title", "")),
            active=bool(raw.get("active", False)),
            opener_id=str(opener) if isinstance(opener, str) and opener else None,
        )


@dataclass(frozen=True)
class ScreenshotResult:
    data: bytes = field(repr=False)
    format: str
    mime_type: str
    bytes: int
    sha256: str
    meta: dict[str, Any] = field(default_factory=dict)

    def __bytes__(self) -> bytes:
        return self.data

    @classmethod
    def from_bytes(cls, data: bytes, *, meta: dict[str, Any] | None = None) -> ScreenshotResult:
        fmt, mime_type = detect_image_format(data)
        return cls(
            data=data,
            format=fmt,
            mime_type=mime_type,
            bytes=len(data),
            sha256=hashlib.sha256(data).hexdigest(),
            meta=dict(meta) if isinstance(meta, dict) else {},
        )


@dataclass(frozen=True)
class HandoffDetection:
    needed: bool
    url: str
    kind: str | None = None
    reason: str | None = None
    outcome: str | None = None
    signal: str | None = None

    @classmethod
    def from_wire(cls, raw: dict[str, Any]) -> HandoffDetection:
        return cls(
            needed=bool(raw.get("needed", False)),
            url=str(raw.get("url", "")),
            kind=str(raw["kind"]) if isinstance(raw.get("kind"), str) else None,
            reason=str(raw["reason"]) if isinstance(raw.get("reason"), str) else None,
            outcome=str(raw["outcome"]) if isinstance(raw.get("outcome"), str) else None,
            signal=str(raw["signal"]) if isinstance(raw.get("signal"), str) else None,
        )


@dataclass(frozen=True)
class HandoffIntervalSummary:
    writer: str
    writes: int
    outcome: str

    @classmethod
    def from_wire(cls, raw: dict[str, Any]) -> HandoffIntervalSummary:
        return cls(
            writer=str(raw["writer"]),
            writes=int(raw.get("writes", 0)),
            outcome=str(raw.get("outcome", "")),
        )


@dataclass(frozen=True)
class HandoffPauseResult:
    state: str

    @classmethod
    def from_wire(cls, raw: dict[str, Any]) -> HandoffPauseResult:
        return cls(state=str(raw["state"]))


@dataclass(frozen=True)
class HandoffResumeResult:
    state: str
    turn: int | None = None
    interval: HandoffIntervalSummary | None = None
    snapshot: dict[str, Any] | None = None

    @classmethod
    def from_wire(cls, raw: dict[str, Any]) -> HandoffResumeResult:
        raw_interval = raw.get("interval")
        interval = HandoffIntervalSummary.from_wire(raw_interval) if isinstance(raw_interval, dict) else None
        raw_turn = raw.get("turn")
        turn = int(raw_turn) if isinstance(raw_turn, int) and not isinstance(raw_turn, bool) else None
        raw_snap = raw.get("snapshot")
        snapshot = dict(raw_snap) if isinstance(raw_snap, dict) else None
        return cls(
            state=str(raw["state"]),
            turn=turn,
            interval=interval,
            snapshot=snapshot,
        )


@dataclass(frozen=True)
class HandoffCancelResult:
    state: str

    @classmethod
    def from_wire(cls, raw: dict[str, Any]) -> HandoffCancelResult:
        return cls(state=str(raw["state"]))


@dataclass(frozen=True)
class DownloadEntry:
    """A finished download. ``filename`` is unique; ``suggested_filename`` is what the site called it."""

    filename: str
    bytes: int
    suggested_filename: str
    sha256: str
    url: str

    @classmethod
    def from_wire(cls, raw: dict[str, Any]) -> DownloadEntry:
        return cls(
            filename=str(raw["filename"]),
            bytes=int(raw["bytes"]),
            suggested_filename=str(raw["suggestedFilename"]),
            sha256=str(raw["sha256"]),
            url=str(raw["url"]),
        )


@dataclass(frozen=True)
class DownloadedFile:
    """A download that was fetched: its content in ``data``, or in the file at ``path``."""

    filename: str
    bytes: int
    sha256: str
    data: bytes | None = field(default=None, repr=False)
    path: str | None = None


@dataclass(frozen=True)
class UploadReceipt:
    upload_id: str
    filename: str
    path: str
    bytes: int
    sha256: str

    @classmethod
    def from_wire(cls, raw: dict[str, Any]) -> UploadReceipt:
        return cls(
            upload_id=str(raw["uploadId"]),
            filename=str(raw["filename"]),
            path=str(raw["path"]),
            bytes=int(raw.get("bytes", 0)),
            sha256=str(raw["sha256"]),
        )


@dataclass(frozen=True)
class OpenedProfile:
    """The saved login a session was opened with. Version 0 has never been saved."""

    name: str
    version: int

    @property
    def is_new(self) -> bool:
        """Whether nothing was saved under this name yet, so the session began empty."""
        return self.version == 0


@dataclass(frozen=True)
class SecretHandle:
    """A registered secret, without its value."""

    name: str
    allowed_origins: tuple[str, ...]
    type: str = "literal"

    @classmethod
    def from_wire(cls, raw: dict[str, Any]) -> SecretHandle:
        origins = tuple(str(origin) for origin in raw["allowedOrigins"])
        return cls(name=str(raw["name"]), allowed_origins=origins, type=str(raw.get("type", "literal")))


@dataclass(frozen=True)
class ProfileMetadata:
    principal_id: str
    profile_id: str
    version: int
    key_id: str
    algorithm: str
    allowed_origins: tuple[str, ...]
    created_at_ms: int
    updated_at_ms: int
    expires_at_ms: int | None = None
    revoked_at_ms: int | None = None

    @classmethod
    def from_wire(cls, raw: dict[str, Any]) -> ProfileMetadata:
        raw_origins = raw.get("allowedOrigins")
        origins = tuple(str(o) for o in raw_origins) if isinstance(raw_origins, list) else ()
        exp = raw.get("expiresAtMs")
        rev = raw.get("revokedAtMs")
        return cls(
            principal_id=str(raw["principalId"]),
            profile_id=str(raw["profileId"]),
            version=int(raw["version"]),
            key_id=str(raw["keyId"]),
            algorithm=str(raw["algorithm"]),
            allowed_origins=origins,
            created_at_ms=int(raw["createdAtMs"]),
            updated_at_ms=int(raw["updatedAtMs"]),
            expires_at_ms=int(exp) if isinstance(exp, (int, float)) else None,
            revoked_at_ms=int(rev) if isinstance(rev, (int, float)) else None,
        )


@dataclass(frozen=True)
class LiveViewGrant:
    grant_id: str
    scope: str
    mode: str
    capability: str
    generation: int
    expires_at_ms: int
    page_url: str
    url: str = field(repr=False)
    stream_url: str
    frame_url: str
    input_url: str
    live_path: str
    stream_path: str
    frame_path: str
    input_path: str
    token: str = field(repr=False)
    headers: dict[str, str] = field(repr=False)

    def __repr__(self) -> str:
        return (
            f"LiveViewGrant(grant_id={self.grant_id!r}, scope={self.scope!r}, mode={self.mode!r}, "
            f"capability={self.capability!r}, generation={self.generation!r}, "
            f"expires_at_ms={self.expires_at_ms!r}, page_url={self.page_url!r}, "
            f"url={_redact_url_token(self.url)!r}, stream_url={self.stream_url!r}, "
            f"frame_url={self.frame_url!r}, input_url={self.input_url!r})"
        )


@dataclass(frozen=True)
class LoopbackCdpTicket:
    token: str = field(repr=False)
    expires_at_ms: int
    discovery_url: str = field(repr=False)
    ws_url: str = field(repr=False)

    def __repr__(self) -> str:
        return (
            f"LoopbackCdpTicket(expires_at_ms={self.expires_at_ms!r}, "
            f"discovery_url={_redact_url_token(self.discovery_url)!r}, "
            f"ws_url={_redact_url_token(self.ws_url)!r})"
        )

    @classmethod
    def from_wire(cls, raw: dict[str, Any]) -> LoopbackCdpTicket:
        return cls(
            token=str(raw["token"]),
            expires_at_ms=int(raw["expiresAtMs"]),
            discovery_url=str(raw["discoveryUrl"]),
            ws_url=str(raw["wsUrl"]),
        )


@dataclass(frozen=True)
class CdpGrant:
    grant_id: str
    scope: str
    capability: str
    generation: int
    expires_at_ms: int
    cdp_base_url: str
    discovery_url: str
    ws_url: str
    cdp_base_path: str
    discovery_path: str
    ws_path: str
    token: str = field(repr=False)
    headers: dict[str, str] = field(repr=False)
    ticket: LoopbackCdpTicket | None = None

    def __repr__(self) -> str:
        return (
            f"CdpGrant(grant_id={self.grant_id!r}, scope={self.scope!r}, "
            f"capability={self.capability!r}, generation={self.generation!r}, "
            f"expires_at_ms={self.expires_at_ms!r}, discovery_url={self.discovery_url!r}, "
            f"ws_url={self.ws_url!r}, ticket={self.ticket!r})"
        )
