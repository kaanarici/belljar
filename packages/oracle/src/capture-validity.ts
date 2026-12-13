// SPDX-License-Identifier: Apache-2.0
export type EvidenceStatus = "valid" | "missing" | "invalid" | "unavailable";

export interface EvidenceValidityEntry {
  observation: string;
  referenceStatus: EvidenceStatus;
  candidateStatus: EvidenceStatus;
  code?: "missing_evidence" | "invalid_capture";
  detail?: string;
}

import type { OracleCapture } from "./server.ts";

function isTlsValid(capture: OracleCapture): boolean {
  const hello = capture.documentRequest?.tlsClientHello;
  return Boolean(hello && typeof hello.ja4 === "string" && hello.ja4.length > 0);
}

function isHttpValid(capture: OracleCapture): boolean {
  return Boolean(capture.documentRequest && capture.fetchRequest);
}

function isGeometryValid(capture: OracleCapture): boolean {
  const s = capture.inPage.screen;
  const d = capture.inPage.display;
  return (
    s.width > 0 &&
    s.height > 0 &&
    s.availWidth > 0 &&
    s.availHeight > 0 &&
    s.innerWidth > 0 &&
    s.innerHeight > 0 &&
    s.outerWidth > 0 &&
    s.outerHeight > 0 &&
    d.outerGeInner === true &&
    d.availLeScreen === true
  );
}

function hasWorkAreaInset(capture: OracleCapture): boolean {
  const s = capture.inPage.screen;
  return (
    capture.inPage.display.screenHasWorkArea === true && (s.availHeight < s.height || s.availWidth < s.width)
  );
}

export function evaluateCaptureValidity(
  reference: OracleCapture,
  candidate: OracleCapture,
): {
  validity: EvidenceValidityEntry[];
  validityFailures: EvidenceValidityEntry[];
  excludedObservations: Set<string>;
  unavailableObservations: Set<string>;
} {
  const validity: EvidenceValidityEntry[] = [];
  const excludedObservations = new Set<string>();
  const unavailableObservations = new Set<string>();

  const refTls = isTlsValid(reference);
  const candTls = isTlsValid(candidate);
  validity.push({
    observation: "tls",
    referenceStatus: refTls ? "valid" : "missing",
    candidateStatus: candTls ? "valid" : "missing",
    ...(!refTls || !candTls
      ? {
          code: "missing_evidence" as const,
          detail:
            !refTls && !candTls
              ? "TLS ClientHello missing on both reference and candidate"
              : !refTls
                ? "TLS ClientHello missing on reference"
                : "TLS ClientHello missing on candidate",
        }
      : {}),
  });
  if (!refTls && !candTls) {
    excludedObservations.add("tls");
  }

  const refHttp = isHttpValid(reference);
  const candHttp = isHttpValid(candidate);
  validity.push({
    observation: "http",
    referenceStatus: refHttp ? "valid" : "missing",
    candidateStatus: candHttp ? "valid" : "missing",
    ...(!refHttp || !candHttp
      ? {
          code: "missing_evidence" as const,
          detail: "HTTP documentRequest or fetchRequest missing",
        }
      : {}),
  });
  if (!refHttp && !candHttp) {
    excludedObservations.add("http");
  }

  const refGeom = isGeometryValid(reference);
  const candGeom = isGeometryValid(candidate);
  validity.push({
    observation: "geometry",
    referenceStatus: refGeom ? "valid" : "invalid",
    candidateStatus: candGeom ? "valid" : "invalid",
    ...(!refGeom || !candGeom
      ? {
          code: "invalid_capture" as const,
          detail:
            !refGeom && !candGeom
              ? "viewport/screen geometry invalid on both reference and candidate"
              : !refGeom
                ? "viewport/screen geometry invalid on reference"
                : "viewport/screen geometry invalid on candidate",
        }
      : {}),
  });
  if (!refGeom && !candGeom) {
    excludedObservations.add("geometry");
  }

  checkServiceWorker(reference, candidate, validity, excludedObservations, unavailableObservations);

  const refFocus = reference.inPage.display.documentHasFocus === true;
  const candFocus = candidate.inPage.display.documentHasFocus === true;
  validity.push({
    observation: "documentFocus",
    referenceStatus: refFocus ? "valid" : "invalid",
    candidateStatus: candFocus ? "valid" : "invalid",
    ...(!refFocus || !candFocus
      ? {
          code: "invalid_capture" as const,
          detail: !candFocus
            ? "candidate document.hasFocus() returned false"
            : "reference document.hasFocus() returned false",
        }
      : {}),
  });
  if (!refFocus && !candFocus) {
    excludedObservations.add("documentFocus");
  }

  const refWorkArea = hasWorkAreaInset(reference);
  const candWorkArea = hasWorkAreaInset(candidate);
  validity.push({
    observation: "screenWorkArea",
    referenceStatus: refWorkArea ? "valid" : "invalid",
    candidateStatus: candWorkArea ? "valid" : "invalid",
    ...(!refWorkArea || !candWorkArea
      ? {
          code: "invalid_capture" as const,
          detail: !candWorkArea
            ? "candidate screen.availHeight is not less than screen.height (noTaskbar)"
            : "reference screen.availHeight is not less than screen.height (noTaskbar)",
        }
      : {}),
  });
  if (!refWorkArea && !candWorkArea) {
    excludedObservations.add("screenWorkArea");
  }

  const refWebgl = reference.inPage.graphics.webgl1Present || reference.inPage.graphics.webgl2Present;
  const candWebgl = candidate.inPage.graphics.webgl1Present || candidate.inPage.graphics.webgl2Present;
  validity.push({
    observation: "webgl",
    referenceStatus: refWebgl ? "valid" : "unavailable",
    candidateStatus: candWebgl ? "valid" : "unavailable",
    ...(!refWebgl && !candWebgl
      ? { detail: "WebGL unavailable on both reference and candidate (excluded from matched count)" }
      : {}),
  });
  if (!refWebgl && !candWebgl) {
    unavailableObservations.add("webgl");
  }

  const validityFailures = validity.filter((v) => v.code !== undefined);
  return { validity, validityFailures, excludedObservations, unavailableObservations };
}

function checkServiceWorker(
  reference: OracleCapture,
  candidate: OracleCapture,
  validity: EvidenceValidityEntry[],
  excludedObservations: Set<string>,
  unavailableObservations: Set<string>,
) {
  const refSwSupported = reference.inPage.capabilities.serviceWorkerSupported;
  const candSwSupported = candidate.inPage.capabilities.serviceWorkerSupported;
  const refSwUa = reference.inPage.capabilities.serviceWorkerUserAgent;
  const candSwUa = candidate.inPage.capabilities.serviceWorkerUserAgent;
  const refSwStatus: EvidenceStatus = !refSwSupported
    ? "unavailable"
    : typeof refSwUa === "string" && refSwUa.length > 0
      ? "valid"
      : "missing";
  const candSwStatus: EvidenceStatus = !candSwSupported
    ? "unavailable"
    : typeof candSwUa !== "string" || candSwUa.length === 0
      ? "missing"
      : candSwUa.includes("HeadlessChrome")
        ? "invalid"
        : "valid";
  let swCode: "missing_evidence" | "invalid_capture" | undefined;
  let swDetail: string | undefined;
  if (candSwStatus === "invalid") {
    swCode = "invalid_capture";
    swDetail = "candidate ServiceWorkerGlobalScope reported HeadlessChrome";
  } else if (refSwStatus === "missing" || candSwStatus === "missing") {
    swCode = "missing_evidence";
    swDetail = "ServiceWorkerGlobalScope userAgent missing";
  }
  validity.push({
    observation: "serviceWorkerUserAgent",
    referenceStatus: refSwStatus,
    candidateStatus: candSwStatus,
    ...(swCode ? { code: swCode, detail: swDetail } : {}),
  });
  if (refSwStatus === "missing" && candSwStatus === "missing") {
    excludedObservations.add("serviceWorkerUserAgent");
  } else if (refSwStatus === "unavailable" && candSwStatus === "unavailable") {
    unavailableObservations.add("serviceWorkerUserAgent");
  }
}
