import type { Metadata, Viewport } from 'next';

export const metadata: Metadata = {
  title: 'SteroidGTM — The GTM agent you text (Keiki + Monid)',
  description:
    'Text it a product: $0-first buyer signals, any-AI rubric judging, cents-per-contact enrichment, and human-approved iMessage outreach. Built on Keiki + Monid.',
};

export const viewport: Viewport = {
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#f7f7f5' },
    { media: '(prefers-color-scheme: dark)', color: '#111110' },
  ],
};

/**
 * Pages paint their own surfaces (/ and /secret follow the OS light/dark setting; /console and /simulator are
 * dark). The body uses the Sandbox Radar neutral dark so overscroll and loading never flash a mismatched blue-black.
 */
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          fontFamily: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
          background: '#111110',
          color: '#ececea',
        }}
      >
        {children}
      </body>
    </html>
  );
}
