// Replaced at build time by Vite's `define` (see vite.config.ts).
declare const __NODE_REDFISH_VERSION__: string | undefined;

/** The version of this package, as sent in the default `User-Agent` header. */
export const VERSION: string = typeof __NODE_REDFISH_VERSION__ === 'string' ? __NODE_REDFISH_VERSION__ : '0.0.0-dev';
