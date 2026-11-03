// Content Security Policy for the pages, sent by proxy.ts with a fresh nonce per request
// (node_modules/next/dist/docs/01-app/02-guides/content-security-policy.md). Next.js reads the nonce from the request's
// CSP header and puts it on its own scripts and styles, so no 'unsafe-inline' is needed in production.
// img-src and connect-src allow only this origin: an injected image or request to another host is not loaded.
export function contentSecurityPolicy(nonce: string, isDev = process.env.NODE_ENV === "development"): string {
  return [
    "default-src 'self'",
    // React needs eval in development only, for its error overlay
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDev ? " 'unsafe-eval'" : ""}`,
    `style-src 'self' ${isDev ? "'unsafe-inline'" : `'nonce-${nonce}'`}`,
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}
