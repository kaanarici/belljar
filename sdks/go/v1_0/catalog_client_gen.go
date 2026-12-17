// SPDX-License-Identifier: Apache-2.0
// Code generated from packages/contracts/src/catalog.ts (v1.0). DO NOT EDIT.

package v1_0

import "context"

const CatalogClientVersion = "1.0"

type CatalogTransport interface {
	TransportKind() string
	Invoke(ctx context.Context, op string, args map[string]any, clientVersion string) (map[string]any, error)
}

type SnapshotCatalogInput struct {
	MaxNodes      *int    `json:"maxNodes,omitempty"`
	MaxTextLength *int    `json:"maxTextLength,omitempty"`
	IncludeText   *bool   `json:"includeText,omitempty"`
	Interactive   *bool   `json:"interactive,omitempty"`
	Diff          *bool   `json:"diff,omitempty"`
	DiffOnly      *bool   `json:"diffOnly,omitempty"`
	Query         *string `json:"query,omitempty"`
	ResetDiff     *bool   `json:"resetDiff,omitempty"`
	BudgetTokens  *int    `json:"budgetTokens,omitempty"`
	ReadOnly      *bool   `json:"readOnly,omitempty"`
	Search        *string `json:"search,omitempty"`
	ContextLines  *int    `json:"contextLines,omitempty"`
}

type WatchCatalogInput struct {
	After          *int    `json:"after,omitempty"`
	Limit          *int    `json:"limit,omitempty"`
	WaitMs         *int    `json:"waitMs,omitempty"`
	PollIntervalMs *int    `json:"pollIntervalMs,omitempty"`
	DebounceMs     *int    `json:"debounceMs,omitempty"`
	Query          *string `json:"query,omitempty"`
	BudgetTokens   *int    `json:"budgetTokens,omitempty"`
}

type CatalogClient struct {
	transport CatalogTransport
}

func NewCatalogClient(transport CatalogTransport) *CatalogClient {
	return &CatalogClient{transport: transport}
}

func (c *CatalogClient) Snapshot(ctx context.Context, in SnapshotCatalogInput) (map[string]any, error) {
	args := make(map[string]any)
	if in.MaxNodes != nil {
		args["maxNodes"] = *in.MaxNodes
	}
	if in.MaxTextLength != nil {
		args["maxTextLength"] = *in.MaxTextLength
	}
	if in.IncludeText != nil {
		args["includeText"] = *in.IncludeText
	}
	if in.Interactive != nil {
		args["interactive"] = *in.Interactive
	}
	if in.Diff != nil {
		args["diff"] = *in.Diff
	}
	if in.DiffOnly != nil {
		args["diffOnly"] = *in.DiffOnly
	}
	if in.Query != nil {
		args["query"] = *in.Query
	}
	if in.ResetDiff != nil {
		args["resetDiff"] = *in.ResetDiff
	}
	if in.BudgetTokens != nil {
		args["budgetTokens"] = *in.BudgetTokens
	}
	if in.ReadOnly != nil {
		args["readOnly"] = *in.ReadOnly
	}
	if in.Search != nil {
		args["search"] = *in.Search
	}
	if in.ContextLines != nil {
		args["contextLines"] = *in.ContextLines
	}
	return c.transport.Invoke(ctx, "snapshot", args, CatalogClientVersion)
}

func (c *CatalogClient) Watch(ctx context.Context, in WatchCatalogInput) (map[string]any, error) {
	args := make(map[string]any)
	if in.After != nil {
		args["after"] = *in.After
	}
	if in.Limit != nil {
		args["limit"] = *in.Limit
	}
	if in.WaitMs != nil {
		args["waitMs"] = *in.WaitMs
	}
	if in.PollIntervalMs != nil {
		args["pollIntervalMs"] = *in.PollIntervalMs
	}
	if in.DebounceMs != nil {
		args["debounceMs"] = *in.DebounceMs
	}
	if in.Query != nil {
		args["query"] = *in.Query
	}
	if in.BudgetTokens != nil {
		args["budgetTokens"] = *in.BudgetTokens
	}
	return c.transport.Invoke(ctx, "watch", args, CatalogClientVersion)
}
