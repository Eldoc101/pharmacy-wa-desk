export type ConnectionState = 'connecting' | 'awaiting_scan' | 'connected' | 'disconnected' | 'logged_out';

export interface ChannelStatus {
  state: ConnectionState;
  qr?: string;
  phone?: string;
}

export interface ChannelMessage {
  direction: 'incoming' | 'outgoing';
  /** Peer address. Group conversations use a group JID, never a customer ID. */
  customerWaId: string;
  customerDisplayName?: string;
  conversation: 'direct' | 'group' | 'broadcast' | 'newsletter' | 'unknown';
  group?: { senderWaId?: string; senderName?: string; subject?: string };
  type: string;
  text?: string;
  whatsappMessageId: string;
  timestamp: Date;
}

export interface GroupIdentity {
  jid: string;
  subject?: string;
}

export function isGroupJid(jid?: string | null): jid is `${string}@g.us` {
  return typeof jid === 'string' && /^\d{1,25}(?:-\d{1,25})?@g\.us$/.test(jid);
}

export interface ChannelAdapter {
  readonly id: string;
  readonly label?: string;
  connect(): Promise<void>;
  close(): Promise<void>;
  status(): ChannelStatus;
  onIncoming(handler: (message: ChannelMessage) => Promise<void>): void;
  onGroups?(handler: (groups: readonly GroupIdentity[]) => Promise<void>): void;
  onReceipt?(handler: (whatsappMessageId: string, level: 1 | 2) => Promise<void>): void;
  profilePicture?(waId: string): Promise<Buffer | undefined>;
  sendText(to: string, text: string): Promise<ChannelMessage>;
}

export interface ManagedChannelAdapter extends ChannelAdapter {
  onStatus(handler: (status: ChannelStatus) => Promise<void>): void;
  logout(): Promise<void>;
  resetAuth(): Promise<void>;
}
