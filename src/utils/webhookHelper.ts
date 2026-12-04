/**
 * WhatsApp Cloud API Webhook Helper
 * Handles signature validation (HMAC-SHA256), challenge verification,
 * and typed parsing for delivery status updates (sent, delivered, read, failed)
 * and inbound user messages.
 */

export type WhatsAppMessageStatus = 'sent' | 'delivered' | 'read' | 'failed';

export interface WhatsAppWebhookError {
  code: number;
  title: string;
  message?: string;
  error_data?: {
    details?: string;
  };
}

export interface WhatsAppConversationInfo {
  id: string;
  origin?: {
    type?: string;
  };
  expiration_timestamp?: string;
}

export interface WhatsAppPricingInfo {
  billable: boolean;
  pricing_model?: string;
  category?: string;
}

export interface WhatsAppMessageStatusUpdate {
  id: string;
  status: WhatsAppMessageStatus;
  timestamp: string;
  isoTimestamp: string;
  recipientId: string;
  phoneNumberId?: string;
  conversation?: WhatsAppConversationInfo;
  pricing?: WhatsAppPricingInfo;
  errors?: WhatsAppWebhookError[];
}

export interface WhatsAppInboundMessage {
  id: string;
  from: string;
  timestamp: string;
  isoTimestamp: string;
  type: string;
  textBody?: string;
  contactName?: string;
  phoneNumberId?: string;
}

export interface WhatsAppWebhookMetadata {
  display_phone_number?: string;
  phone_number_id?: string;
}

export interface WhatsAppWebhookChangeValue {
  messaging_product?: string;
  metadata?: WhatsAppWebhookMetadata;
  contacts?: Array<{
    profile?: { name?: string };
    wa_id?: string;
  }>;
  statuses?: Array<{
    id?: string;
    status?: string;
    timestamp?: string;
    recipient_id?: string;
    conversation?: WhatsAppConversationInfo;
    pricing?: WhatsAppPricingInfo;
    errors?: WhatsAppWebhookError[];
  }>;
  messages?: Array<{
    id?: string;
    from?: string;
    timestamp?: string;
    type?: string;
    text?: { body?: string };
  }>;
}

export interface WhatsAppWebhookPayload {
  object?: string;
  entry?: Array<{
    id?: string;
    changes?: Array<{
      field?: string;
      value?: WhatsAppWebhookChangeValue;
    }>;
  }>;
}

export interface ParsedWhatsAppWebhookEvent {
  phoneNumberIds: string[];
  statuses: WhatsAppMessageStatusUpdate[];
  messages: WhatsAppInboundMessage[];
}

export interface WhatsAppWebhookHandlerOptions {
  /** Secret/token used to validate X-Hub-Signature-256 (defaults to WHATSAPP_CLOUD_TOKEN in server env). */
  signatureSecret?: string;
  /** Verify token used during Meta's GET hub.challenge handshake. */
  verifyToken?: string;
  /** Called for each delivery status update (sent, delivered, read, failed). */
  onStatusUpdate?: (update: WhatsAppMessageStatusUpdate) => Promise<void> | void;
  /** Called for each inbound WhatsApp message received via webhook. */
  onInboundMessage?: (message: WhatsAppInboundMessage) => Promise<void> | void;
}

export interface WhatsAppWebhookHandler {
  verifyChallenge: (query: Record<string, unknown>) => {
    ok: boolean;
    statusCode: number;
    challenge?: string;
  };
  validateSignature: (
    rawBody: string | Uint8Array | ArrayBuffer | undefined,
    signatureHeader: string | undefined
  ) => Promise<boolean>;
  handlePayload: (payload: WhatsAppWebhookPayload) => Promise<ParsedWhatsAppWebhookEvent>;
}

const VALID_STATUSES = new Set<WhatsAppMessageStatus>(['sent', 'delivered', 'read', 'failed']);

function getConfiguredServerToken(): string | undefined {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  return proc?.env?.WHATSAPP_CLOUD_TOKEN;
}

function getConfiguredVerifyToken(): string | undefined {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  return proc?.env?.WHATSAPP_VERIFY_TOKEN || proc?.env?.WHATSAPP_CLOUD_TOKEN;
}

function toIsoTimestamp(unixSeconds?: string): string {
  const parsed = Number(unixSeconds);
  if (Number.isFinite(parsed) && parsed > 0) {
    return new Date(parsed * 1000).toISOString();
  }
  return new Date().toISOString();
}

function toUint8Array(input: string | Uint8Array | ArrayBuffer): Uint8Array {
  if (typeof input === 'string') {
    return new TextEncoder().encode(input);
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }
  return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return mismatch === 0;
}

/**
 * Validates Meta's `X-Hub-Signature-256` header (`sha256=<hex>`) using HMAC-SHA256
 * against the provided secret or configured `WHATSAPP_CLOUD_TOKEN`.
 */
export async function validateWhatsAppSignature(
  rawBody: string | Uint8Array | ArrayBuffer | undefined,
  signatureHeader: string | undefined,
  secretToken: string | undefined = getConfiguredServerToken()
): Promise<boolean> {
  if (!secretToken) {
    return false;
  }
  if (!rawBody || !signatureHeader) {
    return false;
  }

  const normalizedHeader = signatureHeader.trim();
  if (!normalizedHeader.toLowerCase().startsWith('sha256=')) {
    return false;
  }

  const receivedHex = normalizedHeader.slice('sha256='.length).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(receivedHex)) {
    return false;
  }

  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('Web Crypto API (crypto.subtle) is unavailable in this runtime.');
  }

  const keyBytes = new TextEncoder().encode(secretToken);
  const cryptoKey = await subtle.importKey(
    'raw',
    keyBytes.buffer.slice(keyBytes.byteOffset, keyBytes.byteOffset + keyBytes.byteLength),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );

  const bodyBytes = toUint8Array(rawBody);
  const bodyBuffer = new ArrayBuffer(bodyBytes.byteLength);
  new Uint8Array(bodyBuffer).set(bodyBytes);

  const signatureBuffer = await subtle.sign('HMAC', cryptoKey, bodyBuffer);
  const expectedHex = bytesToHex(new Uint8Array(signatureBuffer));

  return timingSafeHexEqual(expectedHex, receivedHex);
}

/**
 * Verifies Meta's initial webhook subscription handshake (`hub.mode`, `hub.verify_token`, `hub.challenge`).
 */
export function verifyWhatsAppWebhookChallenge(
  query: Record<string, unknown>,
  expectedToken: string | undefined = getConfiguredVerifyToken()
): { ok: boolean; statusCode: number; challenge?: string } {
  const mode = typeof query['hub.mode'] === 'string' ? query['hub.mode'] : '';
  const token = typeof query['hub.verify_token'] === 'string' ? query['hub.verify_token'] : '';
  const challenge = typeof query['hub.challenge'] === 'string' ? query['hub.challenge'] : '';

  if (mode === 'subscribe' && expectedToken && token === expectedToken) {
    return { ok: true, statusCode: 200, challenge };
  }
  return { ok: false, statusCode: 403 };
}

/**
 * Extracts typed message delivery status updates (sent, delivered, read, failed)
 * and inbound messages from an incoming Meta WhatsApp Cloud API webhook payload.
 */
export function parseWhatsAppWebhookPayload(
  payload: WhatsAppWebhookPayload
): ParsedWhatsAppWebhookEvent {
  const statuses: WhatsAppMessageStatusUpdate[] = [];
  const messages: WhatsAppInboundMessage[] = [];
  const phoneNumberIdSet = new Set<string>();

  if (!payload || payload.object !== 'whatsapp_business_account' || !Array.isArray(payload.entry)) {
    return { phoneNumberIds: [], statuses, messages };
  }

  for (const entry of payload.entry) {
    for (const change of entry.changes ?? []) {
      if (change.field !== 'messages' || !change.value) continue;

      const value = change.value;
      const phoneNumberId = value.metadata?.phone_number_id;
      if (phoneNumberId) {
        phoneNumberIdSet.add(phoneNumberId);
      }

      const contactNames = new Map<string, string>();
      for (const contact of value.contacts ?? []) {
        if (contact.wa_id && contact.profile?.name) {
          contactNames.set(contact.wa_id, contact.profile.name);
        }
      }

      for (const rawStatus of value.statuses ?? []) {
        if (!rawStatus.id || !rawStatus.status) continue;
        if (!VALID_STATUSES.has(rawStatus.status as WhatsAppMessageStatus)) continue;

        statuses.push({
          id: rawStatus.id,
          status: rawStatus.status as WhatsAppMessageStatus,
          timestamp: rawStatus.timestamp ?? '',
          isoTimestamp: toIsoTimestamp(rawStatus.timestamp),
          recipientId: rawStatus.recipient_id ?? '',
          phoneNumberId,
          conversation: rawStatus.conversation,
          pricing: rawStatus.pricing,
          errors: rawStatus.errors,
        });
      }

      for (const rawMessage of value.messages ?? []) {
        if (!rawMessage.id || !rawMessage.from) continue;

        messages.push({
          id: rawMessage.id,
          from: rawMessage.from,
          timestamp: rawMessage.timestamp ?? '',
          isoTimestamp: toIsoTimestamp(rawMessage.timestamp),
          type: rawMessage.type ?? 'unknown',
          textBody: rawMessage.text?.body,
          contactName: contactNames.get(rawMessage.from),
          phoneNumberId,
        });
      }
    }
  }

  return {
    phoneNumberIds: Array.from(phoneNumberIdSet),
    statuses,
    messages,
  };
}

/**
 * Creates a reusable webhook handler structure for Express/Edge endpoints.
 */
export function createWhatsAppWebhookHandler(
  options: WhatsAppWebhookHandlerOptions = {}
): WhatsAppWebhookHandler {
  return {
    verifyChallenge: (query) =>
      verifyWhatsAppWebhookChallenge(query, options.verifyToken ?? getConfiguredVerifyToken()),

    validateSignature: (rawBody, signatureHeader) =>
      validateWhatsAppSignature(
        rawBody,
        signatureHeader,
        options.signatureSecret ?? getConfiguredServerToken()
      ),

    handlePayload: async (payload) => {
      const parsed = parseWhatsAppWebhookPayload(payload);

      if (options.onStatusUpdate) {
        for (const statusUpdate of parsed.statuses) {
          await options.onStatusUpdate(statusUpdate);
        }
      }

      if (options.onInboundMessage) {
        for (const inbound of parsed.messages) {
          await options.onInboundMessage(inbound);
        }
      }

      return parsed;
    },
  };
}
