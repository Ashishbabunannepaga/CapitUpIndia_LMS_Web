import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { LEGAL_ENTITY_NAME } from "@/lib/legal-entity";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: {
    default: "CapitUp India LMS",
    template: "%s · CapitUp India LMS",
  },
  description: "Insurance lead management and policy renewal CRM for CapitUp India.",
  applicationName: "CapitUp India LMS",
  publisher: LEGAL_ENTITY_NAME,
  authors: [{ name: LEGAL_ENTITY_NAME }],
  robots: { index: false, follow: false },
  icons: { apple: "/apple-touch-icon.png" },
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en-IN" className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}>
      <body className="min-h-full font-sans">{children}</body>
    </html>
  );
}
