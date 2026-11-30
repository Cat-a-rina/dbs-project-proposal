import { ClerkProvider } from "@clerk/nextjs";
import type { Metadata } from "next";
import "./globals.css";

// Design system (index.html "Mini design system" + projectv1's option 3)
// specifies 'Segoe UI', sans-serif -- a system font, no Google Font import
// needed. Geist/Geist Mono were removed so the app doesn't end up with two
// competing typefaces half-applied -- `shadcn init` re-added a Geist import
// here on its own when it ran (its Next.js preset assumes you want it); it's
// been taken back out again for the same reason it was removed originally.
export const metadata: Metadata = {
  title: "Study-Hub",
  description: "A lightweight, ambient study-presence app.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en">
      <body>
        {/* Fixed behind every page (z-index: -1 in globals.css) so the
            app's own content -- including the floating .window-chrome --
            reads as sitting on top of slow-moving water, not as part of
            a flat background color. */}
        <div className="wave-bg" aria-hidden="true">
          <svg className="wave wave-back" viewBox="0 0 2400 200" preserveAspectRatio="none">
            <path d="M0,100 C200,160 400,40 600,100 C800,160 1000,40 1200,100 C1400,160 1600,40 1800,100 C2000,160 2200,40 2400,100 L2400,200 L0,200 Z" />
          </svg>
          <svg className="wave wave-front" viewBox="0 0 2400 200" preserveAspectRatio="none">
            <path d="M0,120 C200,60 400,180 600,120 C800,60 1000,180 1200,120 C1400,60 1600,180 1800,120 C2000,60 2200,180 2400,120 L2400,200 L0,200 Z" />
          </svg>
        </div>
        <ClerkProvider>
          {children}
        </ClerkProvider>
      </body>
    </html>
  );
}