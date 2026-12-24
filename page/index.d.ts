// SPDX-License-Identifier: Apache-2.0
import type { Browser, BrowserContext, Page } from "playwright-core";

export declare const browser: Browser;
export declare const context: BrowserContext;
/** With several open, the one that went somewhere last. */
export declare const page: Page;
