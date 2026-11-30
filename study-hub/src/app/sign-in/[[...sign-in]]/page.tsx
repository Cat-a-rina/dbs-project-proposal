import { SignIn } from "@clerk/nextjs";
import { Suspense } from "react";

export default function SignInPage() {
  return (
    <div
      style={{
        display: "flex",
        minHeight: "100vh",
        alignItems: "center",
        justifyContent: "center",
        background: "var(--bg)",
      }}
    >
      <Suspense>
        <SignIn
          appearance={{
            variables: {
              colorPrimary: "#2e2140",
              colorBackground: "#ffffff",
              colorForeground: "#2e2140",
              colorMutedForeground: "#8d7fa0",
              borderRadius: "10px",
              fontFamily: "'Segoe UI', Arial, Helvetica, sans-serif",
            },
            elements: {
              card: {
                border: "2px solid #2e2140",
                boxShadow: "5px 5px 0 0 #6fa8d6",
              },
            },
          }}
        />
      </Suspense>
    </div>
  );
}
