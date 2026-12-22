// SPDX-License-Identifier: Apache-2.0
export {
  type FetchDnsLookup,
  type FetchPageOptions,
  type FetchPageResult,
  type FetchProfileAuth,
  fetchPage,
  MAX_FETCH_MAX_BYTES,
} from "./fetch.ts";
export {
  decodeHtmlEntities,
  type ExtractedHtmlDocument,
  extractHtmlDocument,
} from "./markdown.ts";
export {
  BUILT_IN_BLOCK_LISTS,
  createDefaultNavigationPolicyRegistry,
  evaluateNavigationPolicy,
  hostMatchesDomain,
  NAVIGATION_BLOCK_CATEGORIES,
  type NavigationBlockCategory,
  type NavigationPolicy,
  type NavigationPolicyDecision,
  NavigationPolicyRegistry,
  type ResolvedNavigationPolicy,
} from "./policies.ts";
export {
  type FetchErrorMeta,
  type FetchOutputFormat,
  FetchPolicyError,
  type FetchPolicyErrorCode,
  selectCookiesForRequest,
} from "./transport.ts";
