/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as activity from "../activity.js";
import type * as ai from "../ai.js";
import type * as auth from "../auth.js";
import type * as crons from "../crons.js";
import type * as customers from "../customers.js";
import type * as dashboard from "../dashboard.js";
import type * as events from "../events.js";
import type * as http from "../http.js";
import type * as lookbooks from "../lookbooks.js";
import type * as notifications from "../notifications.js";
import type * as orderRequests from "../orderRequests.js";
import type * as orders from "../orders.js";
import type * as platformStats from "../platformStats.js";
import type * as rateLimits from "../rateLimits.js";
import type * as reviews from "../reviews.js";
import type * as sessionLock from "../sessionLock.js";
import type * as settings from "../settings.js";
import type * as templates from "../templates.js";
import type * as videoCalls from "../videoCalls.js";
import type * as whatsapp from "../whatsapp.js";
import type * as wishlist from "../wishlist.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  activity: typeof activity;
  ai: typeof ai;
  auth: typeof auth;
  crons: typeof crons;
  customers: typeof customers;
  dashboard: typeof dashboard;
  events: typeof events;
  http: typeof http;
  lookbooks: typeof lookbooks;
  notifications: typeof notifications;
  orderRequests: typeof orderRequests;
  orders: typeof orders;
  platformStats: typeof platformStats;
  rateLimits: typeof rateLimits;
  reviews: typeof reviews;
  sessionLock: typeof sessionLock;
  settings: typeof settings;
  templates: typeof templates;
  videoCalls: typeof videoCalls;
  whatsapp: typeof whatsapp;
  wishlist: typeof wishlist;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {
  rateLimiter: import("@convex-dev/rate-limiter/_generated/component.js").ComponentApi<"rateLimiter">;
};
