// Architecture: Active Dinodia module next.config.ts; document its role here while preserving the existing runtime and cross-repository contracts.
import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  agentRules: false,
  reactStrictMode: true,
  reactCompiler: true,
  typedRoutes: true,
  async headers() {
    const headers = [
      {
        key: 'X-Content-Type-Options',
        value: 'nosniff',
      },
      {
        key: 'Referrer-Policy',
        value: 'strict-origin-when-cross-origin',
      },
      {
        key: 'X-Frame-Options',
        value: 'DENY',
      },
      {
        key: 'Content-Security-Policy',
        value:
          "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
      },
      {
        key: 'Permissions-Policy',
        value:
          'accelerometer=(), autoplay=(), camera=(), display-capture=(), fullscreen=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), midi=(), payment=(), picture-in-picture=(), publickey-credentials-get=(), sync-xhr=(), usb=(), xr-spatial-tracking=()',
      },
    ];

    // HSTS only in production to avoid issues on localhost.
    if (process.env.NODE_ENV === 'production') {
      headers.push({
        key: 'Strict-Transport-Security',
        value: 'max-age=63072000; includeSubDomains; preload',
      });
    }

    return [
      {
        source: '/.well-known/apple-app-site-association',
        headers: [
          { key: 'Content-Type', value: 'application/json' },
          { key: 'Cache-Control', value: 'public, max-age=300' },
        ],
      },
      {
        // Company Portal intentionally opens the paired hub on a separate
        // origin. Keep that popup in the opener's browsing-context group so
        // the existing origin-checked, browser-bound postMessage handshake
        // works in browsers enforcing COOP isolation. This exception is only
        // on the installer document, not on APIs or customer pages.
        source: '/installer',
        headers: [
          {
            key: 'Cross-Origin-Opener-Policy',
            value: 'same-origin-allow-popups',
          },
        ],
      },
      {
        source: '/:path((?!api/v2/alexa/oauth/authorize$).*)',
        headers,
      },
      {
        source: '/app/qr',
        headers: [
          { key: 'Cache-Control', value: 'no-store' },
          { key: 'Referrer-Policy', value: 'no-referrer' },
          { key: 'X-Robots-Tag', value: 'noindex, nofollow' },
        ],
      },
      {
        // The Alexa sign-in document sets its own, stricter Content-Security-Policy in the route (script nonce, and the
        // Alexa return addresses in form-action so the hand-back to Alexa is not blocked). It must be the only CSP on that
        // response, so it gets every other security header but not the site-wide CSP.
        source: '/api/v2/alexa/oauth/authorize',
        headers: headers.filter((header) => header.key !== 'Content-Security-Policy'),
      },
    ];
  },
};

export default nextConfig;
