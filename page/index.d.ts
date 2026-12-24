// SPDX-License-Identifier: Apache-2.0
import type { Browser, BrowserContext, Page } from "playwright-core";

export declare const browser: Browser;
export declare const context: BrowserContext;
/** If several pages are open, the one that navigated last. */
export declare const page: Page;
