// The Content Security Policy, defined once and used by the HTML <meta> tag,
// the _headers file for static hosts, and the local dev server.
//
// - No remote scripts, styles, fonts or images: everything is 'self'.
// - connect-src 'self': the app only loads its own files (the face model and
//   WebAssembly files). It cannot talk to any other server.
// - 'wasm-unsafe-eval' allows compiling WebAssembly (MediaPipe and the C2PA
//   SDK). It does NOT allow eval() of JavaScript.

export const CSP_DIRECTIVES: readonly string[] = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self'",
  "img-src 'self' blob:",
  "connect-src 'self'",
  "worker-src 'self'",
  "manifest-src 'self'",
  "font-src 'none'",
  "media-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
];

/** For the <meta> tag (frame-ancestors is not allowed there). */
export const CSP_META = CSP_DIRECTIVES.join('; ');

/** For an HTTP header. */
export const CSP_HEADER = [...CSP_DIRECTIVES, "frame-ancestors 'none'"].join('; ');

export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': CSP_HEADER,
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
};
