import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import "./styles.css";
import "./design-system.css";
import "./employee.css";
import "./manager.css";
import "./owner.css";

export const metadata: Metadata = {
  title: "Business Management",
  description: "Securely manage authorized business locations and daily work."
};

export const viewport: Viewport = { width: 'device-width', initialScale: 1, viewportFit: 'cover', interactiveWidget: 'resizes-content' };

export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
