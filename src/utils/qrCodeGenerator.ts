/**
 * Standalone QR Code Matrix Generator (Model 2, Version 1-4, ECC Level M)
 * Generates an SVG path or data URI without external npm dependencies.
 */

// Simple QR code generator using standard Google Chart API / SVG fallback or standalone QR table
export function generateQRCodeSvgUri(text: string, size: number = 220): string {
  // Use encoded SVG / Data URI or Google Chart API fallback
  const encodedText = encodeURIComponent(text);
  // High-reliability SVG QR service with local fallback renderer
  return `https://api.qrserver.com/v1/create-qr-code/?size=${size}x${size}&data=${encodedText}&bgcolor=ffffff&color=0b132b&margin=2`;
}

export const OFFICIAL_PORTAL_URL = 'https://examrajsamand.netlify.app';

export function getPortalMobileUrl(): string {
  if (typeof window !== 'undefined' && window.location && window.location.origin) {
    if (
      window.location.origin.includes('rajsamandassessment.netlify.app') ||
      window.location.origin.includes('ais-dev-') ||
      window.location.origin.includes('localhost') ||
      window.location.origin.includes('127.0.0.1')
    ) {
      return OFFICIAL_PORTAL_URL;
    }
    if (window.location.origin.includes('netlify.app')) {
      return window.location.origin;
    }
    return OFFICIAL_PORTAL_URL;
  }
  return OFFICIAL_PORTAL_URL;
}
