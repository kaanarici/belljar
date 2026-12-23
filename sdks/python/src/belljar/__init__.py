# SPDX-License-Identifier: Apache-2.0
from __future__ import annotations

from ._generated import (
    CATALOG_ERRORS,
    CATALOG_OP_FIELDS,
    CATALOG_OP_NAMES,
    CatalogClient,
    CatalogTransport,
)
from .client import Belljar, BrowserSession, create_browser
from .errors import BelljarHttpError, CatalogOpError, SessionsLeftOpenError
from .refusals import ActionRefusalError, EgressRefusedError
from .snapshot import Snapshot
from .transport import stop_local_daemon
from .types import (
    CdpCompatibility,
    CdpGrant,
    CdpScope,
    DownloadedFile,
    DownloadEntry,
    HandoffCancelResult,
    HandoffDetection,
    HandoffIntervalSummary,
    HandoffPauseResult,
    HandoffReason,
    HandoffResumeResult,
    HandoffState,
    LiveViewGrant,
    LiveViewMode,
    LoopbackCdpTicket,
    OpenedProfile,
    ProfileMetadata,
    ScreenshotResult,
    SecretHandle,
    TabInfo,
    UploadReceipt,
)

__all__ = [
    "CATALOG_ERRORS",
    "CATALOG_OP_FIELDS",
    "CATALOG_OP_NAMES",
    "ActionRefusalError",
    "Belljar",
    "BelljarHttpError",
    "BrowserSession",
    "CatalogClient",
    "CatalogOpError",
    "CatalogTransport",
    "CdpCompatibility",
    "CdpGrant",
    "CdpScope",
    "DownloadEntry",
    "DownloadedFile",
    "EgressRefusedError",
    "HandoffCancelResult",
    "HandoffDetection",
    "HandoffIntervalSummary",
    "HandoffPauseResult",
    "HandoffReason",
    "HandoffResumeResult",
    "HandoffState",
    "LiveViewGrant",
    "LiveViewMode",
    "LoopbackCdpTicket",
    "OpenedProfile",
    "ProfileMetadata",
    "ScreenshotResult",
    "SecretHandle",
    "SessionsLeftOpenError",
    "Snapshot",
    "TabInfo",
    "UploadReceipt",
    "create_browser",
    "stop_local_daemon",
]
