import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./styles.css";
import "./design-system.css";
import "./employee.css";

export const metadata: Metadata = {
  title: "Business Management",
  description: "Securely manage authorized business locations and daily work."
};

export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
