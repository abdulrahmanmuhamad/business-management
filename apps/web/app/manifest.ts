import type { MetadataRoute } from "next";

/**
 * Owner, 18 Nov 2026: the app can be installed on a phone ("Add to Home screen" / "Install app") and then opens in
 * its own window, separate from the browser's many tabs. Nothing is stored for offline use; every page still
 * loads fresh from the server.
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Business Management",
    short_name: "Business",
    description: "Securely manage authorized business locations and daily work.",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#f4f6f6",
    theme_color: "#0e5560",
    icons: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
      { src: "/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" }
    ]
  };
}
