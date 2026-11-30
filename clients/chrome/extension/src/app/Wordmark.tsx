import type { SVGProps } from "react";

/**
 * Stands in for upstream's `components/T3Wordmark.tsx` in the extension build: the app's mark is
 * Cupola's icon (brand/apple-touch-icon.png), drawn in the same SVG slot. It is decoration: where
 * upstream labels the mark, the name beside it ("Cupola", see cupolaWording) is the label.
 */
export function T3Wordmark({ "aria-label": _label, ...props }: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} aria-hidden viewBox="0 0 1 1" xmlns="http://www.w3.org/2000/svg">
      <image href="/apple-touch-icon.png" width="1" height="1" />
    </svg>
  );
}
