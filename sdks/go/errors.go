// SPDX-License-Identifier: Apache-2.0

package belljar

import "fmt"

type HTTPError struct {
	Status       int
	Code         string
	Retryable    bool
	Reason       string
	RetryAfterMs *int
	RequestID    string
	Message      string
	// Cause is why nothing came back, such as context.Canceled.
	Cause error
	// Not a byte of it was written, on any connection.
	isUnsent bool
}

func (e *HTTPError) Unwrap() error {
	return e.Cause
}

func (e *HTTPError) Error() string {
	detail := e.Message
	if detail == "" {
		if e.Reason != "" {
			detail = fmt.Sprintf("%s: %s", e.Code, e.Reason)
		} else {
			detail = e.Code
		}
	}
	return fmt.Sprintf("%s (HTTP %d)", detail, e.Status)
}

// EgressRefusedError means the session's allow-list refused a navigation.
type EgressRefusedError struct {
	URL    string
	Reason string
	Detail string
}

func (e *EgressRefusedError) Error() string {
	if e.Detail != "" {
		return e.Detail
	}
	return fmt.Sprintf("navigation to %s refused: %s", e.URL, e.Reason)
}

type CatalogOpError struct {
	HTTPError
}

func (e *CatalogOpError) Unwrap() error {
	return &e.HTTPError
}

func NewCatalogOpError(code, reason string, status *int, retryable *bool, retryAfterMs *int, requestID, message string) *CatalogOpError {
	spec, ok := CatalogErrors[code]
	if !ok {
		spec = CatalogErrorSpec{Status: 500, Retryable: false}
	}
	st := spec.Status
	if status != nil {
		st = *status
	}
	ret := spec.Retryable
	if retryable != nil {
		ret = *retryable
	}
	return &CatalogOpError{
		HTTPError: HTTPError{
			Status:       st,
			Code:         code,
			Retryable:    ret,
			Reason:       reason,
			RetryAfterMs: retryAfterMs,
			RequestID:    requestID,
			Message:      message,
		},
	}
}
