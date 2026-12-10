import type { Metadata, Viewport } from "next";
import { Doto, Fraunces } from "next/font/google";

const fraunces = Fraunces({
  variable: "--font-fraunces",
  subsets: ["latin"],
  axes: ["SOFT", "opsz"],
});

const doto = Doto({
  variable: "--font-doto",
  subsets: ["latin"],
  axes: ["ROND"],
});

export const metadata: Metadata = {
  title: "Afterglow Gallery · Supaglow",
  description:
    "Every moment the room froze its light sculpture, kept as numbered editions.",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: "#ede3fb",
};

export default function GalleryLayout({ children }: LayoutProps<"/gallery">) {
  return (
    <div className={`afterglow ${fraunces.variable} ${doto.variable}`}>
      {/* The rest of the app is dark; keep overscroll from flashing it here. */}
      <style>{`html, html body { background: #ede3fb; }`}</style>
      {children}
    </div>
  );
}
