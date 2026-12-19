/** @type {import('next').NextConfig} */
const nextConfig = {
  // Browsers and crawlers that ask for /favicon.ico directly get the app icon (src/app/icon.svg) instead of a 404.
  async rewrites() {
    return [{ source: '/favicon.ico', destination: '/icon.svg' }];
  },
};

export default nextConfig;
