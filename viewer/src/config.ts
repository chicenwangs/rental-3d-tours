/**
 * Configurable application constants for the Rental 3D Tours viewer & landlord pitch page.
 */

/** Default demo tour slug loaded on `/` and when no slug is specified */
export const DEFAULT_TOUR_SLUG = "pilot-room";

/**
 * CONFIGURABLE WHATSAPP CONTACT NUMBER (Malaysian E.164 digits without '+' or spaces).
 * Replace with your live business WhatsApp number before production launch.
 */
export const WHATSAPP_NUMBER = "60100000000";

export const WHATSAPP_DEFAULT_MESSAGE =
  "Hi! I'm interested in getting a RM50 3D room walkthrough tour for my rental listing. How do I send the video?";

export function buildWhatsAppUrl(customMessage?: string): string {
  const text = encodeURIComponent(customMessage ?? WHATSAPP_DEFAULT_MESSAGE);
  return `https://wa.me/${WHATSAPP_NUMBER}?text=${text}`;
}

/** Pricing & offer copy shown in the landlord pitch sticky footer */
export const OFFER_COPY = {
  priceLine: "RM50 flat • 6 months live (+RM20 for 1 year)",
  ctaLabel: "WhatsApp Us",
  turnaround: "24h turnaround from your phone video",
};

/** Demo listing metadata shown on the top FB Marketplace / Mudah.my pitch card */
export const DEMO_LISTING = {
  title: "Master Room — Subang Jaya (SS15)",
  price: "RM750 / month",
  location: "SS15, Subang Jaya • 5 min walk to LRT",
  platformTag: "Listed 2 hours ago • Room for Rent",
  highlights: [
    "Queen bed, wardrobe & study desk",
    "Aircond + ceiling fan + high-speed WiFi",
    "Private attached bathroom • Move in anytime",
  ],
};
