import { ExtractedLabelInfo } from '../types/bulkLabel.types';

type CourierType = 'fedex' | 'royalmail' | 'dpd' | 'unknown';

const ALNUM = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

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

  // FedEx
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

  // Royal Mail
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

  /** ISO 7064 Mod 37,36 check character used by DPD parcel numbers */
  private dpdCheckChar(digits: string): string {
    const M = 36;
    let p = M;
    for (const c of digits) {
      let s = (p + ALNUM.indexOf(c)) % M;
      if (s === 0) s = M;
      p = (s * 2) % (M + 1);
    }
    for (let i = 0; i < M; i++) if ((p + i) % M === 1) return ALNUM[i];
    return '';
  }

  /** Undo common OCR digit confusions: O/Q/D -> 0, I/l/| -> 1 */
  private ocrDigits(s: string): string {
    return s.replace(/[OQD]/g, '0').replace(/[Il|]/g, '1');
  }

  /** DPD parcel number including check character, e.g. 15509741266563G */
  extractDpdTrackingNumber(text: string): string | null {
    const consignments = this.findDpdConsignmentCandidates(text);

    // 1) Everything between "Track Service" and the date, if the label is laid out that way
    const afterLabel = text.match(
      /Track\s+Service\s+([\dA-Z\s]+?)\s+\d{1,2}\/\d{1,2}\/\d{2,4}/i
    );
    if (afterLabel) {
      const value = afterLabel[1].replace(/\s+/g, '').toUpperCase();
      if (/^\d{14}[A-Z0-9]$/.test(value) && this.dpdCheckChar(value.slice(0, 14)) === value[14]) {
        return value;
      }
    }

    // 2) 4+4+4+2 digits + check char, tolerant of OCR look-alikes (e.g. "6OL" for "60L"),
    //    validated with the Mod 37,36 check char and preferably the consignment number
    const D = '[0-9OQIl|]';
    const parcelPattern = new RegExp(
      `(?<![A-Za-z0-9])(${D}{4})\\s*(${D}{4})\\s*(${D}{4})\\s*(${D}{2})\\s?([A-Za-z0-9])(?![A-Za-z0-9])`,
      'g'
    );

    let firstValid: string | null = null;
    for (const m of text.matchAll(parcelPattern)) {
      const digits = this.ocrDigits(m[1] + m[2] + m[3] + m[4]);
      if (!/^\d{14}$/.test(digits)) continue;
      const expected = this.dpdCheckChar(digits);
      const printed = m[5].toUpperCase();
      if (printed !== expected && this.ocrDigits(printed) !== expected) continue;
      const tracking = digits + expected;
      if (consignments.has(digits.slice(4))) return tracking;
      firstValid ??= tracking;
    }
    if (firstValid) return firstValid;

    // 3) Last resort: depot prefix + consignment number, check char computed
    for (const c of consignments) {
      const spaced = c.split('').join('\\s*');
      const m = text.match(new RegExp(`(?<!\\d)(\\d{4})\\s*${spaced}`));
      if (m) {
        const digits = m[1] + c;
        return digits + this.dpdCheckChar(digits);
      }
    }

    return null;
  }

  /** The "Ref" value printed next to the consignment number, e.g. 4459991 */
  extractDpdOrderReference(text: string): string | null {
    const tracking = this.extractDpdTrackingNumber(text);
    const consignment = tracking ? tracking.slice(4, 14) : null; // 10-digit consignment

    // 1) Ref value directly follows the consignment number (optionally with "Ref" between)
    if (consignment) {
      const afterConsignment = new RegExp(`\\b${consignment}\\s+(?:Ref[\\s:\\uFF1A-]*)?(\\d{3,12})\\b`, 'i');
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
    // 1) "Contact <NAME> Sender" — present on DPD labels even when OCR scrambles the top
    const flatContact = text.replace(/\s+/g, ' ');
    const contact = flatContact.match(/\bContact\s+([A-Z][A-Z .'\-&]{1,49}?)\s+Sender\b/i);
    if (contact) return contact[1].trim();

    // 2) First line of the address block
    const lines = text
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(l => l.length > 0)
      .filter(l => !/^\d{1,2}\/\d{1,2}\/\d{2,4},/.test(l) && !/^https?:\/\//i.test(l));

    if (lines.length > 1) {
      const name = lines[0];
      if (/^[A-Z][A-Z .'\-&]{1,49}$/i.test(name) && !/\d/.test(name)) {
        return name.replace(/\s+/g, ' ');
      }
    }

    // 3) Text without line breaks: leading words before the address starts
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
    const set = new Set<string>();
    const labelled = text.match(/Consignment[\s:=\uFF1A-]*(\d{10})\b/i);
    if (labelled) set.add(labelled[1]); // labelled one first, so it wins in fallback 3
    for (const m of text.matchAll(/\b(\d{10})\b/g)) set.add(m[1]);
    return set;
  }

  calculateConfidence(data: Partial<ExtractedLabelInfo>): number {
    let confidence = 0;
    if (data.trackingNumber) confidence += 50;
    if (data.orderReference) confidence += 40;
    if (data.recipientName)  confidence += 10;
    return Math.min(confidence, 100);
  }

  extractLabelInfo(text: string, courierServiceId?: string): ExtractedLabelInfo {
    const courier = this.resolveCourier(courierServiceId);

    let trackingNumber: string | null = null;
    let orderReference: string | null = null;
    let recipientName: string | null = null;

    switch (courier) {
      case 'royalmail':
        trackingNumber = this.extractRoyalMailTrackingNumber(text);
        orderReference = this.extractRoyalMailOrderReference(text);
        break;

      case 'dpd':
        trackingNumber = this.extractDpdTrackingNumber(text);
        orderReference = this.extractDpdOrderReference(text);
        recipientName  = this.extractDpdRecipientName(text);
        break;

      case 'fedex':
      default:
        trackingNumber = this.extractFedExTrackingNumber(text);
        orderReference = this.extractFedExOrderReference(text);
        break;
    }

    recipientName ??= this.extractRecipientName(text);

    const info: ExtractedLabelInfo = {
      trackingNumber: trackingNumber ?? '',
      orderReference: orderReference ?? '',
      recipientName:  recipientName  ?? undefined,
      confidence: 0,
    };

    info.confidence = this.calculateConfidence(info);
    return info;
  }
}

export const textExtractor = new TextExtractor();