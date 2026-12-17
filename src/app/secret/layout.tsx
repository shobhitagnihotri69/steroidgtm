import type { Metadata } from 'next';

/**
 * The lead console is reachable only by direct link: no public page links to it, and this tells crawlers not to
 * index it or follow its links. page.tsx is a client component, so the metadata has to live in this layout.
 */
export const metadata: Metadata = {
  title: 'SteroidGTM — Lead console',
  robots: { index: false, follow: false, googleBot: { index: false, follow: false } },
};

export default function SecretLayout({ children }: { children: React.ReactNode }) {
  return children;
}
