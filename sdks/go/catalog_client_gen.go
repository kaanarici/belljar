// SPDX-License-Identifier: Apache-2.0
// Code generated from packages/contracts/src/catalog.ts (v1.1). DO NOT EDIT.

package belljar

import "context"

const CatalogClientVersion = "1.1"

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
	if in.IncludeProvenance != nil {
		args["includeProvenance"] = *in.IncludeProvenance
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
	if in.Interactive != nil {
		args["interactive"] = *in.Interactive
	}
	return c.transport.Invoke(ctx, "watch", args, CatalogClientVersion)
}
