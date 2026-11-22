import './globals.css';
import type { Metadata } from 'next';
import PortalSessionStatus from './PortalSessionStatus';

export const metadata: Metadata = {
  title: { default: 'Dinodia V2', template: '%s · Dinodia staff portal' },
  description: 'Native Dinodia V2 foundation',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-[var(--bg)] text-[var(--text)] antialiased"><PortalSessionStatus />{children}</body>
    </html>
  );
}
