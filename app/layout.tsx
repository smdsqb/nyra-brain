import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Nyra Brain — test harness",
  description: "Cloud intelligence test harness for Nyra smart glasses (Gemini Live API)",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
