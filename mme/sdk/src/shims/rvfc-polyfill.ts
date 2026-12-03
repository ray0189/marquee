/**
 * Replaces the `rvfc-polyfill` package that JASSUB imports. That package is GPL-3.0, which MME does not ship; it only
 * polyfills HTMLVideoElement.requestVideoFrameCallback, which every MME target already has natively (Chrome/Edge 83+,
 * Safari 15.4+, Firefox 132+, Android WebView/Chrome). Intentionally empty. Apps bundling the SDK must alias
 * `rvfc-polyfill` to this file (see web/vite.config.ts and mme/sdk/vite.config.ts).
 */
export {};
