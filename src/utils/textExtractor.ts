import { ExtractedLabelInfo } from '../types/bulkLabel.types';

type CourierType = 'fedex' | 'royalmail' | 'dpd' | 'unknown';

export class TextExtractor {

  private readonly courierMap: Record<string, CourierType> = {
  '187cac9e-f3ba-4fc6-948a-a534dd45c6a3': 'fedex',
  '5b4960d4-63da-4bc5-8bc0-c410a08cf9cc': 'royalmail',
  '18bf41d0-3940-44c5-a6e2-37a080945134': 'royalmail',
  'b492e4af-ccd2-4039-b762-41deab147e18': 'dpd',
};

private resolveCourier(courierServiceId?: string): CourierType {
  if (!courierServiceId) return 'unknown';
  return this.courierMap[courierServiceId.toLowerCase()] ?? 'unknown';
}

  // Fedex
  extractFedExTrackingNumber(text: string): string | null {
    const fedexPattern = /(8\d{3})\s*(\d{4})\s*(\d{4})/;
    const match = text.match(fedexPattern);
    return match ? match[1] + match[2] + match[3] : null;
  }

  extractFedExOrderReference(text: string): string | null {
    const refPattern = /REF[\s:\uFF1A-]*([0-9]+)\b/i;
    const match = text.match(refPattern);
    return match?.[1] ? match[1].trim() : null;
  }

  // Royail Mail
  extractRoyalMailTrackingNumber(text: string): string | null {
  
    const normalised = text.replace(/\s+/g, '');
    const patterns = [
      /([A-Z]{2}\d{8}[A-Z]{2})/i,  
      /([A-Z]{2}\d{9}[A-Z]{2})/i,  
    ];
    for (const pattern of patterns) {
      const match = normalised.match(pattern);
      if (match) return match[1].toUpperCase();
    }
    return null;
  }

  extractRoyalMailOrderReference(text: string): string | null {
    const match = text.match(/Customer\s+Ref:\s*\d+\s*\/\s*(\d+)/i);
    // const match = text.match(/Customer\s+Ref:\s*(\d+)/i);
    return match ? match[1].trim() : null;
  }

  extractRecipientName(text: string): string | null {
    const normalized = text.replace(/\s+/g, ' ').trim();
    const namePattern =
      /\bTO\s+([A-Z][A-Z\s]{2,40}?)(?=\s+(FLAT|APT|APARTMENT|\d{1,4}|HOUSE|UNIT|NO\.?|BUILDING)\b)/i;
    const match = normalized.match(namePattern);
    return match ? match[1].trim() : null;
  }

  // DPD
    /** DPD parcel number including check character, e.g. 15509741266563G */
    /** DPD parcel number including check character, e.g. 15509741266563G */
  extractDpdTrackingNumber(text: string): string | null {
    // 1) Everything between "Track Service" and the date (e.g. 19/11/26) is the tracking number
    //    "Track   Service 1550   9741 2665 63G 19/11/26"  →  "15509741266563G"
    const afterLabel = text.match(
      /Track\s+Service\s+([\dA-Z\s]+?)\s+\d{1,2}\/\d{1,2}\/\d{2,4}/i
    );
    if (afterLabel) {
      const value = afterLabel[1].replace(/\s+/g, '').toUpperCase();
      // 14 digits + 1 check character (letter or digit)
      if (/^\d{14}[A-Z0-9]$/.test(value)) return value;
    }

    // 2) Fallback: 4+4+4+2 digits + check char with any amount of spacing,
    //    confirmed against the 10-digit consignment number on the label
    const parcelPattern = /\b(\d{4})\s*(\d{4})\s*(\d{4})\s*(\d{2})([A-Z0-9])\b/gi;
    const consignments = this.findDpdConsignmentCandidates(text);

    let firstCandidate: string | null = null;
    for (const m of text.matchAll(parcelPattern)) {
      const digits = m[1] + m[2] + m[3] + m[4];
      const tracking = digits + m[5].toUpperCase();
      if (consignments.has(digits.slice(4))) return tracking;
      firstCandidate ??= tracking;
    }
    return firstCandidate;
  }

  /** The "Ref" value printed next to the consignment number, e.g. 4459991 */
  extractDpdOrderReference(text: string): string | null {
    const tracking = this.extractDpdTrackingNumber(text);
    const consignment = tracking ? tracking.slice(4, 14) : null; // 10-digit consignment

    // 1) Ref value directly follows the consignment number
    if (consignment) {
      const afterConsignment = new RegExp(`\\b${consignment}\\s+(\\d{3,12})\\b`);
      const m = text.match(afterConsignment);
      if (m) return m[1];
    }

    // 2) Labels then values: "Consignment Ref Info <consignment> <ref>"
    const block = text.match(
      /Consignment\s+Ref\s+(?:Info\s+)?(\d{10})\s+(\d{3,12})\b/i
    );
    if (block) return block[2];

    // 3) Inline style: "Ref: 4459991"
    const inline = text.match(/\bRef[\s:\uFF1A-]+(\d{3,12})\b/i);
    if (inline && inline[1] !== consignment) return inline[1];

    return null;
  }

   extractDpdRecipientName(text: string): string | null {
    const lines = text
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(l => l.length > 0)
      // skip browser print headers/footers and URLs
      .filter(l => !/^\d{1,2}\/\d{1,2}\/\d{2,4},/.test(l) && !/^https?:\/\//i.test(l));

    if (lines.length > 1) {
      const name = lines[0];
      if (/^[A-Z][A-Z .'\-&]{1,49}$/i.test(name) && !/\d/.test(name)) {
        return name.replace(/\s+/g, ' ');
      }
    }

    // Fallback for text without line breaks: leading words before the address starts
    const flat = text
      .replace(/\s+/g, ' ')
      .replace(/^\s*\d{1,2}\/\d{1,2}\/\d{2,4},\s*\d{1,2}:\d{2}\s*[AP]M\s+Document\s*/i, '')
      .trim();
    const m = flat.match(
      /^([A-Z][A-Z .'\-]{1,40}?)(?=\s+(?:FLAT|APT|APARTMENT|UNIT|HOUSE|NO\.?|\d{1,4})\b)/i
    );
    return m ? m[1].trim() : null;
  }

  private findDpdConsignmentCandidates(text: string): Set<string> {
    return new Set(Array.from(text.matchAll(/\b(\d{10})\b/g), m => m[1]));
  }

  calculateConfidence(data: Partial<ExtractedLabelInfo>): number {
    let confidence = 0;
    if (data.trackingNumber) confidence += 50;
    if (data.orderReference)  confidence += 40;
    if (data.recipientName)   confidence += 10;
    return Math.min(confidence, 100);
  }

  extractLabelInfo(text: string, courierServiceId?: string): ExtractedLabelInfo {
    const courier = this.resolveCourier(courierServiceId);

    let trackingNumber: string | null = null;
    let orderReference: string | null = null;

    switch (courier) {
      case 'royalmail':
        trackingNumber = this.extractRoyalMailTrackingNumber(text);
        orderReference = this.extractRoyalMailOrderReference(text);
        break;
      
      case 'dpd':
        trackingNumber = this.extractDpdTrackingNumber(text);
        orderReference = this.extractDpdOrderReference(text);
      break;

      case 'fedex':
      default:
        trackingNumber = this.extractFedExTrackingNumber(text);
        orderReference = this.extractFedExOrderReference(text);
        break;
    }

    const recipientName = this.extractRecipientName(text);

    const info: ExtractedLabelInfo = {
      trackingNumber:  trackingNumber  ?? '',
      orderReference:  orderReference  ?? '',
      recipientName:   recipientName   ?? undefined,
      confidence: 0,
    };

    info.confidence = this.calculateConfidence(info);
    return info;
  }
}

export const textExtractor = new TextExtractor();