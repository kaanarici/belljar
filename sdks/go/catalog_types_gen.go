// SPDX-License-Identifier: Apache-2.0
// Code generated from packages/contracts/src/catalog.ts. DO NOT EDIT.

package belljar

import "context"

const (
	GeneratedCatalogVersion   = "1.1"
	GeneratedCatalogMinClient = "1.0"
	CatalogVersionHeader      = "x-belljar-catalog-version"
	StateHeader               = "x-belljar-state"
	StateHeaderNone           = "none"
	MaxResponseBytes          = 8388608
)

var CatalogOpNames = []string{"snapshot", "watch"}

type CatalogErrorSpec struct {
	Status    int
	Retryable bool
}

var CatalogErrors = map[string]CatalogErrorSpec{
	"unauthenticated":     {Status: 401, Retryable: false},
	"unauthorized":        {Status: 401, Retryable: false},
	"forbidden":           {Status: 403, Retryable: false},
	"not_found":           {Status: 404, Retryable: false},
	"unknown_op":          {Status: 404, Retryable: false},
	"invalid_argument":    {Status: 400, Retryable: false},
	"version_unsupported": {Status: 426, Retryable: false},
	"stale_generation":    {Status: 409, Retryable: false},
	"lease_not_ready":     {Status: 409, Retryable: true},
	"lease_expired":       {Status: 410, Retryable: false},
	"operation_busy":      {Status: 429, Retryable: true},
	"payload_too_large":   {Status: 413, Retryable: false},
	"internal_error":      {Status: 500, Retryable: true},
}

var CatalogOpFields = map[string]map[string]string{
	"snapshot": {
		"MaxNodes":          "maxNodes",
		"MaxTextLength":     "maxTextLength",
		"IncludeText":       "includeText",
		"Interactive":       "interactive",
		"Diff":              "diff",
		"DiffOnly":          "diffOnly",
		"Query":             "query",
		"ResetDiff":         "resetDiff",
		"BudgetTokens":      "budgetTokens",
		"ReadOnly":          "readOnly",
		"Search":            "search",
		"ContextLines":      "contextLines",
		"IncludeProvenance": "includeProvenance",
	},
	"watch": {
		"After":          "after",
		"Limit":          "limit",
		"WaitMs":         "waitMs",
		"PollIntervalMs": "pollIntervalMs",
		"DebounceMs":     "debounceMs",
		"Query":          "query",
		"BudgetTokens":   "budgetTokens",
		"Interactive":    "interactive",
	},
}

type SnapshotCatalogInput struct {
	MaxNodes          *int    `json:"maxNodes,omitempty"`
	MaxTextLength     *int    `json:"maxTextLength,omitempty"`
	IncludeText       *bool   `json:"includeText,omitempty"`
	Interactive       *bool   `json:"interactive,omitempty"`
	Diff              *bool   `json:"diff,omitempty"`
	DiffOnly          *bool   `json:"diffOnly,omitempty"`
	Query             *string `json:"query,omitempty"`
	ResetDiff         *bool   `json:"resetDiff,omitempty"`
	BudgetTokens      *int    `json:"budgetTokens,omitempty"`
	ReadOnly          *bool   `json:"readOnly,omitempty"`
	Search            *string `json:"search,omitempty"`
	ContextLines      *int    `json:"contextLines,omitempty"`
	IncludeProvenance *bool   `json:"includeProvenance,omitempty"`
}

type WatchCatalogInput struct {
	After          *int    `json:"after,omitempty"`
	Limit          *int    `json:"limit,omitempty"`
	WaitMs         *int    `json:"waitMs,omitempty"`
	PollIntervalMs *int    `json:"pollIntervalMs,omitempty"`
	DebounceMs     *int    `json:"debounceMs,omitempty"`
	Query          *string `json:"query,omitempty"`
	BudgetTokens   *int    `json:"budgetTokens,omitempty"`
	Interactive    *bool   `json:"interactive,omitempty"`
}

type CatalogTransport interface {
	TransportKind() string
	Invoke(ctx context.Context, op string, args map[string]any, clientVersion string) (map[string]any, error)
}
