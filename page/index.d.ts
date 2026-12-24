// SPDX-License-Identifier: Apache-2.0
import type { Browser, BrowserContext, Page } from "playwright-core";

export declare const browser: Browser;
/** Its pages wait 10 seconds for an element, not Playwright's 30, and 30 seconds for a page to load. */
export declare const context: BrowserContext;
/** If several pages are open, the one that navigated last. */
export declare const page: Page;
