import { clerkMiddleware, createRouteMatcher } from "@clerk/nextjs/server";

// "/" is public now too -- Guest mode (page.tsx) needs to render for a
// signed-out visitor instead of auth.protect() redirecting them straight
// to Clerk's hosted sign-in before they ever see the app at all. Every
// actual gated action (add a friend, customize an avatar, touch the
// Arena) is still enforced where the real authorization already lives --
// Postgres RLS and the security definer RPCs -- not by this route gate,
// which was never what protected those in the first place.
const isPublicRoute = createRouteMatcher(["/", "/sign-in(.*)", "/sign-up(.*)"]);

export default clerkMiddleware(
  async (auth, req) => {
    if (!isPublicRoute(req)) {
      await auth.protect();
    }
  },
  // Security review finding (resolved): this widened tolerance exists
  // ONLY because this dev machine's own clock is wrong -- a real hosting
  // platform (Vercel or similar) runs on infrastructure with an accurate,
  // NTP-synced clock, which is the entire reason this override existed in
  // the first place. Gated by NODE_ENV instead of applying everywhere, so
  // a production deploy gets Clerk's own tight default tolerance back
  // automatically -- not widening the window a stolen/replayed token
  // stays valid for in an environment that never had the clock problem
  // this was written to work around, without needing to remember to
  // manually revert this before every deploy.
  { clockSkewInMs: process.env.NODE_ENV === "production" ? undefined : 5 * 60 * 1000 },
);

export const config = {
  matcher: [
    "/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)",
    "/(api|trpc)(.*)",
  ],
};
