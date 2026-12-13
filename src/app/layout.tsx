import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'SteroidGTM — iMessage GTM Agent (Keiki + Monid)',
  description: 'Open-source iMessage GTM agent: community buyer signals + DM drafting, built on Keiki + Monid',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
          background: '#0b0f17',
          color: '#e5e7eb',
        }}
      >
        {children}
      </body>
    </html>
  );
}
