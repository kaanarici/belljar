// SPDX-License-Identifier: Apache-2.0
export {
  DEFAULT_FETCH_MAX_BYTES,
  DEFAULT_FETCH_MAX_REDIRECTS,
  DEFAULT_FETCH_TIMEOUT_MS,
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
  htmlToMarkdown,
  htmlToText,
} from "./markdown.ts";
export {
  BUILT_IN_BLOCK_LISTS,
  BUILTIN_NAVIGATION_POLICIES,
  createDefaultNavigationPolicyRegistry,
  evaluateNavigationPolicy,
  hostMatchesDomain,
  NAVIGATION_BLOCK_CATEGORIES,
  type NavigationBlockCategory,
  type NavigationPolicy,
  type NavigationPolicyDecision,
  NavigationPolicyRegistry,
  type ResolvedNavigationPolicy,
  resolveNavigationPolicy,
} from "./policies.ts";
export {
  type FetchErrorMeta,
  type FetchOutputFormat,
  FetchPolicyError,
  type FetchPolicyErrorCode,
  selectCookiesForRequest,
} from "./transport.ts";
