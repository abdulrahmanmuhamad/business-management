import { ConfirmProvider } from "./confirm-dialog";
import { ToastProvider } from "./toast";
import { SignedOutNotice } from "./signed-out-notice";
import { LeaveGuardProvider } from "./form-session";
import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import "./styles.css";
import "./design-system.css";
import "./employee.css";
import "./manager.css";
import "./owner.css";
import "./design-pr105.css";
import "./transactions.css";

export const metadata: Metadata = {
  title: "Business Management",
  description: "Securely manage authorized business locations and daily work.",
  appleWebApp: { capable: true, title: "Business", statusBarStyle: "default" },
  icons: { icon: [{ url: "/icon-192.png", sizes: "192x192", type: "image/png" }], apple: "/apple-touch-icon.png" }
};

export const viewport: Viewport = { width: 'device-width', initialScale: 1, viewportFit: 'cover', interactiveWidget: 'resizes-content', themeColor: '#0e5560' };

// Applies a saved Light/Dark choice before the page paints, so it does not flash.
const themeScript = 'try{var t=localStorage.getItem("bm.theme");if(t==="light"||t==="dark")document.documentElement.setAttribute("data-theme",t)}catch(e){}';

export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head><script dangerouslySetInnerHTML={{ __html: themeScript }} /></head>
      <body><ConfirmProvider><ToastProvider><LeaveGuardProvider><SignedOutNotice />{children}</LeaveGuardProvider></ToastProvider></ConfirmProvider></body>
    </html>
  );
}
